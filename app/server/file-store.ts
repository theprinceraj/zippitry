// Where files live (SPEC §6): our trial bucket or the creator's own. `openStore` is the only place
// that picks a bucket, always by a file's `location`, and that decrypts a creator's key, for the
// request or job that uses it.
import type { Db } from "./db/client";
import type { FileLocation } from "./db/schema";
import { logError } from "./log";
import { bucketSigner, REQUEST_TIMEOUT_MS, send, type Signer, StorageError } from "./multipart";
import { scopeTenantId, type TenantScope } from "./repo/scope";
import { getStorageConn } from "./repo/storage-conns";
import { decryptSecret } from "./storage-crypto";

declare global {
  namespace Cloudflare {
    interface Env {
      // Workers secrets (.dev.vars locally): an R2 API token's S3 keys for the trial bucket, and
      // the Cloudflare account that holds it. Not in wrangler.jsonc, so not generated.
      TRIAL_R2_ACCOUNT_ID?: string;
      TRIAL_R2_ACCESS_KEY_ID?: string;
      TRIAL_R2_SECRET_ACCESS_KEY?: string;
    }
  }
}

export type StoreEnv = {
  TRIAL_BUCKET: R2Bucket;
  TRIAL_BUCKET_NAME?: string;
  TRIAL_R2_ACCOUNT_ID?: string;
  TRIAL_R2_ACCESS_KEY_ID?: string;
  TRIAL_R2_SECRET_ACCESS_KEY?: string;
  STORAGE_KEK?: string;
};

export type FileStore = {
  // Null for the trial bucket while its S3 keys are not set: nothing can be signed then.
  signer: Signer | null;
  // Null when there is no such object. Throws when storage cannot answer.
  head: (key: string) => Promise<{ size: number } | null>;
  // Throws when nothing was deleted. Keys in neither list were not tried; `error` is the first refusal.
  remove: (keys: string[]) => Promise<{ deleted: string[]; refused: string[]; error?: unknown }>;
};
export type ByoStore = FileStore & {
  signer: Signer;
  cfAccountId: string;
  bucket: string;
  // Streams `size` bytes to `key`, for moving a trial file (SPEC §6.4). Throws when not stored.
  put: (key: string, body: ReadableStream, size: number, mime: string) => Promise<void>;
};

// `tenants/{tenantId}/files/{fileId}/{name}` in our bucket, `zippitry/files/{fileId}/{name}` in the
// creator's, which may hold files of their own (SPEC §6.2). A file id is never used again.
export const objectKey = (
  location: FileLocation,
  scope: TenantScope,
  fileId: string,
  name: string,
) =>
  location === "trial"
    ? `tenants/${scopeTenantId(scope)}/files/${fileId}/${name}`
    : `zippitry/files/${fileId}/${name}`;

let warned = false;

// Fails closed: without the bucket name, account and both keys nothing is signed (logged once).
function trialSigner(env: StoreEnv) {
  const {
    TRIAL_BUCKET_NAME: bucket,
    TRIAL_R2_ACCOUNT_ID: account,
    TRIAL_R2_ACCESS_KEY_ID: accessKeyId,
    TRIAL_R2_SECRET_ACCESS_KEY: secretAccessKey,
  } = env;
  if (!bucket || !account || !accessKeyId || !secretAccessKey) {
    if (!warned) {
      logError(
        "uploads: TRIAL_BUCKET_NAME, TRIAL_R2_ACCOUNT_ID, TRIAL_R2_ACCESS_KEY_ID or TRIAL_R2_SECRET_ACCESS_KEY missing: uploads and downloads are off",
      );
    }
    warned = true;
    return null;
  }
  return bucketSigner(account, bucket, { accessKeyId, secretAccessKey });
}

// Our bucket: objects are read and deleted through the binding, which needs no keys.
export const trialStore = (env: StoreEnv): FileStore => ({
  signer: trialSigner(env),
  head: (key) => env.TRIAL_BUCKET.head(key),
  remove: async (keys) => {
    await env.TRIAL_BUCKET.delete(keys);
    return { deleted: keys, refused: [] };
  },
});

// A trial file is at most 50 MB, sent between two R2 buckets.
const PUT_TIMEOUT_MS = 5 * 60 * 1000;

