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

export function isValidHandle(handle: string): boolean {
  return HANDLE_PATTERN.test(handle) && !RESERVED_HANDLES.has(handle);
}
