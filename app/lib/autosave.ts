// What the editor's autosave tells the creator, shared by the route's clientAction and the
// editor. A message with a `fix` link tells the creator to do that in another tab, then Retry.
export const SAVE_UNREACHABLE = "Couldn't reach the server.";
export const SAVE_GONE = "This resource no longer exists.";
export const SAVE_STALE = "A newer version was saved from another tab or window. Reload the page.";
export const SAVE_SIGNED_OUT = "You're signed out. Sign in again in another tab, then press Retry.";
export const SAVE_ONBOARDING =
  "Your workspace isn't set up yet. Finish setting it up in another tab, then press Retry.";

export const SAVE_FIX_LINKS: Record<string, { href: string; label: string }> = {
  [SAVE_SIGNED_OUT]: { href: "/login", label: "Sign in" },
  [SAVE_ONBOARDING]: { href: "/onboarding", label: "Set up workspace" },
};