// Deletes sent at a time: few, so a bucket that does not answer costs few requests.
const DELETE_CONCURRENCY = 5;

const failed = (action: string, res: { status: number; code?: string }) =>
  new StorageError(`storage: ${action} failed (${res.status} ${res.code ?? "no code"})`);

// The creator's bucket has no binding: the same operations over its S3 API, with their key.
export function byoStore(signer: Signer, cfAccountId: string, bucket: string): ByoStore {
  return {
    signer,
    cfAccountId,
    bucket,
    head: async (key) => {
      // Signed in the query, so the added header is not part of the signature. Without it the
      // answer for a compressible type may come without its length.
      const signed = await signer.client.sign(signer.objectUrl(key), {
        method: "HEAD",
        aws: { signQuery: true },
      });
      const res = await fetch(signed, {
        headers: { "Accept-Encoding": "identity" },
        redirect: "manual",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.status === 404) return null;
      const length = res.headers.get("Content-Length") ?? "";
      if (!res.ok || !/^\d+$/.test(length)) throw failed("head", res);
      return { size: Number(length) };
    },
    put: async (key, body, size, mime) => {
      // Signed in the query with an unsigned payload, so the body is streamed, never held.
      const signed = await signer.client.sign(signer.objectUrl(key), {
        method: "PUT",
        aws: { signQuery: true },
      });
      // R2 needs the length up front; this stream sends it and fails on any other.
      const { readable, writable } = new FixedLengthStream(size);
      // Never rejects: when the PUT fails first, the copy is abandoned with it.
      const piped = body.pipeTo(writable).then(
        () => null,
        (error: unknown) => error,
      );
      const res = await fetch(signed, {
        method: "PUT",
        headers: { "Content-Type": mime },
        body: readable,
        redirect: "manual",
        signal: AbortSignal.timeout(PUT_TIMEOUT_MS),
      });
      if (!res.ok) throw failed("put", res);
      const error = await piped;
      if (error)
        throw new StorageError("storage: put failed (reading the source)", { cause: error });
    },
    remove: async (keys) => {
      const deleted: string[] = [];
      const refused: string[] = [];
      let firstError: unknown;
      for (let i = 0; i < keys.length; i += DELETE_CONCURRENCY) {
        const answered = await Promise.all(
          keys.slice(i, i + DELETE_CONCURRENCY).map(async (key) => {
            try {
              const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
              const init = { method: "DELETE", redirect: "manual" as const, signal };
              const res = await send(signer, key, {}, init);
              // A 404 is a bucket that is gone, and its objects with it.
              if (!res.ok && res.status !== 404) throw failed("delete", res);
              deleted.push(key);
              return true;
            } catch (error) {
              refused.push(key);
              firstError ??= error;
              return error instanceof StorageError;
            }
          }),
        );
        // One object may be refused, e.g. under a bucket lock. No answer stops the rest.
        if (answered.includes(false)) break;
      }
      if (deleted.length === 0 && firstError) throw firstError;
      return { deleted, refused, error: firstError };
    },
  };
}

// The bucket of the files with this `location`. Null when the creator's cannot be used: not
// connected, marked as not working, or its key cannot be decrypted.
export async function openStore(
  env: StoreEnv,
  scope: TenantScope,
  db: Db,
  location: "byo",
): Promise<ByoStore | null>;
export async function openStore(
  env: StoreEnv,
  scope: TenantScope,
  db: Db,
  location: FileLocation,
): Promise<FileStore | null>;
export async function openStore(
  env: StoreEnv,
  scope: TenantScope,
  db: Db,
  location: FileLocation,
): Promise<FileStore | null> {
  if (location === "trial") return trialStore(env);
  const conn = await getStorageConn(scope, db);
  if (conn?.status !== "ok") return null;
  let secretAccessKey;
  try {
    secretAccessKey = await decryptSecret(env, scope.tenantId, conn);
  } catch (error) {
    logError("storage: a connection's key cannot be decrypted", error);
    return null;
  }
  const { cfAccountId, bucket, accessKeyId } = conn;
  const signer = bucketSigner(cfAccountId, bucket, { accessKeyId, secretAccessKey });
  return byoStore(signer, cfAccountId, bucket);
}
