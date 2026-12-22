import type { ReactNode } from "react";
import { Link } from "react-router";

import { Art, type ArtName, Heart } from "~/components/art";
import { Icon, XIcon } from "~/components/icons";
import { LockIcon } from "~/components/lock-icon";
import { LockScene } from "~/components/lock-scene";
import { Logo } from "~/components/logo";
import { ThemeToggle } from "~/components/ui/theme-toggle";

export const HOME_HEADLINE = "Give it away. Get the follow.";
export const HOME_DESCRIPTION =
  "Put your prompts, guides and files on one page. People follow, like or leave an email, then it opens.";

const focusRing =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

// A plain GET form: the sign-in page is on another host, app.<root>, and passes `handle` on to
// onboarding, which checks it. Works without JavaScript.
function ClaimForm({ signInUrl, host }: { signInUrl: string; host: string }) {
  return (
    <form
      method="get"
      action={signInUrl}
      className="flex max-w-lg flex-col gap-1.5 rounded-2xl border border-border bg-surface p-1.5 focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring min-[480px]:flex-row min-[480px]:rounded-full"
    >
      <label className="flex h-12 min-w-0 items-center pl-4 font-medium min-[480px]:flex-1">
        <span className="sr-only">Your page's name</span>
        <input
          name="handle"
          placeholder="yourname"
          maxLength={30}
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          className="field-sizing-content w-[9ch] max-w-[16ch] min-w-[1ch] supports-[field-sizing:content]:w-auto bg-transparent outline-none placeholder:text-muted"
        />
        <span className="truncate text-ink">.{host}</span>
      </label>
      <button
        type="submit"
        className="h-12 rounded-full bg-accent px-6 font-semibold text-accent-foreground transition-colors hover:bg-accent/85"
      >
        Claim it
      </button>
    </form>
  );
}

const tile = "relative flex flex-col justify-between gap-8 overflow-hidden rounded-2xl p-6";

function Tile({
  title,
  className,
  children,
}: {
  title: string;
  className: string;
  children: ReactNode;
}) {
  return (
    <li className={`${tile} ${className}`}>
      {children}
      <h3 className="text-2xl font-semibold tracking-tight">{title}</h3>
    </li>
  );
}

function ArtTile({ art, title, className }: { art: ArtName; title: string; className: string }) {
  return (
    <li className={`relative overflow-hidden rounded-2xl ${className}`}>
      <Art name={art} className="absolute inset-0 size-full" />
      <h3 className="absolute bottom-4 left-4 flex items-center gap-2 rounded-full bg-surface px-4 py-2 font-semibold">
        <LockIcon className="size-4" />
        {title}
      </h3>
    </li>
  );
}

const chip = "flex size-14 items-center justify-center rounded-xl bg-surface text-ink";

