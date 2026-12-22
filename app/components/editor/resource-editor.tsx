// The resource page's content editor with autosave (SPEC §8). BlockNote needs the DOM and is
// large, so it is imported lazily and only after hydration: its chunk loads on this route alone
// and the server renders a placeholder.
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useFetcher } from "react-router";

import { Button } from "~/components/ui/button";
import { SAVE_FIX_LINKS, SAVE_NO_RETRY } from "~/lib/autosave";
import { BLOCKS_MAX_BYTES, type Blocks } from "~/server/db/schema";
import { BundleStatus } from "./bundle-status";
import { type BundleInfo, type ResourceFile, ResourceFilesContext } from "./files-context";

const BlockEditor = lazy(() => import("./block-editor.client"));

export const AUTOSAVE_DELAY_MS = 800;
const TOO_LARGE = "The content is larger than 256 KB.";
// Browsers cap keepalive bodies at 64 KiB; a larger flush is sent as a plain request, which
// still completes when the user moves to another page of the app.
const KEEPALIVE_MAX_BYTES = 60 * 1024;

type SaveResult = { saved: boolean; errors: Partial<Record<string, string>> };

const noop = () => () => {};
// False during SSR and hydration, true once the client has taken over.
const useHydrated = () =>
  useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );

// Wall-clock milliseconds, so saves from different tabs also order by time; bumped to stay
// strictly increasing within this tab and above the stored number.
const nextSeq = (last: { current: number }) => {
  last.current = Math.max(Date.now(), last.current + 1);
  return last.current;
};

const byteLength = (json: string) => new TextEncoder().encode(json).length;

export function ResourceEditor({
  resourceId,
  initialBlocks,
  initialSeq,
  files,
  bundle,
  hasGates,
  ownStorage,
  readOnly,
}: {
  resourceId: string;
  initialBlocks: Blocks;
  initialSeq: number;
  files: ResourceFile[];
  bundle: BundleInfo;
  hasGates: boolean;
  ownStorage: boolean;
  readOnly: boolean;
}) {
  const hydrated = useHydrated();
  const [uploads, setUploads] = useState(0);
  const onUpload = useCallback((change: number) => setUploads((n) => n + change), []);
  const fetcher = useFetcher<SaveResult>();
  const { submit } = fetcher;
  const busy = fetcher.state !== "idle";
  // The newest document, the one last sent, and the one the server last stored.
  const latest = useRef<string | null>(null);
  const sent = useRef<string | null>(null);
  // The sequence number of the last save sent; each is larger, so the server can tell an older
  // save that arrives late.
  // It starts at the stored one, so a stored number ahead of this clock cannot lock the editor.
  const seq = useRef(initialSeq);
  const stored = useRef<string | null>(null);
  const handled = useRef<SaveResult | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // `waiting`: a change is in its debounce. `dirty`: the newest document is not stored yet.
  const [waiting, setWaiting] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [tooLarge, setTooLarge] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const send = useCallback(
    (json: string) => {
      sent.current = json;
      void submit(
        { intent: "save-blocks", blocks: json, seq: String(nextSeq(seq)) },
        { method: "post" },
      );
    },
    [submit],
  );

  // One save in flight at a time. When the fetcher settles, record its result, then send the
  // newest document if it changed meanwhile and its debounce is over.
  useEffect(() => {
    if (busy) return;
    const result = fetcher.data;
    if (result && result !== handled.current) {
      handled.current = result;
      if (result.saved) stored.current = sent.current;
      setFailure(
        result.saved ? null : (Object.values(result.errors)[0] ?? "Something went wrong."),
      );
      setDirty(latest.current !== stored.current);
    }
    const json = latest.current;
    if (!waiting && !tooLarge && json !== null && json !== sent.current) send(json);
  }, [busy, fetcher.data, waiting, tooLarge, send]);

  // Leaving the page (in-app navigation unmounts the editor) flushes what is not stored yet.
  useEffect(
    () => () => {
      clearTimeout(timer.current);
      const json = latest.current;
      if (json === null || json === stored.current || byteLength(json) > BLOCKS_MAX_BYTES) return;
      const body = new FormData();
      body.append("intent", "save-blocks");
      body.append("blocks", json);
      body.append("seq", String(nextSeq(seq)));
      const keepalive = byteLength(json) <= KEEPALIVE_MAX_BYTES;
      // The `.data` URL answers with the action's data, not the whole rendered page.
      fetch(`/resources/${resourceId}.data`, { method: "POST", body, keepalive }).catch(() => {});
    },
    [resourceId],
  );

  // Warn before closing or reloading the tab with changes the server has not stored.
  useEffect(() => {
    if (!dirty) return undefined;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const onChange = (blocks: Blocks) => {
    const json = JSON.stringify(blocks);
    const large = byteLength(json) > BLOCKS_MAX_BYTES;
    latest.current = json;
    setDirty(true);
    setFailure(null);
    setTooLarge(large);
    clearTimeout(timer.current);
    setWaiting(!large);
    if (!large) timer.current = setTimeout(() => setWaiting(false), AUTOSAVE_DELAY_MS);
  };

  const retry = () => {
    setFailure(null);
    if (latest.current !== null) send(latest.current);
  };

  const error = tooLarge ? TOO_LARGE : busy ? null : failure;
  const fix = error === null ? undefined : SAVE_FIX_LINKS[error];
  let status = "";
  if (dirty) status = "Saving…";
  else if (fetcher.data?.saved) status = "Saved";

  return (
    <section className="grid grid-cols-1 gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-lg font-semibold tracking-tight">Content</h2>
        <p role="status" className="flex items-center gap-2 text-sm text-muted">
          {error === null ? (
            status
          ) : (
            <>
              <span className="text-danger">Couldn't save: {error}</span>
              {fix && (
                <a
                  href={fix.href}
                  target="_blank"
                  rel="noreferrer"
                  className="font-medium text-ink underline underline-offset-4"
                >
                  {fix.label}
                </a>
              )}
              {!tooLarge && !SAVE_NO_RETRY.has(error) && (
                <Button type="button" variant="ghost" size="sm" onClick={retry}>
                  Retry
                </Button>
              )}
            </>
          )}
        </p>
      </div>
      <div className="min-h-48 rounded-md border border-border-strong bg-surface py-3">
        {hydrated ? (
          <ResourceFilesContext value={{ resourceId, files, hasGates, ownStorage, onUpload }}>
            <Suspense fallback={<p className="px-4 text-sm text-muted">Loading editor…</p>}>
              <BlockEditor initialBlocks={initialBlocks} editable={!readOnly} onChange={onChange} />
            </Suspense>
          </ResourceFilesContext>
        ) : (
          <p className="px-4 text-sm text-muted">Loading editor…</p>
        )}
      </div>
      <BundleStatus resourceId={resourceId} files={files} bundle={bundle} uploading={uploads > 0} />
    </section>
  );
}
