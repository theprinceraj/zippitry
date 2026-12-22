// The file-list block's body in the editor: the resource's files, an upload button and a progress
// bar per upload. Bytes go from the browser straight to R2 on presigned URLs (SPEC §6.3).
import { useContext, useId, useState } from "react";
import { Link, useRevalidator } from "react-router";
import { z } from "zod";

import { Button } from "~/components/ui/button";
import { formatBytes } from "~/lib/format-bytes";
import { NoRetryError, uploadParts, withRetry } from "~/lib/multipart-upload";
import { ResourceFilesContext } from "./files-context";

type Upload = { key: string; name: string; loaded: number; total: number; error?: string };

const failed = z.object({ error: z.string() });
export const started = z.union([
  z.object({
    fileId: z.string(),
    url: z.string(),
    headers: z.record(z.string(), z.string()),
  }),
  z.object({ fileId: z.string(), partSize: z.number().positive() }),
]);
const signedPart = z.object({ url: z.string() });
export const FALLBACK = "Something went wrong. Try again.";

// The server refused because of what exists now (409), not because of this request.
export class ConflictError extends NoRetryError {}

// A 4xx answer is final; a network error or a 5xx may pass.
export async function post(resourceId: string, fields: Record<string, string>): Promise<unknown> {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value);
  const res = await fetch(`/resources/${resourceId}/files`, { method: "POST", body });
  const json: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const message = failed.safeParse(json).data?.error ?? FALLBACK;
    if (res.status === 409) throw new ConflictError(message);
    throw res.status < 500 ? new NoRetryError(message) : new Error(message);
  }
  return json;
}

// No answer the browser may read: the connection broke, or storage refused without CORS headers.
class InterruptedError extends Error {}

// XMLHttpRequest, not fetch: only it reports upload progress.
// The URL is signed for these exact headers (and the body's length), so they are sent as given.
// Resolves to the ETag header, which only a multipart upload needs.
function put(
  url: string,
  headers: Record<string, string>,
  body: Blob,
  onProgress: (loaded: number) => void,
  signal?: AbortSignal,
) {
  return new Promise<string | null>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, value);
    xhr.upload.addEventListener("progress", (event) => onProgress(event.loaded));
    xhr.addEventListener("load", () =>
      xhr.status >= 200 && xhr.status < 300
        ? resolve(xhr.getResponseHeader("ETag"))
        : reject(new Error(FALLBACK)),
    );
    xhr.addEventListener("error", () =>
      reject(new InterruptedError("The upload was interrupted. Try again.")),
    );
    xhr.addEventListener("abort", () => reject(new Error("The upload was stopped.")));
    signal?.addEventListener("abort", () => xhr.abort());
    xhr.send(body);
  });
}

// Sends `body` as `start` was answered, in one PUT or in parts, and confirms it.
export async function sendAndComplete(
  resourceId: string,
  start: z.infer<typeof started>,
  body: Blob,
  onProgress: (loaded: number) => void,
) {
  const { fileId } = start;
  const confirm: Record<string, string> = { intent: "complete", fileId };
  if ("partSize" in start) {
    const etags = await uploadParts({
      file: body,
      partSize: start.partSize,
      signPart: async (partNumber) => {
        const fields = { intent: "part", fileId, partNumber: String(partNumber) };
        return signedPart.parse(await post(resourceId, fields)).url;
      },
      put: (url, part, onPart, signal) => put(url, {}, part, onPart, signal),
      onProgress,
    });
    confirm.etags = JSON.stringify(etags);
  } else {
    await put(start.url, start.headers, body, onProgress);
  }
  // The bytes are stored by now, so a passing failure must not throw them away.
  await withRetry(() => post(resourceId, confirm));
}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : FALLBACK);

// Who can get the files, when that may surprise the creator: a public list ignores the gates, and
// a gated one on a resource without gates can never be unlocked.
export function FileListNotice({ gated }: { gated: boolean }) {
  const ctx = useContext(ResourceFilesContext);
  if (!ctx || (gated && ctx.hasGates)) return null;
  // A div: BlockNote resets the padding and size of paragraphs inside the editor.
  return (
    <div className="rounded-md bg-subtle px-3 py-2 text-sm text-ink">
      {gated
        ? "Nobody can open these files yet: this resource has no gates. Add a gate, or make this list public."
        : "Anyone can download these files, even if this resource has gates."}
    </div>
  );
}