function Tiles({ signInUrl }: { signInUrl: string }) {
  return (
    <ul className="mt-10 grid auto-rows-[minmax(16rem,auto)] gap-4 md:grid-cols-12">
      <Tile title="Ask for a follow" className="bg-tint text-tint-ink md:col-span-5">
        <div aria-hidden className="flex flex-wrap gap-2.5">
          <span className={chip}>
            <Icon name="instagram" className="size-7" />
          </span>
          <span className={chip}>
            <Icon name="youtube" className="size-7" />
          </span>
          <span className={chip}>
            <XIcon className="size-6" />
          </span>
        </div>
      </Tile>
      <Tile title="Or a like" className="bg-blush md:col-span-3">
        <Heart className="w-28 rotate-6" />
      </Tile>
      <Tile
        title="Or an email"
        className="bg-ink text-background md:col-span-4 dark:bg-surface dark:text-ink"
      >
        <div aria-hidden className="grid gap-2 text-sm">
          {["ravi", "noor", "jo"].map((name) => (
            <span key={name} className="rounded-full bg-background/15 dark:bg-subtle px-4 py-2.5">
              {name}@example.com
            </span>
          ))}
        </div>
      </Tile>
      <Tile title="Prompts with a copy button" className="bg-mint md:col-span-5">
        <div aria-hidden className="grid gap-4">
          <p className="text-xl leading-snug font-medium">
            “Rewrite this caption so the first line makes me stop scrolling.”
          </p>
          <span className="flex items-center gap-2 justify-self-start rounded-full bg-surface px-4 py-2 font-semibold">
            <Icon name="copy" className="size-5" />
            Copy
          </span>
        </div>
      </Tile>
      <ArtTile art="film" title="Presets and files" className="md:col-span-4" />
      <ArtTile art="planner" title="Guides" className="md:col-span-3" />
      <Tile title="Keep your files in your own storage" className="bg-sun md:col-span-7">
        <div aria-hidden className="flex items-center gap-3">
          <span className={chip}>
            <Icon name="file" className="size-7" />
          </span>
          <Icon name="arrow" className="size-7" />
          <span className={chip}>
            <LockIcon className="size-7" />
          </span>
        </div>
      </Tile>
      <li className={`${tile} bg-violet text-[#fff] md:col-span-5`}>
        <h3 className="text-3xl font-semibold tracking-tight text-balance">
          Put your first resource up
        </h3>
        <a
          href={signInUrl}
          className="inline-flex h-12 items-center self-start rounded-full bg-[#7df0c8] px-6 font-semibold text-[#0a2a20] transition-colors hover:bg-[#a5f6da] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#fff]"
        >
          Create your page
        </a>
      </li>
    </ul>
  );
}

function PostStep({ title, children }: { title: string; children: ReactNode }) {
  return (
    <li className="flex flex-col gap-5">
      <div
        aria-hidden
        className="flex h-44 flex-col justify-center gap-4 rounded-xl bg-surface p-5 text-ink"
      >
        {children}
      </div>
      <h3 className="text-xl font-semibold tracking-tight text-balance">{title}</h3>
    </li>
  );
}

const pill = "flex items-center gap-2 self-start rounded-full px-4 py-2 font-semibold";

// "Paste the post link" (SPEC §7) in three pictures. Names only X and Instagram (owner, #170).
function PostLinkSteps() {
  return (
    <ol className="mt-10 grid grid-cols-1 gap-8 rounded-2xl bg-violet p-6 text-[#fff] sm:p-8 lg:grid-cols-3 lg:gap-6">
      <PostStep title="Someone copies the link of your post">
        <span className="flex items-center gap-2.5">
          <XIcon className="size-6" />
          <Icon name="instagram" className="size-7" />
        </span>
        <span className="text-lg leading-snug font-medium">“12 reel hooks that work”</span>
        <span className={`${pill} bg-subtle`}>
          <Icon name="copy" className="size-5" />
          Copy link
        </span>
      </PostStep>
      <PostStep title="They paste it on your page">
        <span className="truncate rounded-lg border border-border bg-background px-4 py-3">
          https://instagram.com/reel/C8hooks
        </span>
        <span className={`${pill} bg-accent text-accent-foreground`}>Find resource</span>
      </PostStep>
      <PostStep title="It takes them to the right resource">
        <span className="flex items-center gap-4">
          <span className="relative size-20 shrink-0 overflow-hidden rounded-lg">
            <Art name="hills" className="absolute inset-0 size-full" />
          </span>
          <span className="grid gap-1">
            <span className="text-lg leading-snug font-semibold">Reel hooks that work</span>
            <span className="flex items-center gap-1.5 text-muted">
              <LockIcon className="size-4" />2 steps to open
            </span>
          </span>
        </span>
      </PostStep>
    </ol>
  );
}

