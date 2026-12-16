// Connect Cloudflare (SPEC §6.1, ADR-0002): OAuth 2.0 authorization code flow with PKCE, used once
// to create a bucket in the creator's account, set its CORS and mint an S3 key for that bucket
// alone. The OAuth token lives only inside the callback request, which revokes the grant at the
// end whatever happened; it is never stored, logged or returned.
import * as oauth from "oauth4webapi";
import { z } from "zod";

import type { Db } from "./db/client";
import { accessKeyIdSchema, cfAccountIdSchema } from "./db/schema";
import { logError } from "./log";
import { bucketSigner } from "./multipart";
import { saveOAuthState, takeOAuthState } from "./oauth-state";
import type { TenantScope } from "./repo/scope";
import { getStorageConn, hasByoFiles } from "./repo/storage-conns";
import { corsApiRule, probeBucket, saveConnection, signalUntil } from "./storage";

declare global {
  namespace Cloudflare {
    interface Env {
      // Workers secret (.dev.vars locally), only for a client that has one; not in
      // wrangler.jsonc, so not generated.
      CLOUDFLARE_CLIENT_SECRET?: string;
    }
  }
}

// From https://dash.cloudflare.com/.well-known/openid-configuration.
const CF_ISSUER: oauth.AuthorizationServer = {
  issuer: "https://dash.cloudflare.com",
  authorization_endpoint: "https://dash.cloudflare.com/oauth2/auth",
  token_endpoint: "https://dash.cloudflare.com/oauth2/token",
  revocation_endpoint: "https://dash.cloudflare.com/oauth2/revoke",
};
const CF_API = "https://api.cloudflare.com/client/v4";
const SCOPES = ["account-settings.read", "workers-r2.write", "account-api-tokens.write"];
// "Workers R2 Storage Bucket Item Write" (ADR-0002).
const BUCKET_ITEM_WRITE = "2efd5506f9c8494dacb1fa10a3e7d5b6";
// R2's error code for an account without an R2 subscription.
const R2_NOT_ENTITLED = 10042;
// Counted from the start of the callback. Once the creator closes the tab the Worker has 30 s
// left at most, so connecting stops early enough to undo it and then revoke the grant.
const CONNECT_MS = 17_000;
const UNDO_MS = 24_000;
const REVOKE_MS = 28_000;
const PICK_TTL_SECONDS = 600;

export type CloudflareConfig = { clientId: string; clientSecret: string };

// Null without a client id: only pasting keys is offered then. The secret is optional, because a
// client may use PKCE alone.
export function cloudflareConfig(env: {
  CLOUDFLARE_CLIENT_ID?: string;
  CLOUDFLARE_CLIENT_SECRET?: string;
}): CloudflareConfig | null {
  const clientId = env.CLOUDFLARE_CLIENT_ID ?? "";
  return clientId ? { clientId, clientSecret: env.CLOUDFLARE_CLIENT_SECRET ?? "" } : null;
}

const clientAuth = ({ clientSecret }: CloudflareConfig) =>
  clientSecret ? oauth.ClientSecretBasic(clientSecret) : oauth.None();

// From the request's own origin, like sign-in's. Each must be a redirect URL of the OAuth client.
const redirectUri = (requestUrl: string) => new URL("/auth/cloudflare/callback", requestUrl).href;

export type ConnectFailure =
  | "cancelled"
  | "bad_state"
  | "provider_failed"
  | "missing_permission"
  | "no_account"
  | "wrong_account"
  | "r2_off"
  | "missing_r2_role"
  | "missing_token_role"
  | "in_use"
  | "changed"
  | "probe_failed";

export class ConnectError extends Error {
  // Set when the bucket or key this run made could not be deleted again.
  leftover = false;
  constructor(
    readonly code: ConnectFailure,
    cause?: unknown,
  ) {
    super(`Connect Cloudflare failed: ${code}`, { cause });
  }
}

// Starts a flow for the signed-in `userId`; `accountId` is the account they picked, if they had
// to. Returns the URL to send the browser to and the Set-Cookie that binds the flow to it.
export async function cloudflareAuthorizationUrl(
  kv: KVNamespace,
  config: CloudflareConfig,
  requestUrl: string,
  userId: string,
  accountId?: string,
): Promise<{ url: string; setCookie: string }> {
  const codeVerifier = oauth.generateRandomCodeVerifier();
  const { state, setCookie } = await saveOAuthState(kv, {
    provider: "cloudflare",
    codeVerifier,
    redirectTo: "/storage",
    linkUserId: userId,
    accountId,
  });
  const url = new URL(CF_ISSUER.authorization_endpoint ?? "");
  url.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: redirectUri(requestUrl),
    response_type: "code",
    scope: SCOPES.join(" "),
    state,
    code_challenge: await oauth.calculatePKCECodeChallenge(codeVerifier),
    code_challenge_method: "S256",
  }).toString();
  return { url: url.href, setCookie };
}

