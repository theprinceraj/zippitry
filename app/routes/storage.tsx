import { env } from "cloudflare:workers";
import type { ReactNode } from "react";
import { data, Form, redirect, useNavigation } from "react-router";

import { DashboardFrame } from "~/components/dashboard-frame";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { PageHeader } from "~/components/ui/page-header";
import { Pill } from "~/components/ui/pill";
import { formatBytes } from "~/lib/format-bytes";
import { siteContext } from "~/lib/site";
import { readOnlyMessage } from "~/lib/workspace";
import { cloudflareAuthorizationUrl, cloudflareConfig, readAccountPick } from "~/server/cloudflare";
import { captureMilestone } from "~/server/posthog";
import { loaderCacheControl } from "~/server/creator";
import { getDb } from "~/server/db/client";
import {
  accessKeyIdSchema,
  bucketNameSchema,
  cfAccountIdSchema,
  secretAccessKeySchema,
} from "~/server/db/schema";
import { queueMigration } from "~/server/migrate";
import { countTrialFilesToMove } from "~/server/repo/files";
import { getStorageConn } from "~/server/repo/storage-conns";
import { requireWorkspace } from "~/server/session";
import { connectWithKeys, corsJson } from "~/server/storage";
import { canEncrypt } from "~/server/storage-crypto";
import { TRIAL_QUOTA_BYTES } from "~/server/uploads";

import type { Route } from "./+types/storage";

const IN_USE =
  "Your files are stored in the bucket that is connected now, so it cannot be swapped for another one. Connect the same bucket again, or remove those files first.";
const CHANGED =
  "Your storage changed while we were connecting, so this attempt was dropped. Check what is connected now and try again if you need to.";
const NOT_SET_UP = "Connecting your own storage isn't set up yet. Try again later.";

// `?error=` codes set by the callback. "r2_off" has its own instructions below.
const ERRORS: Record<string, string> = {
  cancelled: "Connecting was cancelled. Nothing was changed.",
  bad_state: "That attempt expired or was already used. Please start again.",
  provider_failed:
    "Something went wrong at Cloudflare, so nothing was connected. Please try again.",
  missing_permission:
    "Cloudflare didn't give us every permission we need, so nothing was created. Connect again, and on Cloudflare's screen switch on “Account API Tokens Write” and leave the others on.",
  no_account: "You didn't share a Cloudflare account with us. Connect again and choose one.",
  wrong_account:
    "You chose one account here and shared another on Cloudflare's screen, so nothing was connected. Connect again and share the account you want to use.",
  missing_r2_role:
    "Your Cloudflare user isn't allowed to create R2 buckets in that account. Ask one of its Super Administrators to give you an R2 admin role, or to make a bucket and keys that you paste below.",
  missing_token_role:
    "Your Cloudflare user isn't allowed to create API tokens in that account. That takes the Super Administrator or API Token Provisioning role. Ask a Super Administrator of the account to give you that role, or to make the keys for you to paste below.",
  in_use: IN_USE,
  changed: CHANGED,
  probe_failed:
    "We created a key, but the test upload with it didn't work, so nothing was connected. Please try again in a minute.",
};

const KEY_PROBLEMS = {
  unauthorized: {
    accessKeyId:
      "Cloudflare doesn't know this key. Check it and the account ID. A new key can take a minute to work.",
  },
  signature: { secretAccessKey: "This secret doesn't belong to that access key ID." },
  denied: {
    accessKeyId: "This key may not read and write in that bucket. It needs Object Read & Write.",
  },
  no_bucket: { bucket: "There is no such bucket in that account." },
  failed: { form: "The test upload to that bucket didn't work. Please try again." },
  in_use: { form: IN_USE },
  changed: { form: CHANGED },
};

type Errors = Partial<
  Record<"form" | "accountId" | "bucket" | "accessKeyId" | "secretAccessKey", string>
>;

// app.<root> only; signed-out visitors go to /login, users without a workspace to /onboarding.
function assertStorage({ context, request }: Route.LoaderArgs | Route.ActionArgs) {
  if (context.get(siteContext).kind !== "dashboard") {
    throw new Response("Not Found", { status: 404 });
  }
  return requireWorkspace(context, request);
}

