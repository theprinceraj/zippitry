import { useEffect } from "react";
import { useLocation, useNavigate } from "react-router";

import { searchWithReferrerSource } from "./source";

// Once per document: the referrer is the document's, not a client navigation's.
let checked = false;

// A visitor from a platform on a plain link (SPEC §8a, #130): the server counts their first view
// under the platform from the referrer, but the HTML is cached for everyone and cannot carry it.
// The page adds `?s=` to its own URL instead, so the unlock, downloads, gate clicks and later pages
// count under the platform too. The data load this starts comes from the same page, so it is not
// another view. Without JavaScript the later events stay under "Other or unknown".
export function useReferrerSource(enabled = true) {
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  useEffect(() => {
    if (!enabled || checked) return;
    checked = true;
    const next = searchWithReferrerSource(search, document.referrer);
    if (next)
      void navigate({ pathname, search: next, hash }, { replace: true, preventScrollReset: true });
  }, [enabled, navigate, pathname, search, hash]);
}