const accountSchema = z.object({ id: cfAccountIdSchema, name: z.string() });
const accountsSchema = z.array(accountSchema);
export type CloudflareAccount = z.infer<typeof accountSchema>;
const tokenIdSchema = z.object({ id: accessKeyIdSchema });
const tokenValueSchema = z.object({ value: z.string().min(1) });
const tokenListSchema = z.array(z.object({ id: accessKeyIdSchema, name: z.string() }));
const names = z.array(z.string()).optional();
// Loose, so a creator's rule is sent back with every field it has.
const corsRuleSchema = z.looseObject({
  allowed: z.looseObject({ origins: names, methods: names, headers: names }),
  exposeHeaders: names,
  maxAgeSeconds: z.number().optional(),
});
const corsSchema = z.object({ rules: z.array(corsRuleSchema).default([]) });
const envelopeSchema = z.object({
  errors: z.array(z.object({ code: z.number() })).catch([]),
  result: z.unknown(),
});

// The accounts to pick from, for ten minutes. The random id keeps an earlier list from showing.
const pickKey = (scope: TenantScope, id: string) => `cf-accounts:${scope.tenantId}:${id}`;

export async function readAccountPick(
  kv: KVNamespace,
  scope: TenantScope,
  id: string,
): Promise<CloudflareAccount[] | null> {
  if (!z.uuid().safeParse(id).success) return null;
  return accountsSchema.nullable().parse(await kv.get(pickKey(scope, id), "json"));
}

type ApiResponse = { ok: boolean; status: number; codes: number[]; result: unknown };
type Api = (method: string, path: string, body?: object) => Promise<ApiResponse>;

const apiWith =
  (token: string, until: number): Api =>
  async (method, path, body) => {
    const headers = new Headers({ Authorization: `Bearer ${token}` });
    if (body) headers.set("Content-Type", "application/json");
    const res = await fetch(CF_API + path, {
      method,
      headers,
      body: body && JSON.stringify(body),
      signal: signalUntil(until),
    });
    const envelope = envelopeSchema.safeParse(await res.json().catch(() => null));
    const { errors, result } = envelope.data ?? { errors: [], result: null };
    return { ok: res.ok, status: res.status, codes: errors.map((e) => e.code), result };
  };

// Why a step was refused. Cloudflare documents no code for a missing role, so any 401 or 403
// counts as one: that the grant has the scopes was checked before.
function stepError(step: string, res: ApiResponse, missingRole: ConnectFailure): ConnectError {
  const cause = new Error(`${step} answered ${res.status} (${res.codes.join(", ")})`);
  if (res.codes.includes(R2_NOT_ENTITLED)) return new ConnectError("r2_off", cause);
  const refused = res.status === 401 || res.status === 403;
  return new ConnectError(refused ? missingRole : "provider_failed", cause);
}

// The response's content is not quoted: a token's holds its value.
function parseResult<T>(schema: z.ZodType<T>, step: string, res: ApiResponse): T {
  const parsed = schema.safeParse(res.result);
  if (parsed.success) return parsed.data;
  throw new ConnectError("provider_failed", new Error(`${step} answered something unexpected`));
}

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

// Cloudflare may return a rule's lists in another order, and their values ignore case.
const sameList = (one: string[] = [], other: string[] = []) => {
  const values = new Set(one.map((value) => value.toLowerCase()));
  const others = new Set(other.map((value) => value.toLowerCase()));
  return values.size === others.size && [...values].every((value) => others.has(value));
};

// Whether two CORS rules are the same in every field.
type CorsRule = z.infer<typeof corsRuleSchema>;
function sameCorsRule(a: CorsRule, b: CorsRule) {
  return (
    sameList(a.allowed.origins, b.allowed.origins) &&
    sameList(a.allowed.methods, b.allowed.methods) &&
    sameList(a.allowed.headers, b.allowed.headers) &&
    sameList(a.exposeHeaders, b.exposeHeaders) &&
    a.maxAgeSeconds === b.maxAgeSeconds
  );
}

