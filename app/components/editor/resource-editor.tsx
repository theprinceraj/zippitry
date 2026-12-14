// The resource page's content editor with autosave (SPEC §8). BlockNote needs the DOM and is
// large, so it is imported lazily and only after hydration: its chunk loads on this route alone
// and the server renders a placeholder.
import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useFetcher } from "react-router";

import { Button } from "~/components/ui/button";
import { BLOCKS_MAX_BYTES, type Blocks } from "~/server/db/schema";

const BlockEditor = lazy(() => import("./block-editor.client"));

export const AUTOSAVE_DELAY_MS = 800;
const TOO_LARGE = "The content is larger than 256 KB.";

type SaveResult = { saved: boolean; errors: Partial<Record<string, string>> };

const noop = () => () => {};
// False during SSR and hydration, true once the client has taken over.
const useHydrated = () =>
  useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );

export function ResourceEditor({
  initialBlocks,
  readOnly,
}: {
  initialBlocks: Blocks;
  readOnly: boolean;
}) {
  const hydrated = useHydrated();
  const fetcher = useFetcher<SaveResult>();
  // A change is waiting for the debounce; the last document sent is kept for retry.
  const [pending, setPending] = useState(false);
  const [tooLarge, setTooLarge] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const [lastSent, setLastSent] = useState<string | null>(null);

  const send = (json: string) => {
    setLastSent(json);
    void fetcher.submit({ intent: "save-blocks", blocks: json }, { method: "post" });
  };

  useEffect(() => () => clearTimeout(timer.current), []);

  // Warn before leaving with changes that have not reached the server.
  const unsaved = pending || fetcher.state !== "idle";
  useEffect(() => {
    if (!unsaved) return undefined;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);

  const onChange = (blocks: Blocks) => {
    const json = JSON.stringify(blocks);
    const large = new TextEncoder().encode(json).length > BLOCKS_MAX_BYTES;
    setTooLarge(large);
    setPending(!large);
    clearTimeout(timer.current);
    if (large) return;
    timer.current = setTimeout(() => {
      setPending(false);
      send(json);
    }, AUTOSAVE_DELAY_MS);
  };

  const error = tooLarge
    ? TOO_LARGE
    : fetcher.state === "idle" && fetcher.data && !fetcher.data.saved
      ? (Object.values(fetcher.data.errors)[0] ?? "Something went wrong.")
      : null;
  let status = "";
  if (unsaved) status = "Saving…";
  else if (error === null && fetcher.data?.saved) status = "Saved";

  return (
    <section className="grid gap-2">
      <div className="flex items-center justify-between gap-2">
        <h2 className="text-sm font-medium text-ink">Content</h2>
        <p role="status" className="flex items-center gap-2 text-sm text-muted">
          {error === null ? (
            status
          ) : (
            <>
              <span className="text-danger">Couldn't save: {error}</span>
              {!tooLarge && lastSent !== null && (
                <Button type="button" variant="ghost" size="sm" onClick={() => send(lastSent)}>
                  Retry
                </Button>
              )}
            </>
          )}
        </p>
      </div>
      <div className="min-h-48 rounded-md border border-border-strong bg-surface py-3">
        {hydrated ? (
          <Suspense fallback={<p className="px-4 text-sm text-muted">Loading editor…</p>}>
            <BlockEditor initialBlocks={initialBlocks} editable={!readOnly} onChange={onChange} />
          </Suspense>
        ) : (
          <p className="px-4 text-sm text-muted">Loading editor…</p>
        )}
      </div>
    </section>
  );
}
