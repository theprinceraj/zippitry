// What the editor's autosave tells the creator, shared by the route's clientAction and the
// editor. A message with a `fix` link tells the creator to do that in another tab, then Retry.
export const SAVE_UNREACHABLE = "Couldn't reach the server.";
export const SAVE_GONE = "This resource no longer exists.";
export const SAVE_STALE =
  "This was saved more recently from another tab or device, so these changes were not saved. Reload the page to see that version.";
export const SAVE_OUTDATED = "The editor was updated. Reload the page.";
export const SAVE_CLOCK =
  "This device's clock looks wrong, so changes can't be saved. Fix the clock, then reload the page.";
// A save sequence number may run at most this far ahead of the server's clock.
export const SEQ_MAX_AHEAD_MS = 24 * 60 * 60 * 1000;

// Failures that sending the same save again cannot fix.
export const SAVE_NO_RETRY = new Set([SAVE_STALE, SAVE_OUTDATED, SAVE_CLOCK]);
export const SAVE_SIGNED_OUT = "You're signed out. Sign in again in another tab, then press Retry.";
export const SAVE_ONBOARDING =
  "Your workspace isn't set up yet. Finish setting it up in another tab, then press Retry.";

export const SAVE_FIX_LINKS: Record<string, { href: string; label: string }> = {
  [SAVE_SIGNED_OUT]: { href: "/login", label: "Sign in" },
  [SAVE_ONBOARDING]: { href: "/onboarding", label: "Set up workspace" },
};
