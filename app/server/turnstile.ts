// Cloudflare Turnstile (SPEC §7, ADR-0004): proves a form was sent from our page by a person
// before we act on it. TURNSTILE_SITE_KEY is public; TURNSTILE_SECRET_KEY never leaves the server.
import { z } from "zod";

import { logError } from "./log";

declare global {
  namespace Cloudflare {
    interface Env {
      // Workers secret (.dev.vars locally); not in wrangler.jsonc, so not generated.
      TURNSTILE_SECRET_KEY?: string;
    }
  }
}

const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
// Cloudflare's documented limit.
const MAX_TOKEN_LENGTH = 2048;
const TIMEOUT_MS = 10_000;
// Cloudflare's published test keys (1x…AA passes, 2x… fails, 3x… challenges), which anyone can
// satisfy: they count only on local dev's root domain.
const TEST_KEY = /^[123]x0+[A-F]{2}$/;

type TurnstileEnv = {
  ROOT_DOMAIN: string;
  TURNSTILE_SITE_KEY?: string;
  TURNSTILE_SECRET_KEY?: string;
};

// The keys, or null when Turnstile cannot be used here: the form that needs it is then off.
export function turnstileKeys(env: TurnstileEnv) {
  const { TURNSTILE_SITE_KEY: siteKey, TURNSTILE_SECRET_KEY: secret } = env;
  if (!siteKey || !secret) return null;
  const test = TEST_KEY.test(siteKey) || TEST_KEY.test(secret);
  return test && env.ROOT_DOMAIN !== "localhost" ? null : { siteKey, secret };
}

const resultSchema = z.object({
  success: z.boolean(),
  hostname: z.string().optional(),
  action: z.string().optional(),
  "error-codes": z.array(z.string()).optional(),
});
// Codes that blame the token; any other one is ours or Cloudflare's to fix.
const TOKEN_ERRORS = ["missing-input-response", "invalid-input-response", "timeout-or-duplicate"];

// "ok" only when Cloudflare accepts the token and it was made on `hostname` for `action`;
// "failed" for a bad token, "unavailable" when the check itself could not run. Never throws.
export async function verifyTurnstile(
  env: TurnstileEnv,
  { token, hostname, action }: { token: unknown; hostname: string; action: string },
): Promise<"ok" | "failed" | "unavailable"> {
  const keys = turnstileKeys(env);
  if (!keys) return "unavailable";
  if (typeof token !== "string" || !token || token.length > MAX_TOKEN_LENGTH) return "failed";
  try {
    const res = await fetch(SITEVERIFY_URL, {
      method: "POST",
      body: new URLSearchParams({ secret: keys.secret, response: token }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const result = resultSchema.parse(await res.json());
    if (!result.success) {
      const codes = result["error-codes"] ?? [];
      if (codes.length > 0 && codes.every((code) => TOKEN_ERRORS.includes(code))) return "failed";
      logError("turnstile siteverify refused", undefined, {
        status: res.status,
        codes: codes.join(" "),
      });
      return "unavailable";
    }
    // Test keys always answer hostname example.com and no action.
    if (TEST_KEY.test(keys.secret)) return "ok";
    return result.hostname === hostname && result.action === action ? "ok" : "failed";
  } catch (error) {
    logError("turnstile siteverify failed", undefined, {
      name: error instanceof Error ? error.name : "unknown",
    });
    return "unavailable";
  }
}
