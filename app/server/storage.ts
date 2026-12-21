// A creator's own R2 bucket over its S3 API (SPEC §6.1): the probe that proves a key works, the
// CORS policy the dashboard's uploads need, and connecting with keys pasted by hand. Connecting
// with OAuth is in cloudflare.ts.
import type { Db } from "./db/client";
import { logError } from "./log";
import { bucketSigner, send, type Signer } from "./multipart";
import type { TenantScope } from "./repo/scope";
import { getStorageConn, hasByoFiles, saveStorageConn } from "./repo/storage-conns";
import { encryptSecret } from "./storage-crypto";

export const PROBE_KEY = ".zippitry-probe";
// A new key answers 401 for a few seconds (4.5 s in ADR-0002's run).
export const PROBE_TRIES = 15;
const PROBE_RETRY_MS = 1000;
const REQUEST_TIMEOUT_MS = 10_000;

// How long checking pasted keys may take.
const KEYS_TIME_MS = 25_000;

// A request's timeout: ten seconds, or less when `until` (in epoch ms) comes first. Throws when
// that has passed, so nothing more is started.
export function signalUntil(until: number): AbortSignal {
  const left = until - Date.now();
  if (left <= 0) throw new Error("out of time");
  return AbortSignal.timeout(Math.min(left, REQUEST_TIMEOUT_MS));
}

// Never follows a redirect: only the bucket's own host may answer.
const guarded = (until: number) => ({ redirect: "manual" as const, signal: signalUntil(until) });

// `unauthorized`: the key is unknown; `denied`: it may not write to this bucket; `signature`: the
// secret is wrong.
export type ProbeProblem = "unauthorized" | "denied" | "signature" | "no_bucket" | "failed";

export function problemOf(res: { status: number; code?: string }): ProbeProblem {
  if (res.status === 401) return "unauthorized";
  if (res.code === "SignatureDoesNotMatch") return "signature";
  if (res.status === 403) return "denied";
  if (res.code === "NoSuchBucket") return "no_bucket";
  return "failed";
}

// PUTs, GETs and DELETEs a small object. Null when all three work. A 401 is tried again for about
// 15 seconds over the three together, because a new key is not known everywhere at once, but never
// past `until`.
export async function probeBucket(signer: Signer, until: number): Promise<ProbeProblem | null> {
  const body = `zippitry ${crypto.randomUUID()}`;
  let tries = PROBE_TRIES;
  const attempt = async (method: "PUT" | "GET" | "DELETE"): Promise<ProbeProblem | null> => {
    for (;;) {
      let res;
      try {
        const init = { method, ...(method === "PUT" && { body }), ...guarded(until) };
        res = await send(signer, PROBE_KEY, {}, init);
      } catch (error) {
        logError("storage probe failed", error, { method });
        return "failed";
      }
      if (res.ok && (method !== "GET" || res.text === body)) return null;
      tries -= 1;
      if (res.status !== 401 || tries <= 0 || Date.now() + PROBE_RETRY_MS >= until) {
        logError("storage probe failed", undefined, { method, status: res.status, code: res.code });
        return problemOf(res);
      }
      await scheduler.wait(PROBE_RETRY_MS);
    }
  };
  const put = await attempt("PUT");
  if (put) return put;
  const get = await attempt("GET");
  // Also after a failed GET, so the probe object does not stay behind.
  const deleted = await attempt("DELETE");
  return get ?? deleted;
}

// What browser uploads from `origin` (https://app.<root>) need, as Cloudflare's dashboard and the
// S3 API name it.
const corsPolicy = (origin: string) => ({
  AllowedOrigins: [origin],
  AllowedMethods: ["GET", "PUT", "HEAD"],
  AllowedHeaders: ["Content-Type"],
  ExposeHeaders: ["ETag"],
  MaxAgeSeconds: 3600,
});

// To paste in Cloudflare's dashboard (the bucket's Settings > CORS Policy > JSON).
export const corsJson = (origin: string) => JSON.stringify([corsPolicy(origin)], null, 2);

