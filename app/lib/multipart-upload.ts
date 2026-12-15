// The browser's side of a multipart upload (SPEC §6.3): cuts the file into parts and sends a few
// at a time, each on a URL signed just before it is used. Signing and the PUT are passed in.
const PART_CONCURRENCY = 3;
export const PART_ATTEMPTS = 3;
export const NO_ETAG =
  "Storage did not confirm a part of this file. Check that the bucket's CORS settings expose the ETag header.";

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
  retryDelayMs?: number;
};

// Returns the parts' ETags, part 1 first. When a part keeps failing the others are stopped and
// its error is thrown once none is running, so the caller can abort the upload.
export async function uploadParts(upload: PartsUpload): Promise<string[]> {
  const { file, partSize, signPart, put, onProgress, retryDelayMs = 1000 } = upload;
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
    for (let attempt = 1; ; attempt++) {
      try {
        const url = await signPart(index + 1);
        stop.signal.throwIfAborted();
        const etag = await put(url, body, report, stop.signal);
        report(body.size);
        return etag;
      } catch (error) {
        if (attempt === PART_ATTEMPTS) throw error;
        report(0);
        await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
        stop.signal.throwIfAborted();
      }
    }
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
