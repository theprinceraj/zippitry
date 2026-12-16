// The report form's hidden field (SPEC §7): `<resource id>.<signature>`, issued only for a resource
// the form showed, so published at that time. It keeps the report on that resource whatever
// happens to its slug or status since, and because only we can sign one, nobody can post ids to
// learn whether a draft exists.
import { fromBase64url, hmacKey, toBase64url } from "./unlock";

type Env = Parameters<typeof hmacKey>[0];

// The prefix keeps this from passing as another token signed with the same key, and the tenant id
// binds it to one workspace.
const signedBytes = (tenantId: string, resourceId: string) =>
  new TextEncoder().encode(`report.v1.${tenantId}.${resourceId}`);

// Null when the key is missing: the form then reports the whole page.
export async function reportTarget(env: Env, tenantId: string, resourceId: string) {
  const key = hmacKey(env);
  if (!key) return null;
  const sig = await crypto.subtle.sign("HMAC", await key, signedBytes(tenantId, resourceId));
  return `${resourceId}.${toBase64url(new Uint8Array(sig))}`;
}

// The resource id, or null for anything we did not issue for this workspace. Never throws.
export async function readReportTarget(env: Env, tenantId: string, value: string) {
  try {
    const key = hmacKey(env);
    const [id, sig, extra] = value.split(".");
    if (!key || !id || !sig || extra !== undefined) return null;
    const bytes = signedBytes(tenantId, id);
    return (await crypto.subtle.verify("HMAC", await key, fromBase64url(sig), bytes)) ? id : null;
  } catch {
    return null;
  }
}
