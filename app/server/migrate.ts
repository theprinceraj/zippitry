// Moving trial files to the creator's bucket once it is connected (SPEC §6.4), as messages on the
// JOBS queue. Each file is streamed from our bucket to theirs, the only file bytes the Worker
// carries; then its row points there and our copy is deleted an hour later, which releases its
// trial bytes. Every step can be repeated: a message that is sent twice, runs twice at once or
// fails half-way moves each file once and releases its bytes once.
import { z } from "zod";

import type { Db } from "./db/client";
import { type ByoStore, objectKey, openStore, type StoreEnv } from "./file-store";
import { logError } from "./log";
import { getFile, listTenantsToMigrate, listTrialFilesToMove, switchToByo } from "./repo/files";
import { PLATFORM_SCOPE, type TenantScope, tenantScope } from "./repo/scope";
import { deleteDueTrialFiles } from "./uploads";

// `after`: the last file id an earlier message of this run got to, so a file that cannot move
// (its object is missing) is passed over instead of being tried forever.
const jobSchema = z.object({
  kind: z.literal("migrate-trial"),
  tenantId: z.string().min(1),
  after: z.string().min(1).optional(),
});
export type Job = z.infer<typeof jobSchema>;
// Only what is used, so tests can stand in a queue.
export type JobsEnv = StoreEnv & { JOBS?: Pick<Queue<Job>, "send" | "sendBatch"> };

// Workers Free allows an invocation 50 D1 queries and 50 subrequests (#133); the queue gives each
// message an invocation of its own (wrangler.jsonc). A message spends 2 queries and 1 subrequest
// on a batch of our due copies, 2 queries on the connection and the list, per file 2 queries (the
// switch, and the file's row when it did not switch) and 3 subrequests (GET ours, PUT theirs,
// DELETE a copy nobody uses), and 1 subrequest on the next message: for 5 files 14 queries and 17
// subrequests.
export const MOVE_BATCH = 5;
// The cron queues this many workspaces a run at most: one sendBatch holds 100 messages.
export const CRON_MIGRATIONS = 100;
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
// failure is only logged: the daily cron queues it again.
export async function queueMigration(
  env: Pick<JobsEnv, "JOBS">,
  tenantId: string,
  options: { after?: string; delaySeconds?: number } = {},
) {
  const jobs = jobsOf(env);
  if (!jobs) return;
  const { after, delaySeconds } = options;
  try {
    await jobs.send(
      { kind: "migrate-trial", tenantId, after },
      delaySeconds ? { delaySeconds } : {},
    );
  } catch (error) {
    logError("migrate: queueing failed", error, { tenantId });
  }
}

// Copies one file, then switches it. False when it was not moved: removed meanwhile, or its object
// is missing. Throws when the creator's bucket did not take it.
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
    return false;
  }
  const key = objectKey("byo", scope, file.id, file.name);
  await store.put(key, source.body, source.size, file.mime);
  if (await switchToByo(scope, db, file, key, store, now + MOVED_GRACE_MS)) return true;
  // Another run switched it first, to this same copy, or it was removed and the copy is unused.
  const current = await getFile(scope, db, file.id);
  if (current?.location === "byo" && current.objectKey === key) return true;
  await store.remove([key]);
  return false;
}

// One message: deletes a batch of our copies that are due, then moves up to MOVE_BATCH files and
// queues the next message for the rest. After the last file, one more message an hour on deletes
// the copies still waiting, and queues another while more are due. Throws when a file could not be copied, so the queue tries the message again;
// the files moved so far stay moved.
export async function migrateTrialFiles(
  env: JobsEnv,
  scope: TenantScope,
  db: Db,
  after?: string,
  now = Date.now(),
) {
  const { behind } = await deleteDueTrialFiles(env, scope, db, 1, now);
  // Not connected, or not working: the daily cron queues it again.
  const store = await openStore(env, scope, db, "byo");
  if (!store) return;
  const due = await listTrialFilesToMove(scope, db, MOVE_BATCH, after);
  for (const file of due) await moveFile(env, scope, db, store, file, now);
  if (due.length === MOVE_BATCH) {
    await queueMigration(env, scope.tenantId, { after: due.at(-1)?.id });
  } else if (due.length > 0) {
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
  await migrateTrialFiles(env, tenantScope(job.data.tenantId), db, job.data.after);
}

// The daily cron (workers/app.ts): queues the workspaces whose trial files have not all moved, in
// case a message expired (a queue keeps one 24 hours) or ran out of tries. 1 query, 1 subrequest.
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
