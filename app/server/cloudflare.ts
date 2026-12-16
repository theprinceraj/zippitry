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
import { corsApiRule, probeBucket, saveConnection } from "./storage";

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
// R2's error codes: no R2 subscription on the account, and a bucket name it already has.
const R2_NOT_ENTITLED = 10042;
const R2_BUCKET_CONFLICT = 10073;
const REQUEST_TIMEOUT_MS = 10_000;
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
  | "r2_off"
  | "missing_r2_role"
  | "missing_token_role"
  | "in_use"
  | "probe_failed";

export class ConnectError extends Error {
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
const tokenSchema = z.object({ id: accessKeyIdSchema, value: z.string().min(1) });
const corsSchema = z.object({
  rules: z.array(z.looseObject({ allowed: z.unknown() })).default([]),
});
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
  (token: string): Api =>
  async (method, path, body) => {
    const headers = new Headers({ Authorization: `Bearer ${token}` });
    if (body) headers.set("Content-Type", "application/json");
    const res = await fetch(CF_API + path, {
      method,
      headers,
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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

// Sets the bucket's CORS: our rule, next to any the creator has on a bucket from before.
async function setCors(api: Api, bucketPath: string, origin: string, isNew: boolean) {
  const rule = corsApiRule(origin);
  let others: object[] = [];
  if (!isNew) {
    const current = await api("GET", `${bucketPath}/cors`);
    if (current.ok) {
      const { rules } = parseResult(corsSchema, "read CORS", current);
      others = rules.filter((r) => JSON.stringify(r.allowed) !== JSON.stringify(rule.allowed));
    } else if (current.status !== 404) {
      throw stepError("read CORS", current, "missing_r2_role");
    }
  }
  const saved = await api("PUT", `${bucketPath}/cors`, { rules: [...others, rule] });
  if (!saved.ok) throw stepError("set CORS", saved, "missing_r2_role");
}

export type ConnectContext = {
  env: { STORAGE_KEK?: string };
  db: Db;
  scope: TenantScope;
  handle: string;
  // https://app.<root>, for the bucket's CORS.
  origin: string;
};

// Bucket, CORS, key, probe, save. What this run created is deleted again when a later step fails,
// so a retry leaves no empty bucket or live key behind in the creator's account.
async function connectAccount(
  api: Api,
  accountId: string,
  { env, db, scope, handle, origin }: ConnectContext,
) {
  const current = await getStorageConn(scope, db);
  const saved = current?.cfAccountId === accountId ? current.bucket : null;
  if (!saved && (await hasByoFiles(scope, db))) throw new ConnectError("in_use");
  // Reconnecting keeps the bucket, and makes it again if it was deleted.
  const bucket = saved ?? `zippitry-${handle}-${crypto.randomUUID().slice(0, 8)}`;
  const account = `/accounts/${accountId}`;
  const bucketPath = `${account}/r2/buckets/${bucket}`;
  const undo: string[] = [];
  try {
    const created = await api("POST", `${account}/r2/buckets`, { name: bucket });
    if (created.ok) undo.unshift(bucketPath);
    else if (!saved || !created.codes.includes(R2_BUCKET_CONFLICT)) {
      throw stepError("create bucket", created, "missing_r2_role");
    }
    await setCors(api, bucketPath, origin, created.ok);

    const minted = await api("POST", `${account}/tokens`, {
      name: `Zippitry ${bucket}`,
      policies: [
        {
          effect: "allow",
          resources: { [`com.cloudflare.edge.r2.bucket.${accountId}_default_${bucket}`]: "*" },
          permission_groups: [{ id: BUCKET_ITEM_WRITE }],
        },
      ],
    });
    if (!minted.ok) throw stepError("create key", minted, "missing_token_role");
    const token = parseResult(tokenSchema, "create key", minted);
    undo.unshift(`${account}/tokens/${token.id}`);

    const keys = {
      accountId,
      bucket,
      accessKeyId: token.id,
      secretAccessKey: await sha256Hex(token.value),
    };
    const problem = await probeBucket(bucketSigner(accountId, bucket, keys));
    if (problem) throw new ConnectError("probe_failed", new Error(`probe: ${problem}`));
    if (!(await saveConnection(env, scope, db, keys))) throw new ConnectError("in_use");
  } catch (error) {
    for (const path of undo) {
      try {
        const res = await api("DELETE", path);
        if (!res.ok) logError("cloudflare connect: undo failed", undefined, { status: res.status });
      } catch (undoError) {
        logError("cloudflare connect: undo failed", undoError);
      }
    }
    throw error;
  }
}

// Gives the grant back. A failure is only logged: the token expires within the hour anyway.
async function revokeGrant(config: CloudflareConfig, token: string) {
  try {
    const response = await oauth.revocationRequest(
      CF_ISSUER,
      { client_id: config.clientId },
      clientAuth(config),
      token,
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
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
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    );
    grant = await oauth.processAuthorizationCodeResponse(CF_ISSUER, client, response);
  } catch (error) {
    throw new ConnectError("provider_failed", error);
  }

  try {
    const granted = new Set((grant.scope ?? "").split(" "));
    if (!SCOPES.every((scope) => granted.has(scope))) throw new ConnectError("missing_permission");
    const api = apiWith(grant.access_token);
    const listed = await api("GET", "/accounts?per_page=50");
    if (!listed.ok) throw stepError("list accounts", listed, "provider_failed");
    const accounts = parseResult(accountsSchema, "list accounts", listed);
    if (accounts.length === 0) throw new ConnectError("no_account");
    const picked = accounts.find(({ id }) => id === flow.accountId);
    if (!picked && accounts.length > 1) {
      const id = crypto.randomUUID();
      await kv.put(pickKey(connect.scope, id), JSON.stringify(accounts), {
        expirationTtl: PICK_TTL_SECONDS,
      });
      return id;
    }
    await connectAccount(api, (picked ?? accounts[0]).id, connect);
    return null;
  } catch (error) {
    throw error instanceof ConnectError ? error : new ConnectError("provider_failed", error);
  } finally {
    await revokeGrant(config, grant.access_token);
  }
}
