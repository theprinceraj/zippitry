// Scopes for tenant data (SPEC §4). Only this module can build one: the brand stops a
// hand-written `{ kind: "tenant", tenantId }` at compile time, and `scopeTenantId` rejects
// anything this module did not issue (a cast, a copy, a scope rebuilt from JSON) at runtime.
const BRAND: unique symbol = Symbol("scope");

export type TenantScope = {
  readonly kind: "tenant";
  readonly tenantId: string;
  readonly [BRAND]: true;
};
export type PlatformScope = { readonly kind: "platform"; readonly [BRAND]: true };
export type Scope = TenantScope | PlatformScope;

// The tenant that holds a handle, before its id is known (creator pages, SPEC §4). The database
// resolves it inside the query. Read only: just `scopedTable().statement` takes it, and
// scopeTenantId refuses it.
export type HandleScope = {
  readonly kind: "handle";
  readonly handle: string;
  readonly [BRAND]: true;
};

const issued = new WeakSet();

// Built once per request, from the handle (creator site) or the session (dashboard).
export function tenantScope(tenantId: string): TenantScope {
  if (!tenantId) throw new Error("tenantScope needs a tenant id");
  const scope = Object.freeze({ kind: "tenant", tenantId, [BRAND]: true as const });
  issued.add(scope);
  return scope;
}

export function handleScope(handle: string): HandleScope {
  const scope = Object.freeze({
    kind: "handle",
    handle: handle.toLowerCase(),
    [BRAND]: true as const,
  });
  issued.add(scope);
  return scope;
}

export const isHandleScope = (scope: Scope | HandleScope): scope is HandleScope =>
  scope.kind === "handle" && issued.has(scope);

// Cross-tenant access. Only admin code and background jobs may use it; it is greppable on purpose.
export const PLATFORM_SCOPE: PlatformScope = Object.freeze({
  kind: "platform",
  [BRAND]: true as const,
});

// For functions that work across tenants and so have no tenant to filter on: the type already asks for
// PLATFORM_SCOPE, and this also refuses a cast.
export function assertPlatform(scope: PlatformScope) {
  if (scope !== PLATFORM_SCOPE) throw new TypeError("needs PLATFORM_SCOPE");
}

// The tenant id to filter on, or null for PLATFORM_SCOPE. Fails closed on anything else.
export function scopeTenantId(scope: Scope): string | null {
  if (scope === PLATFORM_SCOPE) return null;
  if (issued.has(scope) && scope.kind === "tenant") return scope.tenantId;
  throw new TypeError("Not a scope issued by tenantScope() or PLATFORM_SCOPE");
}