// Adds our rule to the bucket's CORS, next to all the creator has on a bucket from before.
async function setCors(api: Api, bucketPath: string, origin: string, isNew: boolean) {
  const rule = corsApiRule(origin);
  let rules: object[] = [];
  if (!isNew) {
    const current = await api("GET", `${bucketPath}/cors`);
    if (current.ok) {
      const existing = parseResult(corsSchema, "read CORS", current).rules;
      if (existing.some((r) => sameCorsRule(r, rule))) return;
      rules = existing;
    } else if (current.status !== 404) {
      throw stepError("read CORS", current, "missing_r2_role");
    }
  }
  const saved = await api("PUT", `${bucketPath}/cors`, { rules: [...rules, rule] });
  if (!saved.ok) throw stepError("set CORS", saved, "missing_r2_role");
}

// Deletes what a failed run made. `id` undefined: the answer that had it was lost, so the key is
// looked up by its name, which is unique. False when something may be left: also when a lost
// answer's key or bucket is not there, because Cloudflare may still be making it.
async function undoConnect(
  api: Api,
  account: string,
  made: { bucket?: { path: string; confirmed: boolean }; key?: { name: string; id?: string } },
): Promise<boolean> {
  const remove = async (path: string, confirmed: boolean) => {
    const res = await api("DELETE", path);
    if (res.ok || (confirmed && res.status === 404)) return;
    throw new Error(`delete answered ${res.status}`);
  };
  const { bucket, key } = made;
  let clean = true;
  const attempt = async (step: () => Promise<void>) => {
    try {
      await step();
    } catch (error) {
      clean = false;
      logError("cloudflare connect: undo failed", error);
    }
  };
  if (key) {
    await attempt(async () => {
      let { id } = key;
      if (!id) {
        const listed = await api("GET", `${account}/tokens?per_page=50&direction=desc`);
        if (!listed.ok) throw stepError("list keys", listed, "provider_failed");
        const keys = parseResult(tokenListSchema, "list keys", listed);
        id = keys.find(({ name }) => name === key.name)?.id;
      }
      if (!id) throw new Error("the key whose answer was lost is not listed");
      await remove(`${account}/tokens/${id}`, true);
    });
  }
  if (bucket) await attempt(() => remove(bucket.path, bucket.confirmed));
  return clean;
}

export type ConnectContext = {
  env: { STORAGE_KEK?: string };
  db: Db;
  scope: TenantScope;
  handle: string;
  // https://app.<root>, for the bucket's CORS.
  origin: string;
};

// A 4xx says that nothing was made; a lost answer or a 5xx does not.
const refusedOutright = (res: ApiResponse) => res.status >= 400 && res.status < 500;

// Bucket, CORS, key, probe, save. What this run created is deleted again when a later step fails,
// so a retry leaves no empty bucket or live key behind in the creator's account.
async function connectAccount(
  token: string,
  startedAt: number,
  accountId: string,
  { env, db, scope, handle, origin }: ConnectContext,
) {
  const api = apiWith(token, startedAt + CONNECT_MS);
  const current = await getStorageConn(scope, db);
  const saved = current?.cfAccountId === accountId ? current.bucket : null;
  if (!saved && (await hasByoFiles(scope, db))) throw new ConnectError("in_use");
  // Reconnecting keeps the bucket, and makes it again if it was deleted.
  const bucket = saved ?? `zippitry-${handle}-${crypto.randomUUID().slice(0, 8)}`;
  const account = `/accounts/${accountId}`;
  const bucketPath = `${account}/r2/buckets/${bucket}`;
  const made: Parameters<typeof undoConnect>[2] = {};
  let unsure = false;
  try {
    let exists = false;
    if (saved) {
      const found = await api("GET", bucketPath);
      if (!found.ok && found.status !== 404) {
        throw stepError("read bucket", found, "missing_r2_role");
      }
      exists = found.ok;
    }
    if (!exists) {
      // Only a new bucket, whose name is random, is ever deleted; a saved one may hold files.
      if (!saved) made.bucket = { path: bucketPath, confirmed: false };
      const created = await api("POST", `${account}/r2/buckets`, { name: bucket });
      if (refusedOutright(created)) made.bucket = undefined;
      if (!created.ok) throw stepError("create bucket", created, "missing_r2_role");
      if (made.bucket) made.bucket.confirmed = true;
    }
    await setCors(api, bucketPath, origin, !exists);

    const key: { name: string; id?: string } = {
      name: `zippitry-key-${bucket}-${crypto.randomUUID().slice(0, 8)}`,
    };
    made.key = key;
    const minted = await api("POST", `${account}/tokens`, {
      name: key.name,
      policies: [
        {
          effect: "allow",
          resources: { [`com.cloudflare.edge.r2.bucket.${accountId}_default_${bucket}`]: "*" },
          permission_groups: [{ id: BUCKET_ITEM_WRITE }],
        },
      ],
    });
    if (refusedOutright(minted)) made.key = undefined;
    if (!minted.ok) throw stepError("create key", minted, "missing_token_role");
    // The id first: it is enough to delete the key, even if the rest is unusable.
    const { id } = parseResult(tokenIdSchema, "create key", minted);
    key.id = id;
    const { value } = parseResult(tokenValueSchema, "create key", minted);

    const keys = { accountId, bucket, accessKeyId: id, secretAccessKey: await sha256Hex(value) };
    const signer = bucketSigner(accountId, bucket, keys);
    const problem = await probeBucket(signer, startedAt + CONNECT_MS);
    if (problem) throw new ConnectError("probe_failed", new Error(`probe: ${problem}`));
    let stored: boolean;
    try {
      stored = await saveConnection(env, scope, db, keys, current);
    } catch (error) {
      // Only the answer may be lost. What a saved connection uses must not be deleted, so nothing
      // is undone while that is not known.
      unsure = true;
      stored = (await getStorageConn(scope, db))?.accessKeyId === id;
      unsure = false;
      if (!stored) throw error;
    }
    if (!stored) throw new ConnectError("changed");
  } catch (error) {
    const failure =
      error instanceof ConnectError ? error : new ConnectError("provider_failed", error);
    failure.leftover =
      unsure || !(await undoConnect(apiWith(token, startedAt + UNDO_MS), account, made));
    throw failure;
  }
}

