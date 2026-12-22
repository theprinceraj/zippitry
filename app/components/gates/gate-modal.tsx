import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Form, useNavigation } from "react-router";

import { Button } from "~/components/ui/button";

import { EmailStep } from "./email-step";
import { type GateStep, isStepAvailable } from "./steps";

// How long after a step's link is opened its Done unlocks (SPEC §7: about 3 s).
export const DONE_DELAY_MS = 3000;

const noSubscribe = () => () => {};

const linkButton =
  "inline-flex h-8 items-center justify-center rounded-full border border-border-strong bg-surface px-3 text-sm font-medium text-ink hover:bg-subtle focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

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
  return (
    <>
      <a
        href=""
        onClick={(event) => {
          event.preventDefault();
          ref.current?.showModal();
        }}
        className="mt-6 inline-flex h-10 items-center rounded-full bg-accent px-4 text-sm font-medium text-accent-foreground hover:bg-accent/85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        Unlock this resource
      </a>
      <dialog
        ref={ref}
        open
        aria-labelledby={titleId}
        className="fixed inset-0 z-10 m-auto h-fit max-h-[calc(100%-2rem)] w-[calc(100%-2rem)] max-w-md overflow-y-auto rounded-xl border border-border bg-surface p-6 text-ink shadow-card backdrop:bg-[rgb(17_14_24/0.55)]"
      >
        <h2 id={titleId} className="font-semibold tracking-tight text-3xl">
          {`Unlock in ${steps.length} ${steps.length === 1 ? "step" : "steps"}`}
        </h2>
        {hasLinks && (
          <p className="mt-1 text-sm text-muted">
            Each button opens the page in a new tab. Nobody checks that you followed or liked: come
            back and press Done.
          </p>
        )}
        <Form method="post" className="mt-4 grid gap-4">
          <ol className="grid gap-3">
            {steps.map((step, i) => (
              <li
                key={i}
                className="flex flex-wrap items-center gap-3 rounded-md border border-border p-3"
              >
                <span
                  aria-hidden
                  className="flex size-7 shrink-0 items-center justify-center rounded-full bg-subtle text-sm font-medium"
                >
                  {i + 1}
                </span>
                <span className="min-w-0 flex-1 text-sm font-medium">{step.label}</span>
                {step.type === "email" && siteKey ? (
                  <EmailStep
                    siteKey={siteKey}
                    creatorName={creatorName}
                    result={result}
                    onToken={setHasToken}
                  />
                ) : step.type === "link" && step.href ? (
                  <>
                    <a
                      href={step.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={() => opened(i)}
                      className={linkButton}
                    >
                      Open
                    </a>
                    <label className="flex items-center gap-1.5 text-sm">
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
                        className="size-4 accent-accent"
                      />
                      Done
                    </label>
                  </>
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
            className="justify-self-start"
          >
            {submitting ? "Unlocking…" : "Unlock"}
          </Button>
        </Form>
        <form method="dialog" className="mt-4 flex justify-end">
          <Button type="submit" variant="ghost" size="sm">
            Close
          </Button>
        </form>
      </dialog>
    </>
  );
}
