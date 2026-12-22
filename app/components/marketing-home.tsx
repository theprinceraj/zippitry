import type { ReactNode } from "react";
import { Link } from "react-router";

import { Logo } from "~/components/logo";
import { ThemeToggle } from "~/components/ui/theme-toggle";

export const HOME_HEADLINE = "Give it away. Get the follow.";
export const HOME_DESCRIPTION =
  "Put your prompts, guides and files on one page. People follow, like or leave an email, then it opens.";

const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

// A plain link: the sign-in page is on another host, app.<root>.
function CreateButton({ signInUrl }: { signInUrl: string }) {
  return (
    <a
      href={signInUrl}
      className={`inline-flex h-12 items-center rounded-md bg-accent px-5 font-medium text-accent-foreground transition-colors hover:bg-accent/85 ${focusRing}`}
    >
      Create your page
    </a>
  );
}

function DemoStep({ step, label, done }: { step: number; label: string; done?: boolean }) {
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-md border border-border p-3">
      <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-subtle text-sm font-medium">
        {step}
      </span>
      <span className="min-w-0 flex-1 text-sm font-medium">{label}</span>
      {done ? (
        <span className="rounded-full bg-success-soft px-2.5 py-0.5 text-xs font-medium text-success">
          Done
        </span>
      ) : (
        <span className="rounded-md border border-border-strong px-3 py-1 text-sm font-medium">
          Open
        </span>
      )}
    </div>
  );
}

// A picture of a locked resource and its steps (resource-view.tsx, gates/gate-modal.tsx). Nothing in
// it works, so it has no real controls and screen readers skip it.
function Demo() {
  return (
    <div
      aria-hidden
      className="grid items-center gap-6 rounded-xl bg-tint p-4 text-left select-none sm:p-10 md:grid-cols-2 md:gap-10"
    >
      <div className="text-tint-ink max-md:px-2 max-md:pt-2">
        <p className="flex items-center gap-2 text-sm font-medium">
          <span className="flex size-8 items-center justify-center rounded-full bg-surface text-ink">
            Y
          </span>
          Your name
          <span className="font-normal">@yourname</span>
        </p>
        <p className="mt-5 text-3xl font-semibold tracking-tight">Reel hooks that work</p>
        <p className="mt-2">The openers I use every week, sorted by mood.</p>
        <p className="mt-5 rounded-md border border-tint-ink/40 px-3 py-2 text-sm">Locked</p>
      </div>
      <div className="rounded-xl border border-border bg-surface p-5 text-ink shadow-card">
        <p className="text-2xl font-semibold tracking-tight">Unlock in 2 steps</p>
        <div className="mt-4 grid gap-3">
          <DemoStep step={1} label="Follow @yourname on Instagram" done />
          <DemoStep step={2} label="Like the post on Instagram" />
        </div>
        <p className="mt-4 inline-flex h-10 items-center rounded-md bg-accent px-4 text-sm font-medium text-accent-foreground opacity-50">
          Unlock
        </p>
      </div>
    </div>
  );
}

function Step({ number, title, children }: { number: number; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-5 py-6 first:pt-0 last:pb-0">
      <span aria-hidden className="w-5 shrink-0 text-lg font-semibold text-muted">
        {number}
      </span>
      <div className="min-w-0">
        <h3 className="text-lg font-semibold tracking-tight">{title}</h3>
        <p className="mt-1 max-w-prose text-muted">{children}</p>
      </div>
    </li>
  );
}

const SHARE = [
  {
    title: "Prompts",
    text: "Each prompt gets its own block with a copy button.",
  },
  {
    title: "Guides",
    text: "Write with headings, numbered steps, images, video links, tables and code.",
  },
  {
    title: "Files",
    text: "Upload templates, presets, PDFs or zips, and list them for download.",
  },
];

const ASK = [
  { step: "Follow", where: "X, Instagram, TikTok" },
  { step: "Subscribe", where: "YouTube" },
  { step: "Like", where: "X, Instagram, TikTok, YouTube" },
  { step: "Email", where: "Saved to your leads list, which you can export" },
];

const heading = "text-3xl font-semibold tracking-tight text-balance";