// The same rule as Cloudflare's REST API takes it.
export function corsApiRule(origin: string) {
  const policy = corsPolicy(origin);
  return {
    allowed: {
      origins: policy.AllowedOrigins,
      methods: policy.AllowedMethods,
      headers: policy.AllowedHeaders,
    },
    exposeHeaders: policy.ExposeHeaders,
    maxAgeSeconds: policy.MaxAgeSeconds,
  };
}

const tags = (name: string, values: string[]) => values.map((v) => `<${name}>${v}</${name}>`);

// Adds our rule with the bucket's own key, keeping the creator's other rules. False when the key
// may not (one limited to objects cannot), so they have to paste `corsJson` themselves.
async function setCorsWithKey(signer: Signer, origin: string, until: number): Promise<boolean> {
  const policy = corsPolicy(origin);
  const parts = [
    ...tags("AllowedOrigin", policy.AllowedOrigins),
    ...tags("AllowedMethod", policy.AllowedMethods),
    ...tags("AllowedHeader", policy.AllowedHeaders),
    ...tags("ExposeHeader", policy.ExposeHeaders),
  ];
  const rule = `<CORSRule>${parts.join("")}<MaxAgeSeconds>${policy.MaxAgeSeconds}</MaxAgeSeconds></CORSRule>`;
  try {
    const current = await send(signer, "", { cors: "" }, { method: "GET", ...guarded(until) });
    if (!current.ok && current.code !== "NoSuchCORSConfiguration") return false;
    const rules = current.text.match(/<CORSRule>[\s\S]*?<\/CORSRule>/g) ?? [];
    const isOurs = (text: string) =>
      parts.every((part) => text.toLowerCase().includes(part.toLowerCase()));
    if (rules.some(isOurs)) return true;
    const saved = await send(
      signer,
      "",
      { cors: "" },
      {
        method: "PUT",
        headers: { "Content-Type": "application/xml" },
        body: `<CORSConfiguration>${rules.join("")}${rule}</CORSConfiguration>`,
        ...guarded(until),
      },
    );
    return saved.ok;
  } catch (error) {
    logError("storage CORS failed", error);
    return false;
  }
}

export type StorageKeys = {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
};

// Encrypts the secret and saves the connection. False when the stored one changed since `previous`
// was read (see saveStorageConn).
export const saveConnection = async (
  env: { STORAGE_KEK?: string },
  scope: TenantScope,
  db: Db,
  { accountId, bucket, accessKeyId, secretAccessKey }: StorageKeys,
  previous: Awaited<ReturnType<typeof getStorageConn>>,
) =>
  saveStorageConn(
    scope,
    db,
    {
      cfAccountId: accountId,
      bucket,
      accessKeyId,
      ...(await encryptSecret(env, scope.tenantId, secretAccessKey)),
    },
    previous,
  );

// Connects a bucket with keys the creator made in Cloudflare's dashboard. `keys` must be checked
// against the schemas in db/schema.ts first: they become the hostname and path we call.
export async function connectWithKeys(
  env: { STORAGE_KEK?: string },
  scope: TenantScope,
  db: Db,
  keys: StorageKeys,
  origin: string,
): Promise<
  { ok: true; corsSet: boolean } | { ok: false; problem: ProbeProblem | "in_use" | "changed" }
> {
  const until = Date.now() + KEYS_TIME_MS;
  const current = await getStorageConn(scope, db);
  const sameBucket = current?.cfAccountId === keys.accountId && current.bucket === keys.bucket;
  if (!sameBucket && (await hasByoFiles(scope, db))) return { ok: false, problem: "in_use" };
  const signer = bucketSigner(keys.accountId, keys.bucket, keys);
  const problem = await probeBucket(signer, until);
  if (problem) return { ok: false, problem };
  const corsSet = await setCorsWithKey(signer, origin, until);
  if (!(await saveConnection(env, scope, db, keys, current))) {
    return { ok: false, problem: "changed" };
  }
  return { ok: true, corsSet };
}