export function FileUploader({ editable }: { editable: boolean }) {
  const ctx = useContext(ResourceFilesContext);
  const { revalidate } = useRevalidator();
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const inputId = useId();
  if (!ctx) return null;
  const { resourceId, files, ownStorage, onUpload } = ctx;

  const update = (key: string, change: Partial<Upload>) =>
    setUploads((all) => all.map((u) => (u.key === key ? { ...u, ...change } : u)));

  async function upload(file: File) {
    const key = crypto.randomUUID();
    setUploads((all) => [...all, { key, name: file.name, loaded: 0, total: file.size }]);
    onUpload(1);
    let fileId: string | undefined;
    try {
      const start = started.parse(
        await post(resourceId, {
          intent: "start",
          name: file.name,
          size: String(file.size),
          mime: file.type,
        }),
      );
      fileId = start.fileId;
      await sendAndComplete(resourceId, start, file, (loaded) => update(key, { loaded }));
      setUploads((all) => all.filter((u) => u.key !== key));
      await revalidate();
    } catch (error) {
      const hint =
        ownStorage && error instanceof InterruptedError
          ? " If it keeps failing, check your bucket and its CORS policy on the Storage page."
          : "";
      update(key, { error: messageOf(error) + hint });
      // Cancels it, so its reserved quota is given back once the URL is dead (SPEC §6.2).
      // A multipart upload is aborted with it.
      if (fileId) {
        await post(resourceId, { intent: "remove", fileId }).catch(() => {});
      }
    } finally {
      onUpload(-1);
    }
  }

  async function remove(fileId: string) {
    setRemoveError(null);
    try {
      await post(resourceId, { intent: "remove", fileId });
      await revalidate();
    } catch (error) {
      setRemoveError(messageOf(error));
    }
  }

  return (
    <div className="grid grid-cols-1 gap-2">
      {files.length === 0 && uploads.length === 0 && (
        <p className="text-sm text-muted">No files yet.</p>
      )}
      <ul className="grid grid-cols-1 gap-1">
        {files.map((file) => (
          <li key={file.id} className="flex items-center justify-between gap-2 text-sm text-ink">
            <span className="truncate">
              {file.name} <span className="text-muted">· {formatBytes(file.size)}</span>
            </span>
            {editable && (
              <Button type="button" variant="ghost" size="sm" onClick={() => void remove(file.id)}>
                Remove
              </Button>
            )}
          </li>
        ))}
        {uploads.map((u) => (
          <li key={u.key} className="grid gap-1 text-sm">
            <span className="truncate text-ink">{u.name}</span>
            {u.error ? (
              <span className="flex items-center gap-2 text-danger">
                {u.error}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setUploads((all) => all.filter((x) => x.key !== u.key))}
                >
                  Dismiss
                </Button>
              </span>
            ) : (
              <progress
                className="w-full accent-accent"
                max={u.total}
                value={u.loaded}
                aria-label={`Uploading ${u.name}`}
              />
            )}
          </li>
        ))}
      </ul>
      {removeError && <p className="text-sm text-danger">{removeError}</p>}
      {editable && (
        <div className="group">
          <label
            htmlFor={inputId}
            className="cursor-pointer rounded-sm text-sm font-medium text-ink underline underline-offset-4 outline-offset-2 outline-ring group-has-[input:focus-visible]:outline-2 hover:text-muted"
          >
            Upload files
          </label>
          <input
            id={inputId}
            type="file"
            multiple
            className="sr-only"
            onChange={(event) => {
              const chosen = [...(event.target.files ?? [])];
              event.target.value = "";
              for (const file of chosen) void upload(file);
            }}
          />
          <p className="text-xs text-muted">
            {ownStorage ? (
              <>
                Files go to{" "}
                <Link to="/storage" className="underline">
                  your own Cloudflare storage
                </Link>
                , up to 2 GB each.
              </>
            ) : (
              "Trial storage holds up to 50 MB of files."
            )}
          </p>
        </div>
      )}
    </div>
  );
}
