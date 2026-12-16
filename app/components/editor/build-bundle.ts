// Builds a resource's "Download all" zip in the creator's browser (SPEC §6.3): files come from R2
// and the zip goes back to it on presigned URLs, so no bytes pass through the Worker.
import { z } from "zod";

import { withRetry } from "~/lib/multipart-upload";
import { ConflictError, FALLBACK, post } from "./file-uploader";

const sources = z.object({
  files: z.array(z.object({ id: z.string(), name: z.string(), url: z.string() })),
});
const started = z.object({
  fileId: z.string(),
  url: z.string(),
  headers: z.record(z.string(), z.string()),
});

// Names for the zip's entries, in order: no path, nothing a file system refuses, and no two alike
// even where case does not count ("a.txt", "A (2).txt").
export function entryNames(names: string[]): string[] {
  const taken = new Set<string>();
  return names.map((name) => {
    const safe =
      name
        // oxlint-disable-next-line no-control-regex -- control characters are what it removes
        .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, "_")
        .replace(/[. ]+$/, "")
        // Device names on Windows, with any extension.
        .replace(/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[\d¹²³]) *(?=\.|$)/i, "_$&")
        // fflate keys a plain object by name, where this one would set the prototype.
        .replace(/^__proto__$/, "_proto_") || "file";
    const dot = safe.lastIndexOf(".");
    const [stem, extension] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, ""];
    let unique = safe;
    for (let n = 2; taken.has(unique.toLowerCase()); n++) unique = `${stem} (${n})${extension}`;
    taken.add(unique.toLowerCase());
    return unique;
  });
}

// Stored, not compressed: most files are compressed already, and the size is known beforehand.
// fflate loads only here, when a zip is built.
export async function zipFiles(files: { name: string; bytes: Uint8Array }[]) {
  const { zipSync } = await import("fflate");
  const names = entryNames(files.map((file) => file.name));
  return zipSync(Object.fromEntries(files.map((file, i) => [names[i], file.bytes])), { level: 0 });
}

// A request to R2. A refusal carries no CORS headers, so it looks like a network error.
async function transfer(url: string, init: RequestInit, message: string) {
  const res = await fetch(url, init).catch(() => null);
  if (!res?.ok) throw new Error(message);
  return res;
}

async function ask<T>(schema: z.ZodType<T>, resourceId: string, fields: Record<string, string>) {
  const answer = schema.safeParse(await post(resourceId, fields));
  // Not JSON: the sign-in page, for one.
  if (!answer.success) throw new Error(FALLBACK);
  return answer.data;
}

export async function buildBundle(resourceId: string) {
  const { files } = await ask(sources, resourceId, { intent: "bundle-sources" });
  const zip = await zipFiles(
    await Promise.all(
      files.map(async ({ name, url }) => {
        const res = await transfer(url, {}, "Your files could not be read to zip them.");
        return { name, bytes: new Uint8Array(await res.arrayBuffer()) };
      }),
    ),
  );
  const { fileId, url, headers } = await ask(started, resourceId, {
    intent: "bundle-start",
    files: files.map((file) => file.id).join(","),
    size: String(zip.length),
  });
  try {
    await transfer(url, { method: "PUT", headers, body: zip }, "The zip could not be uploaded.");
    await withRetry(() => post(resourceId, { intent: "complete", fileId }));
  } catch (error) {
    // Cancels it, so another attempt can start.
    await post(resourceId, { intent: "remove", fileId }).catch(() => {});
    // A 409 here is not "another tab is building": that is only said by the two asks above.
    throw error instanceof ConflictError ? new Error(error.message) : error;
  }
}
