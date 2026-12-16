import { env } from "cloudflare:workers";
import { vi } from "vitest";

// The cached answer for a handle (SPEC §4). It is written after the lookup answers, so this waits
// for it; tests that then change the tenant would otherwise race that write.
export const handleCacheEntry = (handle: string) =>
  vi.waitFor(async () => {
    const entry = await env.KV.get(`tenant-by-handle:${handle}`, "json");
    if (!entry) throw new Error(`${handle} is not cached`);
    return entry;
  });
