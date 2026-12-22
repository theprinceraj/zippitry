// Creator handles (SPEC §9). Keep this module import-free: drizzle-kit loads it through the DB schema.

// `app` is listed so no creator can claim it, even though it routes to the dashboard.
export const RESERVED_HANDLES: ReadonlySet<string> = new Set([
  "www",
  "app",
  "api",
  "admin",
  "mail",
  "cdn",
  "static",
  "assets",
  "help",
  "support",
  "blog",
  "docs",
  "status",
  "dev",
  "staging",
]);

// 3-30 chars: lowercase letters, digits and inner hyphens. Always a valid DNS label.
const HANDLE_PATTERN = /^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$/;
// `--` as the 3rd and 4th characters marks an encoded label (`xn--` is punycode), which a browser
// shows as other characters, e.g. a look-alike of another creator's handle.
const isEncodedLabel = (handle: string) => handle.slice(2, 4) === "--";

// Why a handle is invalid, for forms; null when it is valid. Same rules as isValidHandle.
export function handleProblem(handle: string): string | null {
  if (handle.length < 3 || handle.length > 30) return "Use 3 to 30 characters.";
  if (!HANDLE_PATTERN.test(handle))
    return "Use lowercase letters, digits and hyphens, and start and end with a letter or digit.";
  if (isEncodedLabel(handle)) return "The 3rd and 4th characters cannot both be hyphens.";
  if (RESERVED_HANDLES.has(handle)) return "That handle is reserved.";
  return null;
}

export function isValidHandle(handle: string): boolean {
  return HANDLE_PATTERN.test(handle) && !isEncodedLabel(handle) && !RESERVED_HANDLES.has(handle);
}

// Onboarding's suggestion from an X username (SPEC §9): lowercase, underscores become hyphens.
// Not validated: an X username can still be invalid (e.g. too short), and the form says so.
export function handleFromXUsername(username: string): string {
  return username.toLowerCase().replaceAll("_", "-");
}

// The name typed in the homepage's box, carried in the URL through sign-in to onboarding; "" if none.
// Not validated, like the suggestion above. Cut, so a crafted link cannot carry a long text; by whole
// characters, because encodeURIComponent throws on half an emoji.
export function claimedHandle(params: URLSearchParams): string {
  const name = (params.get("handle") ?? "").trim().toLowerCase();
  return Array.from(name).slice(0, 30).join("");
}
