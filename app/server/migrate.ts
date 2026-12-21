// Moving trial files to the creator's bucket once it is connected (SPEC §6.4), as messages on the
// JOBS queue. Each file is streamed from our bucket to theirs, the only file bytes the Worker
// carries; then its row points there and our copy is deleted an hour later, which releases its
// trial bytes. Every step can be repeated: a message that is sent twice, runs twice at once or
// fails half-way moves each file once and releases its bytes once.
import { z } from "zod";

import type { Db } from "./db/client";
import { type ByoStore, objectKey, openStore, type StoreEnv } from "./file-store";
import { logError } from "./log";
import {
  getFile,
  listTenantsToMigrate,
  listTrialFilesToMove,
  markTrialFileMissing,
  switchToByo,
} from "./repo/files";
import { PLATFORM_SCOPE, type TenantScope, tenantScope } from "./repo/scope";
import { deleteDueTrialFiles } from "./uploads";

// `after`: the last file id an earlier message of this run got to. `moved`: an earlier message of
// this run switched files, whose copies in our bucket are still to delete.
const jobSchema = z.object({
  kind: z.literal("migrate-trial"),
  tenantId: z.string().min(1),
  after: z.string().min(1).optional(),
  moved: z.literal(true).optional(),
});
export type Job = z.infer<typeof jobSchema>;
// Only what is used, so tests can stand in a queue.
export type JobsEnv = StoreEnv & { JOBS?: Pick<Queue<Job>, "send" | "sendBatch"> };

// Workers Free allows an invocation 50 D1 queries and 50 subrequests (#133); the queue gives each
// message an invocation of its own (wrangler.jsonc). A message spends 2 queries and 1 subrequest
// on a batch of our due copies, 2 queries on the connection and the list, per file at most 2
// queries (the switch and, when it did not switch, the file's row; or marking it missing) and 3
// subrequests (GET ours, PUT theirs, DELETE a copy nobody uses), and 1 subrequest on the next
// message: for 5 files 14 queries and 17 subrequests.
export const MOVE_BATCH = 5;
// The cron queues this many workspaces a run at most: one sendBatch holds 100 messages.
export const CRON_MIGRATIONS = 100;
// Only the hourly sweep's run at this hour (UTC) queues them: a message costs about 3 of Free's
// 10,000 queue operations a day, so queueing up to 100 every hour would use most of them.
export const CRON_MIGRATIONS_HOUR = 3;
// Our copy outlives the switch by this, so URLs signed before it (preview media: 1 h) still work.
export const MOVED_GRACE_MS = 60 * 60 * 1000;

let warned = false;
function jobsOf(env: Pick<JobsEnv, "JOBS">) {
  if (!env.JOBS && !warned) {
    logError("migrate: the JOBS queue is not bound: trial files stay where they are");
    warned = true;
  }
  return env.JOBS;
}

// Queues moving the workspace's trial files, after connecting its bucket (SPEC §6.1 step 8). A
// failure is only logged: the daily run of the sweep queues it again.
export async function queueMigration(
  env: Pick<JobsEnv, "JOBS">,
  tenantId: string,
  options: { after?: string; moved?: true; delaySeconds?: number } = {},
) {
  const jobs = jobsOf(env);
  if (!jobs) return;
  const { after, moved, delaySeconds } = options;
  try {
    await jobs.send(
      { kind: "migrate-trial", tenantId, after, moved },
      delaySeconds ? { delaySeconds } : {},
    );
  } catch (error) {
    logError("migrate: queueing failed", error, { tenantId });
  }
}

// Copies one file, then switches it. False when it was not moved: removed meanwhile, or its object
// is missing, which is recorded so it is not tried again. Throws when the creator's bucket did not
// take it.
async function moveFile(
  env: StoreEnv,
  scope: TenantScope,
  db: Db,
  store: ByoStore,
  file: Awaited<ReturnType<typeof listTrialFilesToMove>>[number],
  now: number,
) {
  const source = await env.TRIAL_BUCKET.get(file.objectKey);
  if (!source) {
    logError("migrate: a trial file's object is missing", undefined, { fileId: file.id });
    await markTrialFileMissing(scope, db, file, now);
    return false;
  }
  const key = objectKey("byo", scope, file.id, file.name);
  await store.put(key, source.body, source.size, file.mime);
  if (await switchToByo(scope, db, file, key, store, now + MOVED_GRACE_MS)) return true;
  // Another run switched it first, to this same copy, or it was removed and the copy is unused.
  const current = await getFile(scope, db, file.id);
  if (current?.location === "byo" && current.objectKey === key) return false;
  await store.remove([key]);
  return false;
}

// One message: deletes a batch of our copies that are due, then moves up to MOVE_BATCH files and
// queues the next message for the rest. When the run has switched files, its last message queues
// one more an hour on, which deletes their copies; a message queues another while more copies are
// due. Each queues the next only after moving a full batch, switching files or deleting a full
// batch, so a run ends. Throws when a file could not be copied, so the queue tries the message
// again; the files moved so far stay moved.
export async function migrateTrialFiles(
  env: JobsEnv,
  scope: TenantScope,
  db: Db,
  from: { after?: string; moved?: true } = {},
  now = Date.now(),
) {
  const { behind } = await deleteDueTrialFiles(env, scope, db, 1, now);
  // Not connected, or not working: the daily run of the sweep queues it again.
  const store = await openStore(env, scope, db, "byo");
  if (!store) return;
  const due = await listTrialFilesToMove(scope, db, MOVE_BATCH, from.after);
  let moved = from.moved;
  for (const file of due) {
    if (await moveFile(env, scope, db, store, file, now)) moved = true;
  }
  if (due.length === MOVE_BATCH) {
    await queueMigration(env, scope.tenantId, { after: due.at(-1)?.id, moved });
  } else if (moved) {
    await queueMigration(env, scope.tenantId, { delaySeconds: MOVED_GRACE_MS / 1000 });
  } else if (behind) {
    await queueMigration(env, scope.tenantId);
  }
}

// A message from the JOBS queue. One that is not a job is logged and dropped.
export async function runJob(env: JobsEnv, db: Db, body: unknown) {
  const job = jobSchema.safeParse(body);
  if (!job.success) {
    logError("jobs: dropped a message that is not a job");
    return;
  }
  const { tenantId, ...from } = job.data;
  await migrateTrialFiles(env, tenantScope(tenantId), db, from);
}

// The sweep's run at CRON_MIGRATIONS_HOUR (workers/app.ts): queues the workspaces whose trial
// files have not all moved, in case a message expired (a queue keeps one 24 hours) or ran out of
// tries. 1 query, 1 subrequest.
export async function queueMigrations(env: Pick<JobsEnv, "JOBS">, db: Db) {
  const jobs = jobsOf(env);
  if (!jobs) return;
  const tenantIds = await listTenantsToMigrate(PLATFORM_SCOPE, db, CRON_MIGRATIONS);
  if (tenantIds.length === 0) return;
  await jobs.sendBatch(
    tenantIds.map((tenantId) => ({ body: { kind: "migrate-trial" as const, tenantId } })),
  );
  if (tenantIds.length >= CRON_MIGRATIONS) {
    logError("migrate: sweep is behind", undefined, { limit: CRON_MIGRATIONS });
  }
}
