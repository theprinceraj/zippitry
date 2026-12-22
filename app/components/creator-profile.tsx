import type { ReactNode } from "react";

import { Card } from "~/components/ui/card";
import { Pill } from "~/components/ui/pill";
import { ThemeToggle } from "~/components/ui/theme-toggle";
import type { Socials } from "~/server/db/schema";

export type CreatorProfileData = {
  handle: string;
  displayName: string;
  bio: string | null;
  avatarKey: string | null;
  socials: Socials;
  resources: {
    id: string;
    slug: string;
    title: string;
    summary: string | null;
    coverKey: string | null;
    locked: boolean;
  }[];
  // Takes where the visitor came from to the resource pages (carriedQuery).
  query: string;
};

// Profile links, in this order. Handles are validated on write (socialsSchema).
const SOCIAL_LINKS: { key: keyof Socials; label: string; url: (h: string) => string }[] = [
  { key: "x", label: "X", url: (h) => `https://x.com/${h}` },
  { key: "instagram", label: "Instagram", url: (h) => `https://instagram.com/${h}` },
  { key: "tiktok", label: "TikTok", url: (h) => `https://tiktok.com/@${h}` },
  { key: "youtube", label: "YouTube", url: (h) => `https://youtube.com/@${h}` },
];

function LockIcon() {
  return (
    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden fill="currentColor">
      <path d="M8 1a3.5 3.5 0 0 0-3.5 3.5V6H4a1.5 1.5 0 0 0-1.5 1.5v6A1.5 1.5 0 0 0 4 15h8a1.5 1.5 0 0 0 1.5-1.5v-6A1.5 1.5 0 0 0 12 6h-.5V4.5A3.5 3.5 0 0 0 8 1Zm2 5H6V4.5a2 2 0 1 1 4 0V6Z" />
    </svg>
  );
}

// `<handle>.<root>/` (SPEC §8): the profile card, the paste box (`postMatch`, when available) and
// the grid of published resources.
export function CreatorProfile({
  profile,
  postMatch,
}: {
  profile: CreatorProfileData;
  postMatch?: ReactNode;
}) {
  const { handle, displayName, bio, avatarKey, socials, resources, query } = profile;
  const links = SOCIAL_LINKS.flatMap(({ key, label, url }) => {
    const h = socials[key];
    return h ? [{ key, label, href: url(h) }] : [];
  });
  return (
    <main className="mx-auto max-w-3xl px-4 py-8 sm:px-8">
      <div className="flex justify-end">
        <ThemeToggle />
      </div>
      <Card className="mt-4 flex flex-col items-center text-center">
        {avatarKey ? (
          <img
            src={`/_img/${avatarKey}`}
            alt=""
            width={96}
            height={96}
            className="size-24 rounded-full border border-border object-cover"
          />
        ) : (
          <div
            aria-hidden
            className="flex size-24 items-center justify-center rounded-full bg-subtle font-semibold tracking-tight text-4xl text-muted"
          >
            {displayName.slice(0, 1).toUpperCase()}
          </div>
        )}
        <h1 className="mt-4 font-semibold tracking-tight text-4xl text-ink">{displayName}</h1>
        <p className="text-sm text-muted">@{handle}</p>
        {bio && <p className="mt-3 max-w-prose whitespace-pre-line text-ink">{bio}</p>}
        {links.length > 0 && (
          <ul className="mt-4 flex flex-wrap justify-center gap-2">
            {links.map(({ key, label, href }) => (
              <li key={key}>
                <a
                  href={href}
                  rel="me noopener"
                  className="inline-flex h-8 items-center rounded-full border border-border-strong px-3 text-sm font-medium text-ink hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  {label}
                </a>
              </li>
            ))}
          </ul>
        )}
      </Card>
      {postMatch}
      <section className="mt-8" aria-labelledby="resources-heading">
        <h2 id="resources-heading" className="font-semibold tracking-tight text-2xl text-ink">
          Resources
        </h2>
        {resources.length === 0 ? (
          <p className="mt-2 text-muted">Nothing published yet.</p>
        ) : (
          <ul className="mt-4 grid gap-4 sm:grid-cols-2">
            {resources.map((r) => (
              <li key={r.id}>
                <a
                  href={`/r/${r.slug}${query}`}
                  className="block h-full overflow-hidden rounded-xl border border-border bg-surface shadow-card transition-colors hover:border-border-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  {r.coverKey ? (
                    <img
                      src={`/_img/${r.coverKey}`}
                      alt=""
                      loading="lazy"
                      className="aspect-video w-full object-cover"
                    />
                  ) : (
                    <div aria-hidden className="aspect-video w-full bg-subtle" />
                  )}
                  <div className="p-4">
                    <div className="flex items-start justify-between gap-3">
                      <h3 className="font-medium text-ink">{r.title}</h3>
                      {r.locked && (
                        <Pill className="shrink-0" data-lock-badge>
                          <LockIcon />
                          Locked
                        </Pill>
                      )}
                    </div>
                    {r.summary && <p className="mt-1 text-sm text-muted">{r.summary}</p>}
                  </div>
                </a>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
