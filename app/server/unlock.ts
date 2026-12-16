// The unlock cookie on `<handle>.<root>` (SPEC §7): `zp_u` = base64url(JSON { t, r, exp }) "."
// base64url(HMAC-SHA-256 over "zp_u.v1." + the first part). `t` binds it to one tenant, so a
// cookie from another creator's subdomain fails even though every subdomain shares the key;
// host-only (no Domain) keeps browsers from sending it elsewhere in the first place. The prefix
// keeps a MAC made for any other token under COOKIE_HMAC_KEY from passing as an unlock.
import { z } from "zod";

import { logError } from "./log";
import { readCookie } from "./session";

declare global {
  namespace Cloudflare {
    interface Env {
      // Workers secret (.dev.vars locally); not in wrangler.jsonc, so not generated.
      COOKIE_HMAC_KEY?: string;
    }
  }
}

export const UNLOCK_COOKIE = "zp_u";
export const UNLOCK_MAX_AGE = 30 * 24 * 60 * 60;
// The newest ids are kept; 50 uuids stay near 2.7 KB, under the 4 KB browsers allow per cookie.
export const MAX_UNLOCKS = 50;
const MAX_VALUE_LENGTH = 4000;
const MIN_KEY_BYTES = 32;
const SIGNED_PREFIX = "zp_u.v1.";

type UnlockEnv = { COOKIE_HMAC_KEY?: string };

const encoder = new TextEncoder();
const keys = new Map<string, Promise<CryptoKey>>();
let warned = false;

// Fails closed: without a key of at least 32 bytes nothing is honoured or issued (logged once).
export function hmacKey(env: UnlockEnv): Promise<CryptoKey> | null {
  const secret = env.COOKIE_HMAC_KEY ?? "";
  if (encoder.encode(secret).length < MIN_KEY_BYTES) {
    if (!warned)
      logError("COOKIE_HMAC_KEY missing or under 32 bytes: unlocks off, reports name no resource");
    warned = true;
    return null;
  }
  let key = keys.get(secret);
  if (!key) {
    key = crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"],
    );
    keys.set(secret, key);
  }
  return key;
}

export const toBase64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

const encode = (payload: Payload) => toBase64url(encoder.encode(JSON.stringify(payload)));
const signedBytes = (body: string) => encoder.encode(SIGNED_PREFIX + body);

export function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) throw new Error("not base64url");
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

// Tenant and resource ids are uuids (app/server/db/ids.ts), which also fixes the cookie's size.
const payloadSchema = z.object({
  t: z.uuid(),
  r: z.array(z.uuid()).max(MAX_UNLOCKS),
  exp: z.number(),
});
type Payload = z.infer<typeof payloadSchema>;

// The resource ids this visitor unlocked on this tenant, oldest first. Empty for a missing,
// malformed, oversize, tampered, expired or other-tenant cookie, or a missing key; never throws.
export async function readUnlocks(
  request: Request,
  env: UnlockEnv,
  tenantId: string,
  now = Date.now(),
): Promise<Set<string>> {
  try {
    const value = readCookie(request.headers.get("Cookie"), UNLOCK_COOKIE);
    if (!value || value.length > MAX_VALUE_LENGTH) return new Set();
    const key = hmacKey(env);
    if (!key) return new Set();
    const [body, sig, extra] = value.split(".");
    if (!body || !sig || extra !== undefined) return new Set();
    const valid = await crypto.subtle.verify(
      "HMAC",
      await key,
      fromBase64url(sig),
      signedBytes(body),
    );
    if (!valid) return new Set();
    const parsed = payloadSchema.safeParse(
      JSON.parse(new TextDecoder().decode(fromBase64url(body))),
    );
    if (!parsed.success) return new Set();
    const { t, r, exp } = parsed.data;
    return t === tenantId && exp * 1000 > now ? new Set(r) : new Set();
  } catch {
    return new Set();
  }
}

// The Set-Cookie value that adds `addId` to `existing` (from readUnlocks) as the newest unlock and
// restarts the 30 days. Null when the key is missing: the visitor then stays locked.
export async function unlockCookie(
  env: UnlockEnv,
  tenantId: string,
  existing: Iterable<string>,
  addId: string,
  now = Date.now(),
): Promise<string | null> {
  const key = hmacKey(env);
  if (!key) return null;
  const ids = [...existing].filter((id) => id !== addId);
  ids.push(addId);
  // Throws for a non-uuid id: readUnlocks would refuse the whole cookie.
  const payload = payloadSchema.parse({
    t: tenantId,
    r: ids.slice(-MAX_UNLOCKS),
    exp: Math.floor(now / 1000) + UNLOCK_MAX_AGE,
  });
  const body = encode(payload);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await key, signedBytes(body)));
  const value = `${body}.${toBase64url(sig)}`;
  return `${UNLOCK_COOKIE}=${value}; Max-Age=${UNLOCK_MAX_AGE}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}