export async function loader(args: Route.LoaderArgs) {
  const { tenant, scope } = assertStorage(args);
  const { searchParams, origin } = new URL(args.request.url);
  const db = getDb(env.DB);
  const conn = await getStorageConn(scope, db);
  // What is still to move to the creator's bucket (SPEC §6.4).
  const toMove = tenant.storageMode === "byo" ? await countTrialFilesToMove(scope, db) : null;
  const pick = searchParams.get("pick");
  const accounts = pick ? await readAccountPick(env.KV, scope, pick) : null;
  const code = pick && !accounts ? "bad_state" : searchParams.get("error");
  return data(
    {
      // Only these fields: the row also holds the key and its encrypted secret.
      conn: conn
        ? {
            bucket: conn.bucket,
            accountId: conn.cfAccountId,
            status: conn.status,
            lastError: conn.lastError,
          }
        : null,
      ownStorage: tenant.storageMode === "byo",
      trialBytesUsed: tenant.trialBytesUsed,
      trialQuota: TRIAL_QUOTA_BYTES,
      toMove,
      readOnly: readOnlyMessage(tenant.status, "its storage"),
      ready: canEncrypt(env),
      oauth: cloudflareConfig(env) !== null,
      accounts,
      r2Off: code === "r2_off",
      // hasOwn: "constructor" or "__proto__" must not read Object.prototype.
      error: code && Object.hasOwn(ERRORS, code) ? ERRORS[code] : null,
      leftover: code !== null && searchParams.has("leftover"),
      // A link or a reload must not claim success for a connection that broke since.
      connected: conn?.status === "ok" ? searchParams.get("connected") : null,
      cors: corsJson(origin),
    },
    { headers: { "Cache-Control": "private, no-store" } },
  );
}

export const headers = loaderCacheControl;

const fail = (status: number, errors: Errors, values = { accountId: "", bucket: "" }) =>
  data({ errors, values }, { status });

// `intent=connect` starts the OAuth flow, for `account` if the creator picked one; `intent=keys`
// connects with pasted keys.
export async function action(args: Route.ActionArgs) {
  const { request } = args;
  const { user, tenant, scope } = assertStorage(args);
  const { origin } = new URL(request.url);
  // Stricter than the Worker's check, which lets a missing Origin pass: this changes where a
  // creator's files go.
  if (request.headers.get("Origin") !== origin) {
    return fail(403, { form: "This form has to be sent from the storage page." });
  }
  const readOnly = readOnlyMessage(tenant.status, "its storage");
  if (readOnly) return fail(403, { form: readOnly });
  if (!canEncrypt(env)) return fail(503, { form: NOT_SET_UP });

  const form = await request.formData();
  const field = (name: string) => {
    const value = form.get(name);
    return typeof value === "string" ? value.trim() : "";
  };
  if (field("intent") === "connect") {
    const config = cloudflareConfig(env);
    if (!config) return fail(503, { form: NOT_SET_UP });
    const account = cfAccountIdSchema.safeParse(field("account")).data;
    const { url, setCookie } = await cloudflareAuthorizationUrl(
      env.KV,
      config,
      request.url,
      user.id,
      account,
    );
    // A picked account continues an attempt already counted.
    if (!account) captureMilestone(user.id, "cloudflare_connect_started", { method: "oauth" });
    return redirect(url, { headers: { "Set-Cookie": setCookie } });
  }
  if (field("intent") !== "keys") return fail(400, { form: "Unknown action." });

  const keys = {
    accountId: field("accountId").toLowerCase(),
    bucket: field("bucket"),
    accessKeyId: field("accessKeyId").toLowerCase(),
    secretAccessKey: field("secretAccessKey").toLowerCase(),
  };
  // The key and secret are never sent back.
  const values = { accountId: keys.accountId, bucket: keys.bucket };
  const errors: Errors = {};
  if (!cfAccountIdSchema.safeParse(keys.accountId).success) {
    errors.accountId = "An account ID is 32 characters, 0-9 and a-f.";
  }
  if (!bucketNameSchema.safeParse(keys.bucket).success) {
    errors.bucket = "A bucket name is 3 to 63 lowercase letters, digits and hyphens.";
  }
  if (!accessKeyIdSchema.safeParse(keys.accessKeyId).success) {
    errors.accessKeyId = "An access key ID is 32 characters, 0-9 and a-f.";
  }
  if (!secretAccessKeySchema.safeParse(keys.secretAccessKey).success) {
    errors.secretAccessKey =
      "A secret access key is 64 characters, 0-9 and a-f. It is not the token value.";
  }
  if (Object.keys(errors).length > 0) return fail(400, errors, values);

  const result = await connectWithKeys(env, scope, getDb(env.DB), keys, origin);
  if (!result.ok) {
    const conflict = result.problem === "in_use" || result.problem === "changed";
    captureMilestone(user.id, "cloudflare_connect_failed", {
      method: "keys",
      reason: result.problem,
    });
    return fail(conflict ? 409 : 400, KEY_PROBLEMS[result.problem], values);
  }
  // Trial files move to the new bucket in the background (SPEC §6.4).
  captureMilestone(user.id, "cloudflare_connect_succeeded", { method: "keys" });
  await queueMigration(env, scope.tenantId);
  return redirect(result.corsSet ? "/storage?connected=1" : "/storage?connected=cors");
}