// Gives the grant back. A failure is only logged: the token expires within the hour anyway.
async function revokeGrant(config: CloudflareConfig, token: string, until: number) {
  try {
    const response = await oauth.revocationRequest(
      CF_ISSUER,
      { client_id: config.clientId },
      clientAuth(config),
      token,
      { signal: signalUntil(until) },
    );
    await oauth.processRevocationResponse(response);
  } catch (error) {
    logError("cloudflare connect: revoke failed", error);
  }
}

// Finishes a flow from the callback request: checks state (and that this browser and user started
// it), exchanges the code, checks the granted scopes, connects the account and revokes the grant.
// Returns null once connected, or the id of an account list to pick from when the grant covers
// several. Throws ConnectError.
export async function completeCloudflareConnect(
  kv: KVNamespace,
  config: CloudflareConfig,
  request: Request,
  userId: string,
  connect: ConnectContext,
): Promise<string | null> {
  const startedAt = Date.now();
  const url = new URL(request.url);
  const flow = await takeOAuthState(kv, "cloudflare", request, userId);
  if (url.searchParams.get("error") === "access_denied") throw new ConnectError("cancelled");
  if (!flow) throw new ConnectError("bad_state");

  const client: oauth.Client = { client_id: config.clientId };
  let grant: oauth.TokenEndpointResponse;
  try {
    const params = oauth.validateAuthResponse(
      CF_ISSUER,
      client,
      url,
      url.searchParams.get("state") ?? "",
    );
    const response = await oauth.authorizationCodeGrantRequest(
      CF_ISSUER,
      client,
      clientAuth(config),
      params,
      redirectUri(request.url),
      flow.codeVerifier,
      { signal: signalUntil(startedAt + CONNECT_MS) },
    );
    grant = await oauth.processAuthorizationCodeResponse(CF_ISSUER, client, response);
  } catch (error) {
    throw new ConnectError("provider_failed", error);
  }

  try {
    const granted = new Set((grant.scope ?? "").split(" "));
    if (!SCOPES.every((scope) => granted.has(scope))) throw new ConnectError("missing_permission");
    const api = apiWith(grant.access_token, startedAt + CONNECT_MS);
    const listed = await api("GET", "/accounts?per_page=50");
    if (!listed.ok) throw stepError("list accounts", listed, "provider_failed");
    const accounts = parseResult(accountsSchema, "list accounts", listed);
    if (accounts.length === 0) throw new ConnectError("no_account");
    const picked = accounts.find(({ id }) => id === flow.accountId);
    // Never another account than the one they chose here.
    if (flow.accountId && !picked) throw new ConnectError("wrong_account");
    if (!picked && accounts.length > 1) {
      const id = crypto.randomUUID();
      await kv.put(pickKey(connect.scope, id), JSON.stringify(accounts), {
        expirationTtl: PICK_TTL_SECONDS,
      });
      return id;
    }
    const { id } = picked ?? accounts[0];
    await connectAccount(grant.access_token, startedAt, id, connect);
    return null;
  } catch (error) {
    throw error instanceof ConnectError ? error : new ConnectError("provider_failed", error);
  } finally {
    await revokeGrant(config, grant.access_token, startedAt + REVOKE_MS);
  }
}
