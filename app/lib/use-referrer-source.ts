import { useEffect } from "react";
import { type ShouldRevalidateFunction, useLocation, useNavigate } from "react-router";

import { onlyAddsSource, searchWithReferrerSource, withSearchSource } from "./source";

// Once per document: the referrer is the document's, not a client navigation's.
let checked = false;

// A visitor from a platform on a plain link (SPEC §8a, #130): the server counts their first view
// under the platform from the referrer, but the HTML is cached for everyone and cannot carry it.
// The page adds `?s=` to its own URL instead, so the unlock post, which goes to this URL, carries
// it; useCarriedQuery adds it to links, downloads and gate clicks. No data is loaded again
// (skipSourceRevalidation): not another view, no second D1 read, and nothing to fail on a weak
// connection. Without JavaScript the later events stay under "Other or unknown".
export function useReferrerSource(enabled = true) {
  const navigate = useNavigate();
  const { pathname, search, hash } = useLocation();
  useEffect(() => {
    if (!enabled || checked) return;
    checked = true;
    const next = searchWithReferrerSource(search, document.referrer);
    if (next) {
      void navigate({ pathname, search: next, hash }, { replace: true, preventScrollReset: true });
    }
  }, [enabled, navigate, pathname, search, hash]);
}

// The loader's carried query, with the `s` useReferrerSource added to the URL.
export function useCarriedQuery(query: string): string {
  return withSearchSource(query, useLocation().search);
}

// For the routes on a creator page: adding `s` changes no loader data.
export const skipSourceRevalidation: ShouldRevalidateFunction = ({
  currentUrl,
  nextUrl,
  formMethod,
  defaultShouldRevalidate,
}) => (!formMethod && onlyAddsSource(currentUrl, nextUrl) ? false : defaultShouldRevalidate);
