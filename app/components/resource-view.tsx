import { type ReactNode, useState } from "react";

import { BlockRenderer, type PageBundle, type PageFile } from "~/components/blocks/block-renderer";
import { ThemeToggle } from "~/components/ui/theme-toggle";

// Only public fields: `blocks` must already be cut to what the visitor may see (visibleBlocks),
// because loader data is serialized into the page.
export type ResourceViewData = {
  creator: { handle: string; displayName: string; avatarKey: string | null };
  // The creator profile: "/" on the creator host, its absolute URL from the dashboard.
  profileHref: string;
  title: string;
  summary: string | null;
  coverKey: string | null;
  blocks: unknown;
  // Signed URLs of the uploaded images `blocks` shows, by file id (signMedia).
  media: Record<string, string>;
  // Empty unless `blocks` shows a file list to this visitor (shownFiles).
  files: PageFile[];
  // The zip of all files; null unless one is ready and the files are shown.
  bundle: PageBundle | null;
  // True only when the server let gated blocks into `blocks` (the zp_u cookie covers it).
  unlocked: boolean;
};

// `<handle>.<root>/r/:slug` (SPEC §8), and the owner's preview of it on the dashboard.
// `gate` is the gate modal, shown below the blocks while the resource is locked. `reportHref` is
// the report form for this resource, and `onPromptCopy` counts a copied prompt; the preview has
// neither.
export function ResourceView({
  view,
  preview,
  gate,
  reportHref,
  onPromptCopy,
}: {
  view: ResourceViewData;
  preview?: boolean;
  gate?: ReactNode;
  reportHref?: string;
  onPromptCopy?: () => void;
}) {
  const { creator, profileHref, title, summary, coverKey, blocks, files, media, bundle, unlocked } =
    view;
  // Shown locked first and unlocked now (the gate modal's post, then revalidation): reveal the
  // blocks. A page that loads unlocked does not animate.
  const [loadedLocked] = useState(!unlocked);
  return (
    <main className="mx-auto max-w-2xl px-4 py-8 sm:px-8">
      {preview && (
        <p role="note" className="mb-4 rounded-md border border-border bg-subtle px-3 py-2 text-sm">
          Preview — not public. Gated blocks show as Locked, as visitors see them before unlocking.
        </p>
      )}
      <header className="flex items-center justify-between gap-3">
        <a
          href={profileHref}
          className="flex min-w-0 items-center gap-2 rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {creator.avatarKey ? (
            <img
              src={`/_img/${creator.avatarKey}`}
              alt=""
              width={32}
              height={32}
              className="size-8 rounded-full border border-border object-cover"
            />
          ) : (
            <span
              aria-hidden
              className="flex size-8 items-center justify-center rounded-full bg-subtle text-sm text-muted"
            >
              {creator.displayName.slice(0, 1).toUpperCase()}
            </span>
          )}
          <span className="truncate text-sm font-medium text-ink">{creator.displayName}</span>
          <span className="text-sm text-muted">@{creator.handle}</span>
        </a>
        <ThemeToggle />
      </header>
      <article className="mt-6">
        <h1 className="font-semibold tracking-tight text-4xl text-ink">{title}</h1>
        {summary && <p className="mt-2 text-lg text-muted">{summary}</p>}
        {coverKey && (
          <img
            src={`/_img/${coverKey}`}
            alt=""
            className="mt-6 aspect-video w-full rounded-xl border border-border object-cover"
          />
        )}
        <div className={`mt-6 ${unlocked && loadedLocked ? "motion-safe:animate-unlock" : ""}`}>
          <BlockRenderer
            blocks={blocks}
            showGated={unlocked}
            files={files}
            media={media}
            bundle={bundle}
            onPromptCopy={onPromptCopy}
          />
        </div>
        {gate}
      </article>
      {reportHref && (
        <footer className="mt-12 text-center">
          {/* A plain link: the form's Turnstile script stays out of this page (ADR-0004). */}
          <a href={reportHref} rel="nofollow" className="text-xs text-muted underline">
            Report this resource
          </a>
        </footer>
      )}
    </main>
  );
}
