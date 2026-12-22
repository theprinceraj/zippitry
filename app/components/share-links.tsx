import { useId } from "react";

import { CopyButton } from "~/components/blocks/copy-button";
import { shareLinks } from "~/lib/share";

// The share links of a public page (SPEC §8a). The addresses are shown too, so they can be copied
// by hand without JavaScript.
export function ShareLinks({ pageUrl, hint }: { pageUrl: string; hint: string }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid grid-cols-1 gap-3">
      <h2 id={id} className="text-lg font-semibold tracking-tight">
        Share links
      </h2>
      <p className="max-w-prose text-sm text-muted">{hint}</p>
      <ul className="divide-y divide-border">
        {shareLinks(pageUrl).map(({ source, label, url }) => (
          <li key={source} className="flex items-center justify-between gap-3 py-2.5 text-sm">
            <span className="min-w-0">
              <span className="font-medium">{label}</span>{" "}
              <span className="break-all text-muted">{url}</span>
            </span>
            <span className="shrink-0">
              <CopyButton text={url} label={`${label} link`} />
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}
