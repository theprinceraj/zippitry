// The daily storage health check (SPEC §6.4): asks each creator's bucket, with its stored key,
// for the probe object, so a revoked key or a deleted bucket shows on the dashboard before
// visitors find it.
import type { Db } from "./db/client";
import type { StoreEnv } from "./file-store";
import { logError } from "./log";
import { bucketSigner, REQUEST_TIMEOUT_MS, send } from "./multipart";
import { PLATFORM_SCOPE } from "./repo/scope";
import { type ConnCheck, listConnsToCheck, recordConnChecks } from "./repo/storage-conns";
import { PROBE_KEY, problemOf } from "./storage";
import { decryptSecret } from "./storage-crypto";

// Its own cron trigger (wrangler.jsonc), so it has a Worker invocation of its own. On the Workers
// Free plan that is 50 D1 queries and 50 subrequests: the check spends 2 queries (the list and one
// batch of results) and one request per connection, so at most 40 connections a run, those checked
// longest ago first. The rest wait for the next run.
export const STORAGE_CHECK_CRON = "30 3 * * *";
export const CHECK_CONNS = 40;
// Requests sent at a time, as for deletions.
const CHECKS_AT_ONCE = 5;

type Conn = Awaited<ReturnType<typeof listConnsToCheck>>[number];

// S3 codes that, with a 401 or 403, mean the key or bucket refuses us. Without one, the answer may
// be from in front of the bucket (a Cloudflare error or challenge page), so it is unclear.
const REFUSAL_CODES = new Set([
  "AccessDenied",
  "InvalidAccessKeyId",
  "SignatureDoesNotMatch",
  "Unauthorized",
]);

// What the bucket refused (`ProbeProblem`), null when it answered, undefined when it did not say:
// a timeout, a network error or a 5xx changes nothing, so a short outage never shows the banner.
async function checkConn(env: { STORAGE_KEK?: string }, conn: Conn) {
  let secretAccessKey;
  try {
    secretAccessKey = await decryptSecret(env, conn.tenantId, conn);
  } catch (error) {
    // Our side (the KEK), not the creator's: not theirs to reconnect.
    logError("storage check: a connection's key cannot be decrypted", error, {
      tenantId: conn.tenantId,
    });
    return undefined;
  }
  const signer = bucketSigner(conn.cfAccountId, conn.bucket, {
    accessKeyId: conn.accessKeyId,
    secretAccessKey,
  });
  let res;
  try {
    // A GET, which every key we accept may send (Object Read & Write, or Bucket Item Write made
    // by connecting with Cloudflare), and which names the problem, unlike a HEAD. The probe object
    // was deleted on connect, so the usual answer is NoSuchKey; if one was left, only its first
    // byte is read.
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const headers = { Range: "bytes=0-0" };
    res = await send(signer, PROBE_KEY, {}, { method: "GET", headers, redirect: "manual", signal });
  } catch (error) {
    logError("storage check: no answer", error, { tenantId: conn.tenantId });
    return undefined;
  }
  if (res.ok || res.code === "NoSuchKey" || res.code === "InvalidRange") return null;
  const refused =
    res.code === "NoSuchBucket" ||
    ((res.status === 401 || res.status === 403) && REFUSAL_CODES.has(res.code ?? ""));
  if (refused) return problemOf(res);
  logError("storage check: unclear answer", undefined, {
    tenantId: conn.tenantId,
    status: res.status,
    code: res.code,
  });
  return undefined;
}

// A refusal marks the connection broken only if the run before was refused too (`last_error` set
// and no answer since), so a key changed seconds before the run is not taken for a broken one.
function resultOf(conn: Conn, refused: string | null | undefined): ConnCheck["result"] {
  if (refused === undefined) return undefined;
  if (refused === null) return { status: "ok", lastError: null };
  const confirmed = conn.status === "broken" || conn.lastError !== null;
  return { status: confirmed ? "broken" : "ok", lastError: refused };
}

export async function checkStorageConns(
  env: StoreEnv,
  db: Db,
  now = Date.now(),
  limit = CHECK_CONNS,
) {
  const conns = await listConnsToCheck(PLATFORM_SCOPE, db, limit);
  const checks: ConnCheck[] = [];
  for (let i = 0; i < conns.length; i += CHECKS_AT_ONCE) {
    await Promise.all(
      conns.slice(i, i + CHECKS_AT_ONCE).map(async (conn) => {
        // One connection that fails here costs only its own result.
        const refused = await checkConn(env, conn).catch((error: unknown) => {
          logError("storage check of a connection failed", error, { tenantId: conn.tenantId });
          return undefined;
        });
        const { tenantId, secretIv } = conn;
        checks.push({
          tenantId,
          secretIv,
          checkedAt: new Date(now),
          result: resultOf(conn, refused),
        });
      }),
    );
  }
  await recordConnChecks(PLATFORM_SCOPE, db, checks);
  if (conns.length >= limit) logError("storage check is behind", undefined, { limit });
}
