// The browser's side of a multipart upload (SPEC §6.3): cuts the file into parts and sends a few
// at a time, each on a URL signed just before it is used. Signing and the PUT are passed in.
const PART_CONCURRENCY = 3;
// Waits between tries: together about 30 s, to outlast a short loss of connection.
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16_000];
export const NO_ETAG =
  "Storage did not confirm a part of this file. Check that the bucket's CORS settings expose the ETag header.";

// A failure that sending the same request again cannot fix.
export class NoRetryError extends Error {}

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

// Runs `send` again after each failure, until the waits are used up or `signal` aborts.
export async function withRetry<T>(
  send: () => Promise<T>,
  delaysMs = RETRY_DELAYS_MS,
  signal?: AbortSignal,
): Promise<T> {
  for (const delay of delaysMs) {
    try {
      return await send();
    } catch (error) {
      if (error instanceof NoRetryError || signal?.aborted) throw error;
      await wait(delay, signal);
      signal?.throwIfAborted();
    }
  }
  return send();
}

type PartsUpload = {
  file: Blob;
  partSize: number;
  signPart: (partNumber: number) => Promise<string>;
  // Resolves to the answer's ETag header, null when the browser may not read it.
  put: (
    url: string,
    body: Blob,
    onProgress: (loaded: number) => void,
    signal: AbortSignal,
  ) => Promise<string | null>;
  // Gets the bytes sent so far over all parts.
  onProgress: (loaded: number) => void;
  retryDelaysMs?: number[];
};

// Returns the parts' ETags, part 1 first. When a part keeps failing the others are stopped and
// its error is thrown once none is running, so the caller can abort the upload.
export async function uploadParts(upload: PartsUpload): Promise<string[]> {
  const { file, partSize, signPart, put, onProgress, retryDelaysMs } = upload;
  const count = Math.ceil(file.size / partSize);
  const loaded = Array.from({ length: count }, () => 0);
  const etags = Array.from({ length: count }, () => "");
  const stop = new AbortController();
  let next = 0;

  async function sendPart(index: number) {
    const body = file.slice(index * partSize, (index + 1) * partSize);
    const report = (bytes: number) => {
      if (stop.signal.aborted) return;
      loaded[index] = bytes;
      onProgress(loaded.reduce((sum, n) => sum + n, 0));
    };
    const send = async () => {
      try {
        const url = await signPart(index + 1);
        stop.signal.throwIfAborted();
        const etag = await put(url, body, report, stop.signal);
        report(body.size);
        return etag;
      } catch (error) {
        report(0);
        throw error;
      }
    };
    return withRetry(send, retryDelaysMs, stop.signal);
  }

  async function sendParts() {
    try {
      while (next < count && !stop.signal.aborted) {
        const index = next++;
        const etag = await sendPart(index);
        if (!etag) throw new Error(NO_ETAG);
        etags[index] = etag;
      }
    } catch (error) {
      // Only the first abort's reason is kept.
      stop.abort(error);
    }
  }
  await Promise.all(Array.from({ length: PART_CONCURRENCY }, sendParts));
  stop.signal.throwIfAborted();
  return etags;
}
