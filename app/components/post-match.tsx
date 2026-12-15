import { useEffect, useId, useRef, useState } from "react";
import { Form, useNavigation } from "react-router";

import { Turnstile } from "~/components/turnstile";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import { POST_MATCH_ACTION, POST_URL_MAX } from "~/lib/post-url";

export type PostMatchProps = {
  siteKey: string;
  result?: { error: string; suggestion?: { title: string; href: string } | null };
};

// The "Paste the post link" box on the profile (SPEC §7). Turnstile, and so its script, mounts
// only once the visitor uses the field: most visitors never do, and their page stays fast.
export function PostMatch({ siteKey, result }: PostMatchProps) {
  const input = useRef<HTMLInputElement>(null);
  const introId = useId();
  const [active, setActive] = useState(false);
  // Turnstile has issued a token that is still good.
  const [hasToken, setHasToken] = useState(false);
  // The widget is showing its own error, so nothing is being waited for.
  const [hasProblem, setHasProblem] = useState(false);
  const busy = useNavigation().state !== "idle";

  // The field may have been focused, filled or restored by the browser before hydration.
  useEffect(() => {
    if (input.current?.value || document.activeElement === input.current) setActive(true);
  }, []);

  return (
    <Card className="mt-4">
      <Form method="post" className="grid gap-3">
        <p id={introId} className="text-sm text-muted">
          Came here from a post on X, Instagram, TikTok or YouTube? Paste its link to find the
          resource.
        </p>
        <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
          <Input
            ref={input}
            label="Paste the post link"
            name="url"
            // Not type="url": the browser would refuse a link with its own, vaguer message.
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="https://"
            maxLength={POST_URL_MAX}
            aria-describedby={introId}
            onFocus={() => setActive(true)}
            onChange={() => setActive(true)}
            required
          />
          <Button type="submit" disabled={!hasToken || busy}>
            {busy ? "Finding…" : "Find resource"}
          </Button>
        </div>
        {active && (
          <Turnstile
            siteKey={siteKey}
            action={POST_MATCH_ACTION}
            result={result}
            onToken={setHasToken}
            onProblem={setHasProblem}
          />
        )}
        {/* Always rendered, even empty, so screen readers announce its changes. */}
        <p role="status" className="text-sm text-muted min-h-5">
          {active &&
            !busy &&
            !hasProblem &&
            (hasToken ? "Bot check done." : "Waiting for the bot check…")}
        </p>
        {/* Removed while a new answer loads, so the same message twice is announced twice. */}
        {result && !busy && (
          <p role="alert" className="text-sm break-words text-danger">
            {result.error}
            {result.suggestion && (
              <span className="text-ink">
                {" Try this one: "}
                <a href={result.suggestion.href} className="font-medium underline">
                  {result.suggestion.title}
                </a>
              </span>
            )}
          </p>
        )}
        <noscript>
          <p className="text-sm text-danger">
            This box needs JavaScript: it runs a Cloudflare check that you are not a bot. Turn
            JavaScript on and reload the page, or pick a resource below.
          </p>
        </noscript>
      </Form>
    </Card>
  );
}