export const meta: Route.MetaFunction = () => [{ title: "Storage · Zippitry" }];

const CONN_STATUS = {
  ok: { tone: "success", label: "Connected" },
  broken: { tone: "danger", label: "Not working" },
  migrating: { tone: "neutral", label: "Moving files" },
} as const;

// Why the daily check marked the connection broken (`last_error`, a ProbeProblem).
const BROKEN_REASONS: Record<string, string> = {
  unauthorized: "Cloudflare no longer knows its key. It may have been deleted.",
  signature: "Its key's secret no longer matches.",
  denied: "Its key may no longer read and write in the bucket.",
  no_bucket: "The bucket no longer exists.",
};

const External = ({ href, children }: { href: string; children: ReactNode }) => (
  <a
    className="font-medium underline underline-offset-4"
    href={href}
    target="_blank"
    rel="noreferrer"
  >
    {children}
  </a>
);

// Cloudflare's dashboard replaces `:account` with the account the creator picks there.
const R2_DASHBOARD = "https://dash.cloudflare.com/?to=/:account/r2/overview";

// Where the files uploaded before connecting are (SPEC §6.4). They keep working while they move.
type ToMove = { files: number; bytes: number; missing: number } | null;
const filesText = (n: number) => (n === 1 ? "1 file" : `${n} files`);
function movingText(working: boolean, toMove: ToMove, used: number) {
  const left = toMove?.files ?? 0;
  const missing = toMove?.missing
    ? ` ${filesText(toMove.missing)} could not be moved, because ${toMove.missing === 1 ? "its copy here is" : "their copies here are"} missing. Remove ${toMove.missing === 1 ? "it" : "them"} and upload again.`
    : "";
  if (left > 0 && working) {
    return `Moving ${filesText(left)} (${formatBytes(toMove?.bytes ?? 0)}) from here to your bucket. They keep working meanwhile.${missing}`;
  }
  if (left > 0) {
    return `Files you uploaded before connecting are still kept here and keep working. They move to your bucket once it works again.${missing}`;
  }
  if (used > 0) {
    const yours = missing ? "Your other files" : "Your files";
    return `${yours} are in your bucket. The space they used here is freed within an hour.${missing}`;
  }
  return `New uploads don't count toward this.${missing}`;
}

