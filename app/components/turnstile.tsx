import { useEffect, useRef, useState } from "react";

// Cloudflare's own URL: it must not be proxied, bundled or cached (ADR-0004).
const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
const POLL_MS = 200;
const LOAD_TIMEOUT_MS = 15_000;
// The normal and flexible widgets need this much width; compact fits narrow phones.
const FLEXIBLE_MIN_WIDTH = 300;

declare global {
  interface Window {
    turnstile?: {
      render: (container: HTMLElement, options: Record<string, unknown>) => string;
      reset: (id: string) => void;
      remove: (id: string) => void;
    };
  }
}

export type TurnstileProps = {
  siteKey: string;
  // Ties the token to one form: the server checks it (app/server/turnstile.ts).
  action: string;
  // The form's last answer. A token works once, so a new answer needs a new token.
  result: unknown;
  // Must be stable (a state setter): a new function renders a new widget.
  onToken: (hasToken: boolean) => void;
  // Told when the widget shows a problem of its own, and when that clears. Stable, like onToken.
  onProblem?: (hasProblem: boolean) => void;
};

// The Turnstile widget, the one place a third-party script loads on a creator host. Render it
// only where ADR-0004 allows. It adds its token to the form as `cf-turnstile-response`.
export function Turnstile({ siteKey, action, result, onToken, onProblem }: TurnstileProps) {
  const box = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const started = Date.now();
    // Polled because the script may finish, or be blocked, before this page hydrates.
    const timer = window.setInterval(() => {
      if (!window.turnstile || !box.current) {
        if (Date.now() - started > LOAD_TIMEOUT_MS) {
          setProblem("The bot check did not load. Check your connection, then reload the page.");
        }
        return;
      }
      window.clearInterval(timer);
      setProblem(null);
      widget.current = window.turnstile.render(box.current, {
        sitekey: siteKey,
        action,
        theme: document.documentElement.dataset.theme ?? "auto",
        size: box.current.clientWidth < FLEXIBLE_MIN_WIDTH ? "compact" : "flexible",
        callback: () => {
          setProblem(null);
          onToken(true);
        },
        "expired-callback": () => onToken(false),
        "timeout-callback": () => onToken(false),
        "error-callback": () => {
          onToken(false);
          setProblem("The bot check failed. It will try again; if it doesn't, reload the page.");
        },
      });
    }, POLL_MS);
    return () => {
      window.clearInterval(timer);
      if (widget.current) window.turnstile?.remove(widget.current);
      widget.current = null;
    };
  }, [siteKey, action, onToken]);

  useEffect(() => {
    if (!result || !widget.current) return;
    onToken(false);
    window.turnstile?.reset(widget.current);
  }, [result, onToken]);

  useEffect(() => onProblem?.(problem !== null), [problem, onProblem]);

  return (
    <>
      <script async src={TURNSTILE_SCRIPT} />
      <div ref={box} />
      {problem && (
        <p role="alert" className="text-sm text-danger">
          {problem}
        </p>
      )}
    </>
  );
}
