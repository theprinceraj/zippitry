import { type ReactNode, useState } from "react";

import { BlockRenderer, type PageBundle, type PageFile } from "~/components/blocks/block-renderer";
import { LockIcon } from "~/components/lock-icon";
import { Pill } from "~/components/ui/pill";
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
    <main className="mx-auto max-w-2xl px-4 pt-5 pb-10 sm:px-8 sm:pt-8">
      {preview && (
        <p role="note" className="mb-5 rounded-md bg-subtle px-4 py-3 text-sm">
          Preview — not public. Gated blocks show as Locked, as visitors see them before unlocking.
        </p>
      )}
      <header className="flex items-center justify-between gap-3">
        <a
          href={profileHref}
          className="group flex min-w-0 items-center gap-2.5 rounded-md py-1 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          {creator.avatarKey ? (
            <img
              src={`/_img/${creator.avatarKey}`}
              alt=""
              width={32}
              height={32}
              className="size-8 shrink-0 rounded-full object-cover"
            />
          ) : (
            <span
              aria-hidden
              className="flex size-8 shrink-0 items-center justify-center rounded-full bg-tint text-sm font-medium text-tint-ink"
            >
              {creator.displayName.slice(0, 1).toUpperCase()}
            </span>
          )}
          <span className="truncate text-sm font-medium text-ink group-hover:underline">
            {creator.displayName}
          </span>
          <span className="truncate text-sm text-muted">@{creator.handle}</span>
        </a>
        {unlocked && (
          <Pill tone="success" className="shrink-0">
            <LockIcon open />
            Unlocked
          </Pill>
        )}
      </header>
      <article className="mt-6">
        <h1 className="text-3xl font-semibold tracking-tight text-balance break-words text-ink sm:text-4xl">
          {title}
        </h1>
        {summary && <p className="mt-3 text-lg break-words text-muted">{summary}</p>}
        {coverKey && (
          <img
            src={`/_img/${coverKey}`}
            alt=""
            className="mt-6 aspect-video w-full rounded-xl object-cover"
          />
        )}
        <div className={`mt-8 ${unlocked && loadedLocked ? "motion-safe:animate-unlock" : ""}`}>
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
      <footer className="mt-12 flex flex-wrap items-center justify-between gap-3">
        <ThemeToggle />
        {/* A plain link: the form's Turnstile script stays out of this page (ADR-0004). */}
        {reportHref && (
          <a
            href={reportHref}
            rel="nofollow"
            className="rounded-sm py-1 text-sm text-muted underline underline-offset-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
          >
            Report this resource
          </a>
        )}
      </footer>
    </main>
  );
}
