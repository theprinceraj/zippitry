// S3 multipart uploads for large files (SPEC §6.3), for any bucket a signer can sign for. The
// Worker creates, completes and aborts the upload with small XML requests and signs one URL per
// part; the browser PUTs the parts straight to R2. An upload nobody ends is aborted by R2 after
// 7 days.
import { AwsClient } from "aws4fetch";

import { logError } from "./log";

// Storage could not be reached or refused a request. Holds its status and code only, no signed URL.
export class StorageError extends Error {}
// For the small requests the Worker sends itself.
export const REQUEST_TIMEOUT_MS = 10_000;

export type Signer = { client: AwsClient; objectUrl: (key: string) => URL };

// Signs for one bucket of one Cloudflare account. Both go into the URL as they are.
export function bucketSigner(
  account: string,
  bucket: string,
  { accessKeyId, secretAccessKey }: { accessKeyId: string; secretAccessKey: string },
): Signer {
  const client = new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: "auto" });
  const base = `https://${account}.r2.cloudflarestorage.com/${bucket}/`;
  return {
    client,
    objectUrl: (key) => new URL(base + key.split("/").map(encodeURIComponent).join("/")),
  };
}

// Files above this go up in parts.
export const MULTIPART_THRESHOLD_BYTES = 100 * 1024 * 1024;
// R2 wants equal parts of at least 5 MiB (the last may be shorter) and at most 10,000 of them.
export const PART_SIZE_BYTES = 32 * 1024 * 1024;
export const PART_URL_TTL_SECONDS = 5 * 60;

// What the browser sends back is checked against these, so neither can carry XML or be unbounded.
const UPLOAD_ID_PATTERN = /^[\w.~+/=-]{1,1024}$/;
const ETAG_PATTERN = /^"?([\w+/=-]{1,128})"?$/;

export const isUploadId = (value: string) => UPLOAD_ID_PATTERN.test(value);
export const partCount = (size: number) => Math.ceil(size / PART_SIZE_BYTES);

// Sends one signed request. `code` is S3's error code, which can also come with a 200. Failures
// are reported by status and code only: the URL and headers are signed.
export async function send(
  signer: Signer,
  key: string,
  query: Record<string, string>,
  init: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
    redirect?: "manual";
    signal?: AbortSignal;
  },
) {
  const url = signer.objectUrl(key);
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  const res = await fetch(await signer.client.sign(url, init));
  const text = await res.text();
  const code = /<Error>[\s\S]*?<Code>(\w+)<\/Code>/.exec(text)?.[1];
  return { ok: res.ok && !/<Error>/.test(text), status: res.status, code, text };
}

export async function createMultipart(signer: Signer, key: string, mime: string): Promise<string> {
  const init = {
    method: "POST",
    headers: { "Content-Type": mime },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
  const res = await send(signer, key, { uploads: "" }, init).catch((error: unknown) => {
    throw new StorageError("multipart: create failed (no answer)", { cause: error });
  });
  const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(res.text)?.[1] ?? "";
  if (!res.ok || !isUploadId(uploadId)) {
    throw new StorageError(
      `multipart: create failed (${res.status} ${res.code ?? "no upload ID"})`,
    );
  }
  return uploadId;
}

// A presigned PUT for one part of a file of `size` bytes, for exactly that part's length. Null
// when the file has no such part.
export async function signPart(
  signer: Signer,
  key: string,
  uploadId: string,
  size: number,
  partNumber: number,
): Promise<string | null> {
  const count = partCount(size);
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > count) return null;
  const length = partNumber < count ? PART_SIZE_BYTES : size - PART_SIZE_BYTES * (count - 1);
  const url = signer.objectUrl(key);
  url.searchParams.set("partNumber", String(partNumber));
  url.searchParams.set("uploadId", uploadId);
  url.searchParams.set("X-Amz-Expires", String(PART_URL_TTL_SECONDS));
  const signed = await signer.client.sign(url, {
    method: "PUT",
    headers: { "Content-Length": String(length) },
    aws: { signQuery: true, allHeaders: true },
  });
  return signed.url;
}

// The parts' ETags as the browser sends them: a JSON array, part 1 first, one for every part of a
// file of `size` bytes. Null when it is anything else.
export function parseEtags(json: string, size: number): string[] | null {
  const count = partCount(size);
  if (json.length > count * 140 + 2) return null;
  let list: unknown;
  try {
    list = JSON.parse(json);
  } catch {
    return null;
  }
  if (!Array.isArray(list) || list.length !== count) return null;
  const etags = list.map((etag) =>
    typeof etag === "string" ? ETAG_PATTERN.exec(etag)?.[1] : undefined,
  );
  return etags.every((etag) => etag !== undefined) ? etags : null;
}

// S3 error codes worth sending the same request again for; they can come with a 200.
const TRANSIENT_CODES = new Set([
  "InternalError",
  "ServiceUnavailable",
  "SlowDown",
  "TooManyRequests",
]);

// Joins the parts into the object: `retry` when R2 failed in a way that may pass. An upload R2 no longer knows counts as done: an earlier
// complete may have worked without its answer arriving, and the caller's HEAD tells.
export async function completeMultipart(
  signer: Signer,
  key: string,
  uploadId: string,
  etags: string[],
): Promise<"done" | "retry" | "failed"> {
  const parts = etags.map(
    (etag, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>"${etag}"</ETag></Part>`,
  );
  let res;
  try {
    res = await send(
      signer,
      key,
      { uploadId },
      {
        method: "POST",
        headers: { "Content-Type": "application/xml" },
        body: `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`,
      },
    );
  } catch (error) {
    logError("multipart: complete failed", error);
    return "retry";
  }
  if (res.ok || res.code === "NoSuchUpload") return "done";
  logError("multipart: complete failed", undefined, { status: res.status, code: res.code });
  return res.status >= 500 || res.status === 429 || TRANSIENT_CODES.has(res.code ?? "")
    ? "retry"
    : "failed";
}

// Drops the parts sent so far. A failure is only logged, because R2 aborts the upload itself later.
export async function abortMultipart(signer: Signer, key: string, uploadId: string) {
  try {
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const res = await send(signer, key, { uploadId }, { method: "DELETE", signal });
    if (res.ok || res.code === "NoSuchUpload" || res.code === "NoSuchBucket") return;
    logError("multipart: abort failed", undefined, { status: res.status, code: res.code });
  } catch (error) {
    logError("multipart: abort failed", error);
  }
}
