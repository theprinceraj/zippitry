// Per-client limits on endpoints anyone can post to (SPEC §7), on Workers Rate Limiting bindings.
// Counts are per Cloudflare location and approximate: this slows abuse, it is not a quota.

// The visitor's network: an IPv4 address, or an IPv6 address's /64, because one home or phone
// gets a whole /64 and could otherwise use a new address for every request.
export function clientNetwork(request: Request): string {
  const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head, tail] = ip.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const last = tail ? tail.split(":") : [];
    while (groups.length + last.length < 8) groups.push("0");
    groups.push(...last);
  }
  return groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":");
}

// True when `key` is over the limit. `key` starts with the endpoint's name, so endpoints sharing
// a binding are counted apart. A limiter that fails lets the request through: the endpoints have
// their own checks, and an outage must not close them.
export async function isRateLimited(limiter: RateLimit, key: string): Promise<boolean> {
  try {
    return !(await limiter.limit({ key })).success;
  } catch (error) {
    console.error("rate limiter failed", error instanceof Error ? error.name : "");
    return false;
  }
}
