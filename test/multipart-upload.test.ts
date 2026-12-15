import { afterEach, describe, expect, it, vi } from "vitest";

import { NO_ETAG, NoRetryError, uploadParts, withRetry } from "~/lib/multipart-upload";

const file = new Blob(["aaaabbbbccccddddee"]); // 18 bytes: four parts of 4 and one of 2
const signPart = async (partNumber: number) => `part-${partNumber}`;
const base = { file, partSize: 4, signPart, onProgress: () => {}, retryDelaysMs: [0, 0] };
const tick = () => new Promise((resolve) => setTimeout(resolve, 1));

describe("uploadParts", () => {
  it("sends every part, at most three at a time, and returns the ETags in order", async () => {
    const sent: Record<string, string> = {};
    let running = 0;
    let most = 0;
    const etags = await uploadParts({
      ...base,
      put: async (url, body) => {
        most = Math.max(most, ++running);
        // The first part finishes last.
        for (let i = 0; i < (url === "part-1" ? 8 : 1); i++) await tick();
        running--;
        sent[url] = await body.text();
        return `"etag-${url}"`;
      },
    });
    expect(sent).toEqual({
      "part-1": "aaaa",
      "part-2": "bbbb",
      "part-3": "cccc",
      "part-4": "dddd",
      "part-5": "ee",
    });
    expect(etags).toEqual([1, 2, 3, 4, 5].map((n) => `"etag-part-${n}"`));
    expect(most).toBe(3);
  });

  it("reports the bytes of all parts together, taking back those of a failed try", async () => {
    const seen: number[] = [];
    let failed = false;
    await uploadParts({
      ...base,
      file: file.slice(0, 8),
      onProgress: (loaded) => seen.push(loaded),
      put: async (url, _body, onProgress) => {
        if (url === "part-2") await tick();
        onProgress(3);
        if (url === "part-2" && !failed) {
          failed = true;
          throw new Error("network");
        }
        return "e";
      },
    });
    expect(seen).toEqual([3, 4, 7, 4, 7, 8]);
  });

  it("signs a fresh URL for each try and gives up after the last one", async () => {
    let signed = 0;
    const upload = uploadParts({
      ...base,
      file: file.slice(0, 4),
      signPart: async () => `try-${++signed}`,
      put: async (url) => {
        throw new Error(url);
      },
    });
    await expect(upload).rejects.toThrow("try-3");
    expect(signed).toBe(3);
  });

  it("does not try again when the server refuses to sign a part", async () => {
    let signed = 0;
    const upload = uploadParts({
      ...base,
      file: file.slice(0, 4),
      signPart: async () => {
        signed++;
        throw new NoRetryError("gone");
      },
      put: async () => "e",
    });
    await expect(upload).rejects.toThrow("gone");
    expect(signed).toBe(1);
  });

  it("does not sit out another part's wait once one fails for good", async () => {
    const upload = uploadParts({
      ...base,
      retryDelaysMs: [60_000],
      signPart: async (partNumber) => {
        if (partNumber > 1) throw new Error("network");
        await tick();
        throw new NoRetryError("gone");
      },
      put: async () => "e",
    });
    await expect(upload).rejects.toThrow("gone");
  });

  it("stops the other parts when one fails for good, and waits for them", async () => {
    const started: string[] = [];
    let stopped = 0;
    const upload = uploadParts({
      ...base,
      put: (url, _body, _onProgress, signal) => {
        started.push(url);
        if (url === "part-1") return Promise.reject(new Error("refused"));
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            stopped++;
            reject(new Error("stopped"));
          });
        });
      },
    });
    await expect(upload).rejects.toThrow("refused");
    expect(stopped).toBe(2);
    expect(new Set(started)).toEqual(new Set(["part-1", "part-2", "part-3"]));
  });

  it("fails with a clear error, without a retry, when the ETag cannot be read", async () => {
    let puts = 0;
    const put = async () => {
      puts++;
      return null;
    };
    await expect(uploadParts({ ...base, file: file.slice(0, 4), put })).rejects.toThrow(NO_ETAG);
    expect(puts).toBe(1);
  });
});

describe("withRetry", () => {
  afterEach(() => vi.useRealTimers());

  it("outlasts about 30 s of failures, as the uploader's complete does", async () => {
    vi.useFakeTimers();
    const from = Date.now();
    const result = withRetry(async () => {
      if (Date.now() - from < 30_000) throw new Error("502");
      return "done";
    });
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await result).toBe("done");
  });

  it("stops at a failure that cannot pass", async () => {
    const send = vi.fn<() => Promise<string>>(async () => {
      throw new NoRetryError("409");
    });
    await expect(withRetry(send, [0, 0])).rejects.toThrow("409");
    expect(send).toHaveBeenCalledTimes(1);
  });
});
