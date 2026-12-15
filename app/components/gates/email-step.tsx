import { useEffect, useRef, useState } from "react";

import { Input } from "~/components/ui/input";

import { EMAIL_GATE_ACTION } from "./steps";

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

export type EmailStepProps = {
  siteKey: string;
  creatorName: string;
  // The action's last answer. A token works once, so a new answer needs a new token.
  result: unknown;
  onToken: (hasToken: boolean) => void;
};

// The email gate's field and Turnstile widget, the one place a third-party script loads on a
// creator host. The widget adds its token to the form as `cf-turnstile-response`.
export function EmailStep({ siteKey, creatorName, result, onToken }: EmailStepProps) {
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
        action: EMAIL_GATE_ACTION,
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
  }, [siteKey, onToken]);

  useEffect(() => {
    if (!result || !widget.current) return;
    onToken(false);
    window.turnstile?.reset(widget.current);
  }, [result, onToken]);

  return (
    <div className="grid w-full gap-3">
      <script async src={TURNSTILE_SCRIPT} />
      <Input
        label="Email address"
        hint={`Saved for ${creatorName}, who can see and export it. Nobody checks that it is yours.`}
        type="email"
        name="email"
        autoComplete="email"
        maxLength={254}
        required
      />
      <div ref={box} />
      {problem && (
        <p role="alert" className="text-sm text-danger">
          {problem}
        </p>
      )}
      <noscript>
        <p className="text-sm text-danger">
          This step needs JavaScript: it runs a Cloudflare check that you are not a bot. Turn
          JavaScript on and reload the page to unlock this resource.
        </p>
      </noscript>
    </div>
  );
}
