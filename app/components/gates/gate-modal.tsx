import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Form, useNavigation } from "react-router";

import { Button } from "~/components/ui/button";

import { EmailStep } from "./email-step";
import { type GateStep, isStepAvailable } from "./steps";

// How long after a step's link is opened its Done unlocks (SPEC §7: about 3 s).
export const DONE_DELAY_MS = 3000;

const noSubscribe = () => () => {};

// A step's Open link and Done box. The accent marks the one to press next.
const control =
  "flex h-11 flex-1 items-center justify-center gap-2 rounded-md px-3 text-sm font-medium transition-colors";
const next = "bg-accent text-accent-foreground hover:bg-accent/85";
const plain = "border border-border-strong text-ink hover:bg-subtle";

// The gate modal on a locked `/r/:slug` (SPEC §7, §8): the gates as numbered steps and one form
// that posts to the page's action, which sets the zp_u cookie and redirects back. The <dialog> is
// rendered open, so without JS it still shows (non-modal) and its form, links and checkboxes work;
// once hydrated it reopens as a real modal and each Done waits until its link was opened. An
// email step needs JS (Turnstile), and says so without it.
export function GateModal({
  steps,
  siteKey,
  creatorName,
  result,
  onOpenStep,
}: {
  steps: GateStep[];
  // Turnstile's public key; null when no step needs it, or when the resource cannot be unlocked.
  siteKey: string | null;
  creatorName: string;
  result?: { error: string };
  // The step's link was opened; the platform opens whatever this does.
  onOpenStep: (step: number) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const timers = useRef<number[]>([]);
  const titleId = useId();
  // False in the server's HTML and while hydrating, true after: no-JS visitors keep every control.
  const hydrated = useSyncExternalStore(
    noSubscribe,
    () => true,
    () => false,
  );
  const [ready, setReady] = useState<boolean[]>(() => steps.map(() => false));
  const [done, setDone] = useState<boolean[]>(() => steps.map(() => false));
  // Turnstile has issued a token that is still good.
  const [hasToken, setHasToken] = useState(false);
  const submitting = useNavigation().state === "submitting";
  const unavailable = steps.some((step) => !isStepAvailable(step, siteKey !== null));
  const hasLinks = steps.some((step) => step.type === "link");
  const hasEmail = steps.some((step) => step.type === "email");

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    // Rendered open (non-modal) for no-JS visitors; showModal() throws on an open dialog.
    dialog.close();
    dialog.showModal();
  }, []);
  // A navigation away (or to another resource) must not leave Done timers behind.
  useEffect(() => () => timers.current.forEach((timer) => window.clearTimeout(timer)), []);

  const opened = (i: number) => {
    onOpenStep(i);
    const timer = window.setTimeout(() => {
      setReady((prev) => prev.map((value, j) => value || j === i));
    }, DONE_DELAY_MS);
    timers.current.push(timer);
  };

  const allDone = steps.every((step, i) => step.type === "email" || done[i]);
  // The step to do next: the first link without its Done, then the email address.
  const nextLink = steps.findIndex((step, i) => step.type === "link" && !done[i]);
  const current = nextLink === -1 ? steps.findIndex((step) => step.type === "email") : nextLink;
  return (
    <>
      {/* Stays in view while the visitor scrolls what is public. */}
      <div
        data-unlock-bar
        className="sticky bottom-0 mt-8 border-t border-border bg-background py-3"
      >
        <a
          href=""
          onClick={(event) => {
            event.preventDefault();
            ref.current?.showModal();
          }}
          className="flex h-12 items-center justify-center rounded-md bg-accent px-5 font-medium text-accent-foreground hover:bg-accent/85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
        >
          Unlock this resource
        </a>
      </div>
      <dialog
        ref={ref}
        open
        aria-labelledby={titleId}
        className="fixed inset-0 z-10 m-auto h-fit max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl border border-border bg-surface p-5 text-ink sm:p-6 shadow-card backdrop:bg-[rgb(17_14_24/0.55)]"
      >
        <h2 id={titleId} className="text-2xl font-semibold tracking-tight">
          {`Unlock in ${steps.length} ${steps.length === 1 ? "step" : "steps"}`}
        </h2>
        {hasLinks && (
          <p className="mt-2 text-sm text-ink">
            Each button opens the page in a new tab. Nobody checks that you followed or liked: come
            back and press Done.
          </p>
        )}
        <Form method="post" className="mt-4 grid grid-cols-1 gap-4">
          <ol className="divide-y divide-border border-y border-border">
            {steps.map((step, i) => (
              <li
                key={i}
                aria-current={i === current ? "step" : undefined}
                className="flex flex-wrap items-center gap-3 py-4"
              >
                <span
                  aria-hidden
                  className={`flex size-7 shrink-0 items-center justify-center rounded-full text-sm font-medium ${done[i] ? "bg-success-soft text-success" : i === current ? "bg-tint text-tint-ink" : "bg-subtle text-muted"}`}
                >
                  {done[i] ? "✓" : i + 1}
                </span>
                <span className="min-w-0 flex-1 font-medium break-words">{step.label}</span>
                {step.type === "email" && siteKey ? (
                  <EmailStep
                    siteKey={siteKey}
                    creatorName={creatorName}
                    result={result}
                    onToken={setHasToken}
                  />
                ) : step.type === "link" && step.href ? (
                  <div className="flex basis-full gap-2">
                    <a
                      href={step.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => opened(i)}
                      className={`${control} ${i === current && !ready[i] ? next : plain} focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring`}
                    >
                      Open
                    </a>
                    <label
                      className={`${control} has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring ${done[i] ? "bg-success-soft text-success" : i === current && ready[i] ? next : plain} ${hydrated && !ready[i] ? "pointer-events-none opacity-50" : "cursor-pointer"}`}
                    >
                      <input
                        type="checkbox"
                        name="done"
                        value={i}
                        required
                        checked={done[i]}
                        disabled={hydrated && !ready[i]}
                        onChange={(event) => {
                          const { checked } = event.target;
                          setDone((prev) => prev.map((value, j) => (j === i ? checked : value)));
                        }}
                        className={`size-4 focus-visible:outline-none ${done[i] ? "accent-success" : "accent-accent"}`}
                      />
                      Done
                    </label>
                  </div>
                ) : (
                  <span className="text-sm text-muted">Not available yet</span>
                )}
              </li>
            ))}
          </ol>
          {result && (
            <p role="alert" className="text-sm text-danger">
              {result.error}
            </p>
          )}
          {unavailable && (
            <p className="text-sm text-muted">This resource can&apos;t be unlocked yet.</p>
          )}
          <Button
            type="submit"
            disabled={
              unavailable || submitting || (hydrated && !allDone) || (hasEmail && !hasToken)
            }
            size="lg"
          >
            {submitting ? "Unlocking…" : "Unlock"}
          </Button>
        </Form>
        <form method="dialog" className="mt-2 grid">
          <Button type="submit" variant="ghost">
            Close
          </Button>
        </form>
      </dialog>
    </>
  );
}