// The marketing site's `/`. `signInUrl` is app.<root>/login and `host` is <root> (SPEC §9).
export function MarketingHome({ signInUrl, host }: { signInUrl: string; host: string }) {
  return (
    <div className="mx-auto max-w-5xl px-4 sm:px-8">
      <header className="flex items-center justify-between gap-3 py-5">
        <Logo className="h-10" />
        <a
          href={signInUrl}
          className={`inline-flex h-10 items-center rounded-md border border-border-strong px-4 text-sm font-medium transition-colors hover:bg-subtle ${focusRing}`}
        >
          Sign in
        </a>
      </header>
      <main>
        <section className="pt-12 text-center sm:pt-20">
          <h1 className="text-4xl font-semibold tracking-tight min-[400px]:text-5xl sm:text-6xl">
            <span className="block">Give it away.</span>{" "}
            <span className="block">Get the follow.</span>
          </h1>
          <p className="mx-auto mt-5 mb-8 max-w-xl text-lg text-pretty text-muted">
            {HOME_DESCRIPTION}
          </p>
          <CreateButton signInUrl={signInUrl} />
          <div className="mt-12 sm:mt-16">
            <Demo />
          </div>
        </section>

        <section className="grid gap-8 pt-20 sm:pt-28 md:grid-cols-[1fr_2fr]">
          <h2 className={heading}>How it works</h2>
          <ol className="divide-y divide-border">
            <Step number={1} title="Claim your handle">
              Sign in with Google or X and pick a name. Your page lives at{" "}
              <span className="font-medium break-words text-ink">yourname.{host}</span>.
            </Step>
            <Step number={2} title="Make a resource">
              Write it in the editor, add your files, and choose the steps people do before it
              opens.
            </Step>
            <Step number={3} title="Share the link">
              Put it in your post or bio. Visitors do the steps and get the resource. They don't
              need a Zippitry account.
            </Step>
          </ol>
        </section>

        <section className="pt-20 sm:pt-28">
          <h2 className={heading}>What you can share</h2>
          <dl className="mt-8 grid gap-6 border-t border-border pt-6 sm:grid-cols-3 sm:gap-10">
            {SHARE.map(({ title, text }) => (
              <div key={title}>
                <dt className="text-lg font-semibold tracking-tight">{title}</dt>
                <dd className="mt-1 text-muted">{text}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="mt-20 grid gap-8 rounded-xl bg-subtle p-6 sm:mt-28 sm:p-10 md:grid-cols-2 md:gap-12">
          <div>
            <h2 className={heading}>What you can ask for</h2>
            <p className="mt-4 text-muted">
              Follows, subscribes and likes are on trust. We open the post or profile, and the
              visitor comes back and presses Done. Nobody checks that they followed or liked.
            </p>
            <p className="mt-3 text-muted">Email addresses are not checked either.</p>
          </div>
          <dl className="divide-y divide-border">
            {ASK.map(({ step, where }) => (
              <div key={step} className="grid grid-cols-[6rem_1fr] gap-3 py-4 first:pt-0 last:pb-0">
                <dt className="font-semibold">{step}</dt>
                <dd className="text-muted">{where}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="max-w-2xl pt-20 sm:pt-28">
          <h2 className={heading}>Keep your files in your own storage</h2>
          <p className="mt-4 text-lg">
            Connect your Cloudflare account and the files you upload go into your own R2 bucket. We
            keep your page's text, avatar and cover images.
          </p>
          <p className="mt-3 text-muted">
            You can start without it: every page gets 50&nbsp;MB of trial storage with us, and those
            files move to your bucket when you connect. Cloudflare asks for a card to turn R2 on.
          </p>
        </section>

        <section className="mt-20 flex flex-wrap items-center justify-between gap-6 border-t border-border py-14 sm:mt-28">
          <h2 className={heading}>Put your first resource up</h2>
          <CreateButton signInUrl={signInUrl} />
        </section>
      </main>
      <footer className="flex flex-wrap items-center justify-between gap-4 border-t border-border py-6 text-sm text-muted">
        <nav aria-label="Legal" className="flex gap-5">
          <Link className={`rounded-sm underline hover:text-ink ${focusRing}`} to="/privacy">
            Privacy
          </Link>
          <Link className={`rounded-sm underline hover:text-ink ${focusRing}`} to="/terms">
            Terms
          </Link>
        </nav>
        <ThemeToggle />
      </footer>
    </div>
  );
}