export default function Storage({ loaderData, actionData }: Route.ComponentProps) {
  const {
    conn,
    readOnly,
    ready,
    oauth,
    accounts,
    r2Off,
    error,
    leftover,
    connected,
    cors,
    toMove,
  } = loaderData;
  const errors: Errors = actionData?.errors ?? {};
  const values = actionData?.values;
  const checking = useNavigation().state === "submitting";
  const used = `${formatBytes(loaderData.trialBytesUsed)} of ${formatBytes(loaderData.trialQuota)} used`;
  const canConnect = readOnly === null && ready;
  const connectLabel = r2Off || error ? "Try again" : conn ? "Reconnect" : "Connect Cloudflare";
  return (
    <DashboardFrame current="storage">
      <PageHeader title="Storage" />
      <div className="max-w-2xl">
        {readOnly && <p className="mt-2 text-sm text-danger">{readOnly}</p>}
        {!readOnly && !ready && <p className="mt-2 text-sm text-danger">{NOT_SET_UP}</p>}
        {errors.form && errors.form !== readOnly && ready && (
          <p role="alert" className="mt-2 text-sm text-danger">
            {errors.form}
          </p>
        )}
        {connected && !actionData && (
          <p role="status" className="mt-2 text-sm text-success">
            Your bucket is connected. A test file was written, read and deleted.
          </p>
        )}

        <section className="mt-8">
          <div className="flex flex-wrap items-center gap-3">
            <h2 className="text-lg font-semibold tracking-tight">Your Cloudflare R2</h2>
            <Pill tone={conn ? CONN_STATUS[conn.status].tone : "neutral"}>
              {conn ? CONN_STATUS[conn.status].label : "Not connected"}
            </Pill>
          </div>
          {conn ? (
            <>
              <dl className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
                <div>
                  <dt className="text-muted">Bucket</dt>
                  <dd className="font-mono break-all">{conn.bucket}</dd>
                </div>
                <div>
                  <dt className="text-muted">Cloudflare account ID</dt>
                  <dd className="font-mono break-all">{conn.accountId}</dd>
                </div>
              </dl>
              {conn.status === "broken" && (
                <p className="mt-4 text-sm text-danger">
                  Visitors can't download files kept in this bucket.{" "}
                  {conn.lastError && BROKEN_REASONS[conn.lastError]} Reconnect it below.
                </p>
              )}
              {conn.status === "ok" && loaderData.ownStorage && (
                <p className="mt-4 text-sm">New uploads go to this bucket, up to 2 GB a file.</p>
              )}
              <details className="mt-4 text-sm" open={connected === "cors"}>
                <summary className="cursor-pointer rounded-sm font-medium hover:text-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                  {connected === "cors"
                    ? "One more step: allow uploads from this page"
                    : "The bucket's CORS policy"}
                </summary>
                <p className="mt-2 text-muted">
                  {connected === "cors" &&
                    "Your key may not change the bucket's settings, so please do this by hand. "}
                  In <External href={R2_DASHBOARD}>Cloudflare's R2 page</External>, open the bucket,
                  then Settings, CORS Policy, JSON. It has to include this rule:
                </p>
                <pre className="mt-2 overflow-x-auto rounded-md bg-subtle p-3 font-mono text-xs">
                  {cors}
                </pre>
              </details>
            </>
          ) : (
            <p className="mt-2 text-sm text-muted">
              Keep your files in your own Cloudflare account. R2 has a free monthly allowance and no
              download fees.
            </p>
          )}
        </section>

        <section className="mt-10 border-t border-border pt-8">
          <h2 className="text-lg font-semibold tracking-tight">Trial storage</h2>
          <p className="mt-2 text-sm tabular-nums">{used}</p>
          <progress
            aria-label="Trial storage used"
            className="mt-2 h-2 w-full appearance-none overflow-hidden rounded-full bg-subtle [&::-moz-progress-bar]:bg-accent [&::-webkit-progress-bar]:bg-subtle [&::-webkit-progress-value]:bg-accent"
            value={loaderData.trialBytesUsed}
            max={loaderData.trialQuota}
          />
          {conn && loaderData.ownStorage && (
            <p role="status" className="mt-2 text-sm text-muted">
              {movingText(conn.status === "ok", toMove, loaderData.trialBytesUsed)}
            </p>
          )}
        </section>

        {canConnect && (
          <section className="mt-10 border-t border-border pt-8">
            <h2 className="text-lg font-semibold tracking-tight">
              {accounts ? "Choose an account" : conn ? "Reconnect" : "Connect Cloudflare"}
            </h2>
            {error && (
              <p role="alert" className="mt-2 text-sm text-danger">
                {error}
              </p>
            )}
            {leftover && (
              <p role="alert" className="mt-2 text-sm text-danger">
                We couldn't clean up after that attempt. A bucket or API token whose name starts
                with “zippitry-” may remain in your Cloudflare account. You can delete the ones
                created just now; keep those your connection uses.
              </p>
            )}
            {r2Off && (
              <div role="alert" className="mt-2 text-sm">
                <p className="text-danger">R2 isn't turned on in that Cloudflare account.</p>
                <ol className="mt-2 list-decimal space-y-1 pl-5">
                  <li>
                    Open <External href={R2_DASHBOARD}>R2 in Cloudflare's dashboard</External>.
                  </li>
                  <li>Finish the checkout. It asks for a card, and $0 is due today.</li>
                  <li>Come back here and press “Try again”.</li>
                </ol>
              </div>
            )}
            {oauth && accounts && (
              <>
                <p className="mt-2 text-sm text-muted">
                  You shared several Cloudflare accounts. Where should your files go? Cloudflare
                  then asks once more: choose the same account and switch on “Account API Tokens
                  Write” again.
                </p>
                <ul className="mt-4 grid gap-2">
                  {accounts.map((account) => (
                    <li key={account.id}>
                      {/* A plain form: it goes off-site, so this is a full navigation. */}
                      <form method="post" action="/storage" className="grid">
                        <input type="hidden" name="intent" value="connect" />
                        <input type="hidden" name="account" value={account.id} />
                        <Button type="submit" variant="secondary" className="min-w-0">
                          <span className="truncate">{account.name || account.id}</span>
                        </Button>
                      </form>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {oauth && !accounts && (
              <>
                <p className="mt-3 text-sm">
                  On Cloudflare's screen, switch on <strong>Account API Tokens Write</strong>. It is
                  off at first, and connecting doesn't work without it.
                </p>
                <p className="mt-2 text-sm text-muted">
                  We use the access once, to make a bucket and a key that opens only that bucket.
                  Then we give it back.
                  {conn &&
                    " Reconnecting the same account keeps your bucket and makes a new key. You can delete the old one in Cloudflare."}
                </p>
                <form method="post" action="/storage" className="mt-4">
                  <input type="hidden" name="intent" value="connect" />
                  <Button type="submit">{connectLabel}</Button>
                </form>
              </>
            )}
            <details className="mt-6" open={!oauth || actionData !== undefined}>
              <summary className="cursor-pointer rounded-sm text-sm font-medium hover:text-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
                Paste keys by hand
              </summary>
              <p className="mt-2 text-sm text-muted">
                In <External href={R2_DASHBOARD}>Cloudflare's R2 page</External>, create a bucket,
                then under API Tokens create a token with Object Read &amp; Write for that bucket
                only. Buckets with a jurisdiction (EU, US, FedRAMP) are not supported.
              </p>
              <Form method="post" action="/storage" className="mt-4 grid gap-4" autoComplete="off">
                <input type="hidden" name="intent" value="keys" />
                <Input
                  label="Account ID"
                  name="accountId"
                  defaultValue={values?.accountId}
                  error={errors.accountId}
                  required
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <Input
                  label="Bucket name"
                  name="bucket"
                  defaultValue={values?.bucket}
                  error={errors.bucket}
                  required
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <Input
                  label="Access key ID"
                  name="accessKeyId"
                  error={errors.accessKeyId}
                  required
                  autoCapitalize="none"
                  spellCheck={false}
                />
                <Input
                  label="Secret access key"
                  name="secretAccessKey"
                  type="password"
                  autoComplete="off"
                  error={errors.secretAccessKey}
                  hint="Stored encrypted and never shown again."
                  required
                />
                <Button
                  type="submit"
                  variant="secondary"
                  disabled={checking}
                  className="justify-self-start"
                >
                  {checking ? "Checking the keys…" : "Connect with these keys"}
                </Button>
              </Form>
            </details>
          </section>
        )}
      </div>
    </DashboardFrame>
  );
}
