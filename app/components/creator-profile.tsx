import type { ReactNode } from "react";

import { LockIcon } from "~/components/lock-icon";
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

// `<handle>.<root>/` (SPEC §8): the creator, the list of published resources and the paste box
// (`postMatch`, when available). The box comes after the list on phones, where a link jumps to it,
// and sits beside the list, under the creator, on wide screens.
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
    <main className="mx-auto max-w-2xl px-4 pt-8 pb-10 sm:px-8 sm:pt-12 lg:max-w-5xl">
      <div className="grid grid-cols-1 gap-y-10 lg:grid-cols-[20rem_minmax(0,1fr)] lg:grid-rows-[auto_1fr] lg:gap-x-16">
        <header>
          {avatarKey ? (
            <img
              src={`/_img/${avatarKey}`}
              alt=""
              width={96}
              height={96}
              className="size-20 rounded-full object-cover sm:size-24"
            />
          ) : (
            <div
              aria-hidden
              className="flex size-20 items-center justify-center rounded-full bg-tint text-3xl font-semibold text-tint-ink sm:size-24"
            >
              {displayName.slice(0, 1).toUpperCase()}
            </div>
          )}
          <h1 className="mt-4 text-3xl font-semibold tracking-tight break-words text-ink">
            {displayName}
          </h1>
          <p className="mt-0.5 text-muted">@{handle}</p>
          {bio && (
            <p className="mt-3 max-w-prose break-words whitespace-pre-line text-ink">{bio}</p>
          )}
          {links.length > 0 && (
            <ul className="mt-4 flex flex-wrap gap-2">
              {links.map(({ key, label, href }) => (
                <li key={key}>
                  <a
                    href={href}
                    rel="me noopener"
                    className="inline-flex h-10 items-center rounded-md bg-subtle px-3.5 text-sm font-medium text-ink transition-colors hover:bg-tint hover:text-tint-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    {label}
                  </a>
                </li>
              ))}
            </ul>
          )}
        </header>
        <section
          className="lg:col-start-2 lg:row-span-2 lg:row-start-1"
          aria-labelledby="resources-heading"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <h2 id="resources-heading" className="text-xl font-semibold tracking-tight text-ink">
              Resources
            </h2>
            {postMatch && (
              <a
                href="#find"
                className="rounded-sm py-1 text-sm text-muted underline underline-offset-2 hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring lg:hidden"
              >
                Have a post link?
              </a>
            )}
          </div>
          {resources.length === 0 ? (
            <p className="mt-2 text-muted">Nothing published yet.</p>
          ) : (
            <ul className="mt-3 divide-y divide-border border-y border-border">
              {resources.map((r) => (
                <li key={r.id}>
                  <a
                    href={`/r/${r.slug}${query}`}
                    className="flex items-start gap-4 py-4 transition-colors hover:bg-subtle focus-visible:outline-2 focus-visible:outline-ring sm:gap-5"
                  >
                    {r.coverKey ? (
                      <img
                        src={`/_img/${r.coverKey}`}
                        alt=""
                        loading="lazy"
                        className="aspect-4/3 w-28 shrink-0 rounded-md object-cover sm:aspect-video sm:w-48"
                      />
                    ) : (
                      <div
                        aria-hidden
                        className="flex aspect-4/3 w-28 shrink-0 items-center justify-center rounded-md bg-tint text-tint-ink sm:aspect-video sm:w-48"
                      >
                        <LockIcon open={!r.locked} className="size-8" />
                      </div>
                    )}
                    <div className="min-w-0 flex-1">
                      <h3 className="font-semibold break-words text-ink sm:text-lg">{r.title}</h3>
                      {r.summary && (
                        <p className="mt-1 line-clamp-2 text-sm break-words text-muted">
                          {r.summary}
                        </p>
                      )}
                      {r.locked && (
                        <Pill className="mt-2" data-lock-badge>
                          <LockIcon />
                          Locked
                        </Pill>
                      )}
                    </div>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </section>
        {postMatch && (
          <div id="find" className="scroll-mt-6 lg:col-start-1 lg:row-start-2">
            {postMatch}
          </div>
        )}
      </div>
      <footer className="mt-12">
        <ThemeToggle />
      </footer>
    </main>
  );
}