const QUESTIONS = [
  {
    question: "How does my post lead to a resource?",
    answer:
      "In your dashboard, add your X or Instagram post's link to the resource it goes with. When someone copies that post's link and pastes it on your page, they land on that resource. You can also share the resource's own link.",
  },
  {
    question: "What can I ask people to do?",
    answer:
      "Follow you on X or Instagram, subscribe on YouTube, like a post on any of them, or leave an email. Use one step or several. Emails go into a list you can export.",
  },
  {
    question: "What do my visitors need?",
    answer: "Only the link. They don't need a Zippitry account.",
  },
  {
    question: "What can I put in a resource?",
    answer:
      "Prompts with a copy button, guides with headings, steps, images, video links, tables and code, and files such as templates, presets, PDFs or zips.",
  },
  {
    question: "Where are my files kept?",
    answer:
      "Every page starts with 50 MB of trial storage with us. Connect your Cloudflare account and your files move to your own R2 bucket, and new ones go there too. We keep your page's text, avatar and cover images. Cloudflare asks for a card to turn R2 on.",
  },
];

const heading = "text-4xl font-semibold tracking-tight text-balance sm:text-5xl";

// The marketing site's `/`. `signInUrl` is app.<root>/login and `host` is <root> (SPEC §9).
export function MarketingHome({ signInUrl, host }: { signInUrl: string; host: string }) {
  return (
    <>
      <div className="bg-tint text-tint-ink">
        <header className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-5 sm:px-8">
          <Logo className="h-10" />
          <a
            href={signInUrl}
            className={`inline-flex h-11 items-center rounded-full bg-ink px-5 font-semibold text-background transition-colors hover:bg-ink/85 ${focusRing}`}
          >
            Sign in
          </a>
        </header>
      </div>
      <main>
        <div className="overflow-hidden bg-tint text-tint-ink">
          <section className="mx-auto grid max-w-6xl items-center gap-10 px-4 pt-8 sm:px-8 lg:grid-cols-[1.15fr_1fr] lg:pt-0">
            <div>
              <h1 className="text-5xl leading-none font-bold tracking-tighter min-[400px]:text-6xl sm:text-7xl">
                <span className="block">Give it away.</span>{" "}
                <span className="block">Get the follow.</span>
              </h1>
              <p className="mt-6 mb-8 max-w-md text-lg text-pretty sm:text-xl">
                {HOME_DESCRIPTION}
              </p>
              <ClaimForm signInUrl={signInUrl} host={host} />
            </div>
            <LockScene className="mx-auto w-full max-w-md lg:max-w-none" />
          </section>
        </div>
        <div className="mx-auto max-w-6xl px-4 sm:px-8">
          <section className="pt-20 sm:pt-24">
            <h2 className={heading}>From your post to your page</h2>
            <PostLinkSteps />
          </section>
          <section className="pt-20 sm:pt-24">
            <h2 className={heading}>Pick what opens it</h2>
            <Tiles signInUrl={signInUrl} />
          </section>
          <section className="grid gap-8 py-20 sm:py-24 lg:grid-cols-[1fr_1.6fr]">
            <h2 className={heading}>Questions</h2>
            <div className="divide-y divide-border border-y border-border">
              {QUESTIONS.map(({ question, answer }) => (
                <details key={question} className="group">
                  <summary
                    className={`flex cursor-pointer list-none items-center justify-between gap-4 rounded-sm py-5 text-lg font-semibold [&::-webkit-details-marker]:hidden ${focusRing}`}
                  >
                    {question}
                    <Icon
                      name="arrow"
                      className="size-5 rotate-90 text-muted transition-transform group-open:-rotate-90"
                    />
                  </summary>
                  <p className="max-w-prose pb-6 text-muted">{answer}</p>
                </details>
              ))}
            </div>
          </section>
        </div>
      </main>
      <footer className="mx-auto max-w-6xl px-4 text-sm text-muted sm:px-8">
        <div className="flex flex-wrap items-center justify-between gap-4 border-t border-border py-6">
          <nav aria-label="Legal" className="flex gap-5">
            <Link className={`rounded-sm underline hover:text-ink ${focusRing}`} to="/privacy">
              Privacy
            </Link>
            <Link className={`rounded-sm underline hover:text-ink ${focusRing}`} to="/terms">
              Terms
            </Link>
          </nav>
          <ThemeToggle />
        </div>
      </footer>
    </>
  );
}
