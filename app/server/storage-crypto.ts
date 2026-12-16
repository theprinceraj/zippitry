// Encrypts creators' R2 secret keys (SPEC §6.1, §10): AES-256-GCM with the Worker secret
// STORAGE_KEK and a random IV per write. The tenant id is bound as additional data, so a
// ciphertext copied to another workspace's row does not decrypt. Decrypt only inside the request
// that signs with the key; never log or return the result.
import { logError } from "./log";
import { fromBase64url, toBase64url } from "./unlock";

declare global {
  namespace Cloudflare {
    interface Env {
      // Workers secret (.dev.vars locally): 32 random bytes in base64. Not in wrangler.jsonc, so
      // not generated.
      STORAGE_KEK?: string;
    }
  }
}

type KekEnv = { STORAGE_KEK?: string };
export type EncryptedSecret = { secretCt: string; secretIv: string; keyVersion: number };

// The version STORAGE_KEK holds. Rotating means a new version, with the old key kept to decrypt.
const KEY_VERSION = 1;
const KEK_BYTES = 32;
const IV_BYTES = 12;

const encoder = new TextEncoder();
const additionalData = (tenantId: string) => encoder.encode(`storage_conns.v1.${tenantId}`);
let warned = false;

function kekBytes(env: KekEnv): Uint8Array<ArrayBuffer> | null {
  let bytes: Uint8Array<ArrayBuffer> | null = null;
  try {
    bytes = Uint8Array.from(atob(env.STORAGE_KEK ?? ""), (c) => c.charCodeAt(0));
  } catch {
    // Not base64: the same as missing.
  }
  if (bytes?.length === KEK_BYTES) return bytes;
  if (!warned) logError("STORAGE_KEK missing or not 32 bytes in base64: connecting storage is off");
  warned = true;
  return null;
}

// False when STORAGE_KEK is missing or malformed: nothing can be connected then.
export const canEncrypt = (env: KekEnv) => kekBytes(env) !== null;

function importKek(env: KekEnv, usage: "encrypt" | "decrypt") {
  const bytes = kekBytes(env);
  if (!bytes) throw new Error("STORAGE_KEK is not usable");
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [usage]);
}

export async function encryptSecret(
  env: KekEnv,
  tenantId: string,
  secret: string,
): Promise<EncryptedSecret> {
  const key = await importKek(env, "encrypt");
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: additionalData(tenantId) },
    key,
    encoder.encode(secret),
  );
  return {
    secretCt: toBase64url(new Uint8Array(ct)),
    secretIv: toBase64url(iv),
    keyVersion: KEY_VERSION,
  };
}

// Throws when the key is missing or of another version, or the row was tampered with.
export async function decryptSecret(
  env: KekEnv,
  tenantId: string,
  { secretCt, secretIv, keyVersion }: EncryptedSecret,
): Promise<string> {
  if (keyVersion !== KEY_VERSION) throw new Error(`Unknown storage key version ${keyVersion}`);
  const key = await importKek(env, "decrypt");
  const secret = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64url(secretIv), additionalData: additionalData(tenantId) },
    key,
    fromBase64url(secretCt),
  );
  return new TextDecoder().decode(secret);
}
