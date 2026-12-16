# Zippitry — Product & Technical Spec (v1)

Status: draft for review, 2026-12-12
Reference product: shara-resources.vercel.app (single-creator, honor-mode follow gate)
Storage-connect reference: showthrough.com/guide/connect-cloudflare (one-click Cloudflare OAuth)

---

## 1. What we're building

Zippitry is a multi-creator platform. A creator gets `handle.<root>` and publishes **resources**: prompts, guides, files and skills. Each resource sits behind one or more **gates** (follow, like, email, YouTube subscribe). Visitors arrive from a social post, pass the gate, and get the resource.

Principles:
- **Creator files live in the creator's own Cloudflare R2.** We store text and metadata only. The one exception is a 50 MB trial (§6.2).
- **Everything runs on our own Cloudflare account.** Vercel is not used.
- **Gates are honest about what they check.** Honor gates are labelled as such in the creator UI. In v1 every social gate is honor-mode, and email is collected without verification.

## 2. Decisions (confirmed with the user)

| Topic | Decision |
|---|---|
| Hosting | Cloudflare Workers (one Worker), D1, R2, Queues, KV, Analytics Engine, Turnstile |
| Framework | React Router v8 (framework mode) on Workers, server-rendered (X link cards need server-rendered meta tags) |
| Creator auth | Sign in with X, Sign in with Google |
| Tenancy | One owner per workspace (tenant). A user owns 0 or 1 workspace. Pooled tenancy layer (§4) |
| URLs | `<root>` marketing, `app.<root>` dashboard and admin, `<handle>.<root>` public creator site. Root domain undecided, set in config |
| Handle | Defaults to the X handle, editable; reserved names blocked |
| Storage | Creator connects Cloudflare via OAuth. We create a bucket, set CORS and mint R2 keys limited to that bucket, store them encrypted, and discard the OAuth token |
| No R2 yet | 50 MB trial on our R2. Files move automatically when they connect |
| Visitor entry | Direct resource link, "paste the post link" matching, creator profile page |
| Gates v1 | Honor follow/subscribe/like (X, Instagram, TikTok, YouTube), email capture (unverified) |
| Editor | Notion-style block editor |
| Design | Shara-like: light and dark themes on the same tokens, everywhere (System default via `prefers-color-scheme`; System/Light/Dark toggle stored in a first-party `theme` cookie and rendered server-side, no flash), Instrument Serif display + Geist / Geist Mono, cards, smooth unlock animation, our own brand |
| Billing | None in v1 |
| Admin | Minimal: reports, suspend workspace or resource, basic stats |

## 3. Stack

- **App:** React Router v8 + `@cloudflare/vite-plugin`, TypeScript, Tailwind CSS v4
- **DB:** D1 + Drizzle ORM (migrations through `drizzle-kit` → `wrangler d1 migrations`)
- **Validation:** Zod, with schemas derived from the Drizzle tables by `drizzle-zod` ([ADR-0003](adr/0003-db-types-and-validation.md))
- **OAuth clients:** `oauth4webapi` (maintained, standards-based, runs on Workers) for all three flows: X (OAuth 2.0 + PKCE), Google (OIDC, with ID-token validation) and Cloudflare (authorization code + client secret). Sessions are our own (D1 `sessions` table). `arctic` was dropped because it was deprecated in July 2026
- **S3 signing:** `aws4fetch` (presigned PUT/GET against R2's S3 API)
- **Zip in the browser:** `fflate`
- **Block editor:** BlockNote (`@blocknote/core`, `@blocknote/react`, with the `@blocknote/ariakit` UI: no CSS framework of its own, themed through our tokens) (Notion-style, custom blocks). Loaded lazily on `/resources/:id` only. Visitors get our own lightweight renderer, never the editor bundle
- **Tests:** Vitest + `@cloudflare/vitest-plugin` (tests run inside the Workers runtime; formerly `@cloudflare/vitest-pool-workers`)
- **Lint and format:** oxlint with type-aware rules (`oxlint-tsgolint`) and oxfmt. `npm run check` runs typecheck, lint, format check and tests
- **Bindings:** `DB` (D1), `TRIAL_BUCKET` (R2), `IMAGES_BUCKET` (R2: avatars and covers), `KV` (OAuth state, caches), `JOBS` (Queue), `EVENTS` (Analytics Engine), `FORM_LIMITER` (Rate Limiting: forms visitors post, per network), `UPLOAD_LIMITER` (Rate Limiting: starting uploads, per workspace), `NETWORK_LIMITER_30`, `_120`, `_600` and `_3000` (Rate Limiting: public routes, that many requests a minute per network, §7), plus secrets

## 4. Tenancy

Pooled model: one DB, a `tenant_id` column, and scoping in the app layer. No row-level security, schema-per-tenant or DB-per-tenant.

- `tenants`: one row per creator workspace. `owner_user_id` is UNIQUE (one owner per workspace).
- Every table the tenant owns has `tenant_id TEXT NOT NULL`, indexed. Unique indexes include `tenant_id`, e.g. `(tenant_id, slug)`.
- **`TenantScope`** is a branded type `{ kind: 'tenant', tenantId }`. Every data-access function for tenant data takes it first, so leaving it out is a compile error.
- **`PLATFORM_SCOPE`** is the explicit, greppable cross-tenant scope. It is used only by admin code and background jobs.
- **Scoped repository helper** (`scopedTable` in `app/server/repo/scoped.ts`): a Drizzle wrapper that ANDs in `eq(table.tenantId, scope.tenantId)` on every select, update and delete, and stamps `tenantId` on insert. It runs the table's ADR-0003 write schema on insert and update. `tenants` uses the same helper with `id` as its scope column, so a creator can only write their own row. Outside `app/server/repo/**`, `app/server/db/**` and `test/**`, `test/tenant-access.node.test.ts` fails on: importing a tenant table or the whole schema (static, dynamic or root-absolute specifiers); `db.query.<tenantTable>` (also through `const q = db.query`, destructuring and `as`/`!`); `db._.fullSchema` / `db._.schema`; and raw SQL that names a tenant table after `FROM`/`JOIN`/`INTO`/`UPDATE`/`TABLE` in `.prepare/.exec/.run/.all/.get/.values(...)`, `sql` templates (or an alias, or `<namespace>.sql`) and `sql.raw(...)`, including SQL built with `+`, template literals or a same-file `const`. Raw SQL is allowed in `app/server/repo/**` and `app/server/db/**`. Files there must not re-export tenant tables or the schema (only `schema.ts` exports them). Known gaps the test does not catch, so review still checks them: dynamic keys (`db.query[k]`), comma joins (`FROM users, tenants`), schema-qualified names (`main.tenants`), SQL strings from other files or non-`const` variables, `require()`, `export default { tenants }` or `export const t = tenants` in a repo file, and destructuring `db._`.
- **How a request finds its tenant**:
  - `<handle>.<root>` → look up `tenants` by handle (cached in KV for 60 s) → `TenantScope`. Visitors are anonymous.
    Unknown handles are cached too, so a repeatedly hit unknown subdomain reaches D1 once a minute (a flood of different random labels is stopped by the limits in §7, which run before this lookup; image requests never make it, because they find the workspace by the id in the image key). Changing a tenant's handle or status deletes its entries at once. Other locations may lag up to 60 s, because KV is eventually consistent and a lookup racing a write can re-cache the old answer. KV failures are logged and never fail the request.
    A page reads its tenant's row and its own rows in one D1 batch (`creatorTenant(handle, page)`), because D1 can be a continent away from the Worker and every wait costs a full round trip. The batch is scoped by the cached id, or on a cache miss by the handle itself (`HandleScope`, accepted only by `scopedTable().statement`). It is one transaction, so a handle that changes hands cannot mix two tenants. The row's current status and handle win over a cached `active` entry, only an active workspace's rows are returned, and the cache is written after the response. A resource page that shows its file list waits once more, for the files, because the stored blocks and the unlock cookie decide whether they may be read. Not chosen (#120): Smart Placement or a placement hint, which move the whole Worker and so add that round trip to pages that read nothing; D1 read replicas, which can answer with old rows, such as a suspended workspace still active.
  - `app.<root>` → session → user → their tenant (one join, done once per request) → `TenantScope`.
- **Tenant `status`**: `active | suspended | deleted`. Suspended means the public site returns 451/"unavailable" and the dashboard is read-only.
- **Trial storage prefix**: `tenants/{tenantId}/…` in `TRIAL_BUCKET`.

## 5. Data model (D1)

```
users            id, email NULL, name, avatar_url, platform_role NULL|'admin', created_at, deleted_at
                 UNIQUE(email) among rows not deleted
auth_accounts    id, user_id, provider 'x'|'google', provider_user_id, username, created_at, deleted_at
                 UNIQUE(provider, provider_user_id) among rows not deleted
sessions         id (hash of token), user_id, expires_at (indexed, for the sweep), created_at
tenants          id, owner_user_id UNIQUE, handle UNIQUE, display_name, bio, avatar_key,
                 socials JSON {x, instagram, tiktok, youtube}, status,
                 storage_mode 'trial'|'byo', trial_bytes_used, created_at, updated_at
storage_conns    tenant_id PK, cf_account_id, bucket, access_key_id, secret_ct, secret_iv,
                 key_version, status 'ok'|'broken'|'migrating', last_checked_at, last_error
resources        id, tenant_id, slug, title, summary, cover_key, status 'draft'|'published'|'suspended',
                 suspended_from NULL|'draft'|'published' (the status a suspension replaced),
                 blocks JSON, gates JSON, featured BOOL, sort, created_at, updated_at
                 UNIQUE(tenant_id, slug)
resource_posts   id, tenant_id, resource_id, platform 'x'|'instagram'|'tiktok'|'youtube',
                 post_id, url, preview JSON, created_at
                 UNIQUE(tenant_id, platform, post_id)
files            id, tenant_id, resource_id, location 'trial'|'byo', object_key, name, size, mime,
                 kind 'file'|'bundle'|'media', status 'uploading'|'ready'|'migrating', created_at
file_deletions   id (the removed file's), tenant_id, object_key, size, delete_after
                 trial objects to delete later (§6.2)
leads            id, tenant_id, resource_id NULL, resource_title NULL, email (trimmed, lowercase), created_at
                 UNIQUE(tenant_id, resource_id, email); exactly one of resource_id and resource_title is set
reports          id, tenant_id, resource_id NULL, resource_title NULL,
                 reason 'spam'|'malware'|'copyright'|'sexual'|'harassment'|'illegal'|'other',
                 details NULL (at most 1000 characters), status 'open'|'actioned'|'dismissed', created_at
                 at most one of resource_id and resource_title is set; neither: the whole page
admin_audit      id, admin_user_id, action 'suspend'|'restore'|'dismiss'|'mark_actioned',
                 target_type 'tenant'|'resource'|'report', target_id (no foreign key),
                 note NULL (at most 500 characters), created_at
```

IDs are UUIDv7 text and timestamps are integer epoch ms; `created_at` (and `tenants.updated_at`) default to the current time in SQL, so raw inserts get one. Deleting a user is a soft delete: `deleted_at` is set on the user and their `auth_accounts`, their sessions are deleted, and the rest is kept, so the same person can sign up again. Foreign keys have no cascades. `tenants.handle` is stored lowercase, and a CHECK enforces its format (3-30 chars, lowercase letters, digits, inner hyphens, no NUL, no `--` as the 3rd and 4th characters; reserved names are checked in code only). A deleted tenant keeps its handle. Enum columns have CHECKs built from the same `as const` arrays, so raw SQL cannot store other values either. `socials` values are bare handles without `@`, every key optional.

Changing a CHECK (or anything else SQLite cannot `ALTER`) makes drizzle-kit recreate the table: create `__new_<table>`, copy the rows, drop the old table, rename. D1 always enforces foreign keys and ignores the generated `PRAGMA foreign_keys=OFF`, so once another table has rows pointing at the recreated one (e.g. `resources` → `tenants`), the `DROP TABLE` fails with `FOREIGN KEY constraint failed` and the migration is rolled back. In every generated migration that recreates a table, replace `PRAGMA foreign_keys=OFF;` with `PRAGMA defer_foreign_keys = on;` and `PRAGMA foreign_keys=ON;` with `PRAGMA defer_foreign_keys = off;`. The checks then run when the migration commits, by which point the renamed table holds every parent row again. `0003_handle_nul_and_punycode.sql` does this, and `test/db.test.ts` runs it against a tenant with a resource. A generated migration that also adds a column to that table copies the column from the old table, which lacks it (SQLite then reads the quoted name as text): write an `ALTER TABLE ... ADD` with the CHECK by hand instead, as `0011` does. Recreating is safe only because no foreign key has an `ON DELETE`/`ON UPDATE` action: `DROP TABLE` runs an implicit `DELETE` that fires `CASCADE` and `SET NULL` immediately even when checks are deferred, silently deleting or nulling child rows. `test/db.test.ts` fails if any foreign key gains an action; a table referenced by such a key needs a different migration plan.

Row types are inferred from the Drizzle schema. Every JSON column (`socials`, `blocks`, `gates`, `preview`) has a Zod schema that the repo layer applies on every write, and enum values are defined once as `as const` arrays (ADR-0003).

Analytics events go to **Workers Analytics Engine** (see §8a), not D1. Only the daily rollups below live in D1:

```
stats_daily      tenant_id, resource_id, day, source, views, gate_clicks, unlocks, downloads,
                 prompt_copies, emails   PRIMARY KEY(tenant_id, resource_id, day, source)
```

`gates` JSON (all gates must pass, shown as numbered steps):
```json
[{ "type": "follow", "platform": "x", "handle": "itsshara_ai" },
 { "type": "like", "platform": "instagram", "url": "https://instagram.com/reel/..." },
 { "type": "email" },
 { "type": "follow", "platform": "youtube", "channelId": "UC..." }]
```
A like gate's `url` is https and on its platform's host or a subdomain of it: `x.com` or `twitter.com`, `instagram.com`, `tiktok.com`, `youtube.com` or `youtu.be`. Creators edit gates on the resource page in the dashboard; a new follow step on X, Instagram or TikTok starts with the workspace's handle from `socials`.

## 6. Storage

### 6.1 Connect Cloudflare (one-time OAuth, then discard)
1. The creator clicks **Connect Cloudflare** on `app.<root>` and is redirected to Cloudflare's authorize page. Our OAuth client is public and verified for our domain.
2. On callback, we swap the code for a token and list the accounts the creator chose on Cloudflare's screen. If there is more than one, we revoke the grant and they pick one on `/storage` (the list is kept in KV for 10 minutes), which sends them through Cloudflare again with that account remembered in the OAuth state.
3. We check that R2 is enabled (creating the bucket answers error 10042 when it is not). If not, we show "Turn on R2" instructions (a card is required, $0 due) and a retry button.
4. We create the bucket `zippitry-<handle>-<rand>` and set CORS: PUT/GET/HEAD from `https://app.<root>` with the `Content-Type` header, exposing the `ETag` header.
5. We create an account API token limited to that bucket with **Workers R2 Storage Bucket Item Write**, then get S3 keys from it: access key ID = token ID, secret = SHA-256 of the token value.
6. We probe: PUT, GET and DELETE `.zippitry-probe`.
7. We encrypt the secret with AES-GCM; the master key is the Worker secret `STORAGE_KEK`, and `key_version` allows rotation. We save `storage_conns`, revoke the OAuth grant and discard its token, also when a step fails.
8. We queue the trial→BYO migration (§6.4).

Tested live on 2026-12-16 ([ADR-0002](adr/0002-connect-cloudflare-with-oauth.md)). Two things the flow must handle:
- Cloudflare's consent screen leaves **Account API Tokens Write** off by default, even though we require it. We say so before the redirect, check the granted `scope` on return, and offer Connect again if it is missing.
- A new key answers 401 for a few seconds, so the probe retries for about 15 seconds.

How it behaves around those steps:
- OAuth state works as for sign-in (§8): PKCE, the `__Host-oauth` cookie and the same signed-in user. The redirect URI is `/auth/cloudflare/callback` on the request's origin. `CLOUDFLARE_CLIENT_ID` is a var; the secret `CLOUDFLARE_CLIENT_SECRET` is used (HTTP Basic) only when set. Without the client id only pasting keys is offered. `STORAGE_KEK` is 32 random bytes in base64; without it connecting is off and the page says so. The tenant id is bound to each encrypted secret as additional data.
- When a step fails, what this run created is deleted again (the key, and the bucket if it was new), then the grant is revoked. That includes what Cloudflare may have made without its answer arriving: the key is then found by its unique name. If deleting fails, or what may have been made is not found, the page says that a bucket or token named `zippitry-…` may remain. Connecting gets 17 s from the start of the callback, deleting until 24 s and revoking until 28 s, because a Worker has at most 30 s once the browser is gone.
- If the creator picked an account here and then shares only others, nothing is connected (`wrong_account`). A 401 or 403 on creating the bucket or the key is shown as a missing role, with who can give it. A failed revoke is only logged: the token expires within the hour.
- Connecting leaves `tenants.storage_mode` at `trial`; uploads switch to the bucket in M14.
- Reconnecting the same account keeps its bucket (and makes it again if it was deleted) and its other CORS rules, with a new key; the old key stays in the creator's account. Another account or bucket is refused while the workspace has files in the connected one. A connection is saved only if the stored one is still what was read at the start, checked in the statement that saves it; otherwise another connect won, and this one is undone.

Creators who can't grant this can paste keys by hand instead: account ID, bucket, access key ID and secret, each checked against its exact format because the first two become the hostname and path we call. The same probe runs, then we add our CORS rule with that key. A key limited to objects may not do that; the page then shows the exact policy to paste in Cloudflare's dashboard. Buckets with a jurisdiction are not supported.

### 6.2 Trial storage (our R2)
- Quota is 50 MB per tenant. Bytes are reserved when we sign the upload (using the declared size). Once it completes, a HEAD confirms the real size, and the object is deleted if the quota is exceeded.
- Keys follow `tenants/{tenantId}/files/{fileId}/{name}`.
- Flow (`POST /resources/:id/files`, JSON, active workspaces only): `start` checks the name (1–200 characters after removing invisible characters; `/` and `\` become `_`, trailing dots and spaces are dropped), refuses executables by extension and sizes of 0 or over 50 MB, signs the PUT, then inserts the `files` row as `uploading` and adds the declared size to `tenants.trial_bytes_used` in one D1 transaction, only if it fits (racing uploads cannot overshoot, and a Worker that dies in between leaves no bytes counted without a row), and returns a presigned PUT (5 min) that signs `host`, `Content-Length` (the declared size) and `Content-Type` (the declared type if it is a bare `type/subtype`, else `application/octet-stream`), so R2 refuses a body of any other length and the reservation is the most a PUT can store; the browser sends the `Content-Type` it is given. The browser PUTs the bytes, then `complete` HEADs the object through the `TRIAL_BUCKET` binding: the row becomes `ready` with the real size and the reservation is corrected by the difference, in one D1 transaction; past the quota the file is removed. `start` is limited to 120 a minute per workspace (`UPLOAD_LIMITER`, key `upload:<tenant id>`; 429).
- A creator's own uploads come before "Download all" zips (§6.3), which count toward the quota too (decided in #32). When `start` finds no room, it removes as many of the workspace's zips as the upload needs, largest first, if that makes the upload fit; only zips started over an hour ago, whose space is free at once. If a younger zip is in the way, nothing is removed and the error says so and when it can make way. The zip is built again when there is room and its resource's page is open.
- Removal: `remove` (also sent when a PUT fails), deleting a resource and the over-quota case move the `files` row to `file_deletions` in one D1 transaction. The file leaves the creator's list at once, but its bytes stay reserved until an hour after the upload was signed, because the presigned URL could still write the object until then (5 min TTL, plus a margin for a slow PUT that started in time). Once due, the R2 object is deleted first, then the record is dropped and its bytes released in one D1 transaction: a failed R2 delete is retried on a later run, at least an hour on and behind what is already due (so a batch that keeps failing cannot hold up the others), and racing runs release once. A file older than an hour is due at once. Due records are processed for the tenant on `start`, `remove` and resource deletion, and for everyone by the daily `scheduled` sweep, which then queues uploads still `uploading` an hour after signing (a tab closed mid-upload); their objects go on the next run, or on the workspace's next `start`, which also queues a batch of that workspace's own abandoned uploads, so another workspace's backlog cannot keep its space reserved. Work goes in batches of 25, because D1 allows 100 bound parameters per query, longest due first. A request does at most 2 deletion batches, the cron 100 and then 100 batches of stale uploads, about 300 queries against D1's 1,000 per invocation (Workers Paid; a transaction counts as one); the rest waits for the next run, and the cron logs which of its two queues used up its batches.
- Trial files never need multipart: the 50 MB quota is under the 100 MB multipart threshold (§6.3). The flow supports it, but no upload reaches it until uploads go to the creator's bucket (M14).
- Signing reads `TRIAL_BUCKET_NAME` (var) and the secrets `TRIAL_R2_ACCOUNT_ID`, `TRIAL_R2_ACCESS_KEY_ID`, `TRIAL_R2_SECRET_ACCESS_KEY` (an R2 API token with Object Read & Write on the trial bucket). If any is missing, nothing is reserved or signed: uploads answer 503 "not set up yet", downloads 503 "unavailable right now". The trial bucket's CORS allows PUT (and GET/HEAD for downloads) from `https://app.<root>` with the `Content-Type` header, exposing `ETag`.

### 6.3 Uploads and downloads
- **Upload:** the dashboard asks for a presigned PUT. Large files use multipart, with one presigned URL per part. The browser uploads directly to the creator's bucket (or the trial bucket). Our Worker never streams file bytes.
- **Multipart** (files over 100 MB, parts of 32 MiB): `start` creates the upload on R2 before it reserves the size (and aborts it if there is no room), and returns `uploadId` and `partSize` instead of a URL. The browser sends 3 parts at a time and asks `part` for each one's URL just before sending it, so a slow upload does not outlive a 5-minute URL; the URL signs `host`, the part's exact `Content-Length`, `partNumber` and `uploadId`. `part` is not rate limited, because a fast connection can need hundreds of parts a minute; it only signs for an upload that a limited `start` recorded. A failed part is tried again for about 30 s, unless our server refused to sign it (4xx); `complete` is retried the same way on a network error or a 5xx (also for a single PUT and for the "Download all" zip; 502 when R2 fails in a way that may pass, 409 when it refuses the parts). `complete` takes every part's `ETag` in order (readable because the bucket's CORS exposes it), joins the parts and then confirms by HEAD as for a single PUT; if the file was removed meanwhile, the joined object is deleted. A `complete` that finds the file already confirmed, by an earlier try whose answer was lost, succeeds. On failure `remove` with the `uploadId` aborts the upload. The browser keeps the `uploadId`; the object key always comes from the tenant's `files` row. An upload nobody ends (a closed tab) is aborted by R2 after 7 days.
- **"Download all":** a zip of the resource's files, built in the creator's browser with `fflate` and uploaded as a `files` row of kind `bundle`, at most one per resource. The resource page in the dashboard builds it whenever one is wanted: an active workspace on trial storage, a published resource with a file list and at least two `ready` files, and no bundle. So publishing, changing files and an earlier failure are one rule. It waits 2 s and for running uploads; after a failure it shows the reason and a Retry button, and tries again by itself only after a reload or a file change. The exception is a 409 (its files changed, or another tab is preparing the zip): once the status says another tab is building, the failure is dropped, so this tab builds if that tab is closed and the status returns to wanted. `POST /resources/:id/files` gives it the sources (`bundle-sources`: presigned GETs, 5 min) and starts the upload (`bundle-start`: the ids of the zipped files and the zip's size), which is then confirmed or cancelled like any other; both share the limit on `start`. The server accepts a bundle only if those ids are the resource's `ready` files at that moment and it has no other bundle, checked in the transaction that inserts the row; an upload unconfirmed for 15 minutes no longer counts. When a file becomes `ready` or is removed, the resource's bundle (uploading or ready) is queued for deletion in the same transaction, so a stale zip is never served. The zip is named `<slug>.zip`, stores its files uncompressed, and gives them safe, distinct names. Its declared size must be the files' total plus at most 2 KB a file. While another tab uploads the zip, the page looks again every 30 s. It counts toward the 50 MB but makes way for the creator's uploads (§6.2); when it does not fit, the creator is told that "Download all" is off, and visitors still download files one by one. On the page, a file list shows "Download all (size)" linking to `/d/<bundle id>` only while a `ready` bundle exists, under the same rules as its files; the bundle is never listed as a file.
- **Download:** visitor → `<handle>.<root>/d/:fileId` → we check the unlock cookie → 302 to a presigned GET (5 min, `response-content-disposition=attachment; filename=…`). R2 has no egress fees. A visitor can download exactly the files their page shows: the server takes the stored blocks, cuts them by the unlock as `/r/:slug` does, and allows the file only if a file-list block is left. So a gated list needs the resource's unlock; an open list downloads without a cookie, even on a resource with gates (an open block is public); a resource with no file list shows and serves nothing; and a gated list on a resource without gates stays locked, because nothing can issue its cookie. The file must be `ready`, in trial storage and on a published resource of the host's active workspace. Everything else, a missing unlock included, gets the same 404, so the answer never says whether a file exists (an inactive workspace answers 404/451 as its pages do, and missing signing keys 503). Every `/d/` response is `private, no-store`. The signed URL also sets `response-content-type=application/octet-stream`, because the stored type is the uploader's choice.
- **Preview media in public blocks** (video, image): presigned GET at render time, 1 h. The HTML is sent `private, no-store`.
- **Avatars and cover images** need stable public URLs for X/OG crawlers. They go on our R2 (≤ 1 MB each, served through `/_img/:key`). Decided. Bucket `IMAGES_BUCKET`, keys `tenants/{tenantId}/{avatar|cover}/{random}.{png|jpg|webp}`; the type is checked from the file's bytes. Keys are never reused, so `/_img` serves them on every host as `public, max-age=31536000, immutable`, and only keys of that exact shape. On a creator host only that workspace's own keys are served (404 otherwise), and none while it is suspended (451) or deleted (404); `app.<root>` serves any key.

### 6.4 Migration and health
- **Migration job** (Queue): for each trial file, stream GET (ours) → PUT (theirs), switch `files.location`, delete ours, and reset `trial_bytes_used`. It can be repeated safely.
- **Daily cron health check:** HEAD the probe object per connection. On failure, set `status=broken`; the dashboard shows a banner with a reconnect button, and visitors see "temporarily unavailable" instead of an R2 error.

## 7. Gates and unlock

- **Honor follow/subscribe/like:** like Shara. The step button opens the intent or profile link:
  - X: `x.com/intent/follow?screen_name=`, `x.com/intent/like?tweet_id=`
  - YouTube: `youtube.com/channel/<id>?sub_confirmation=1` (opens the subscribe prompt), or the video URL for likes
  - IG and TikTok: profile or post URL

  The "Done" button unlocks about 3 s after the click, and the server records it. These gates can be bypassed by design. No visitor OAuth and no platform APIs in v1.
- **Gate modal:** a locked `/r/:slug` with gates renders a `<dialog>` listing the gates as numbered steps (label, "Open" link in a new tab, "Done" checkbox) and one form that POSTs to `/r/:slug`. Copy says nobody checks the follow or like. With JS it opens as a modal, each Done enables 3 s after its link is clicked, and Unlock enables once every step is done; without JS the dialog shows in place, the checkboxes are `required`, and Close uses `method="dialog"`. Only labels and links reach the page, and only while locked. The POST needs the page's own `Origin` (a missing one is refused too), a published resource of the host's active workspace with at least one gate, and a `done` value for every follow or like step; then it adds the resource to `zp_u` and answers `303` to `/r/:slug` (with the source and post of §8a, when known) with `Cache-Control: private, no-store`. A resource whose stored post link is not a valid https URL stays locked (409), and so does one with an email step while the Turnstile keys are missing. A body that is not a form gets 400. Unlocked blocks fade in, except under `prefers-reduced-motion`.
- **Email:** an email field plus Turnstile → row in `leads`. Creators can export CSV. The step says the address is saved for the creator, who can see and export it, and that nobody checks it is the visitor's; only its format is checked (at most 254 characters). Several email gates on one resource make one step. The address is never logged or put in a URL or cookie, nor in any loader data or response of the visitor-facing pages (only the creator's own `/leads` and its export show it), and giving one that is already stored answers the same as a new one. Deleting a resource keeps its leads: in the same batch they lose their `resource_id` and store the resource's title at that moment in `resource_title` (while the resource exists, its current title applies). An email posted while the resource is being deleted is either kept this way or refused (503) without an unlock. The step needs JavaScript, and a `<noscript>` note says so; resources with only honor gates still work without it.
- **Turnstile** (ADR-0004): the one third-party script allowed on `<handle>.<root>`, only where its form is shown: the email gate on a locked `/r/:slug`, the paste-the-post-link box and the report form. It loads from Cloudflare's own `https://challenges.cloudflare.com/turnstile/v0/api.js`, never proxied or cached. `TURNSTILE_SITE_KEY` is a var, `TURNSTILE_SECRET_KEY` a secret; without both the email step shows "Not available yet" and the paste box is not shown. The script also stays off a resource that another step (a broken post link) keeps locked. Cloudflare's published test keys count as missing unless `ROOT_DOMAIN` is `localhost`. The server sends the token to siteverify and requires `success`, the request's hostname and the form's `action` (`email-gate`, `post-match`, `report`). A refused token (400) or a check that could not run (503) stores nothing and unlocks nothing; the widget then resets, so the visitor can retry with a fresh token.
- **Unlock cookie:** host-only on `<handle>.<root>`, `zp_u`, valid 30 days. The value is `<body>.<sig>`: `body` = base64url (no padding) of JSON `{ t, r, exp }`, where `t` is the tenant id, `r` the unlocked resource ids, oldest first (both lowercase RFC 9562 uuids, as `uuidv7()` emits them), and `exp` the expiry in Unix seconds; `sig` = base64url (no padding) of HMAC-SHA-256 with `COOKIE_HMAC_KEY` over the ASCII bytes `zp_u.v1.` followed by `body`. The `zp_u.v1.` prefix keeps any other token later signed with the same key from passing as an unlock; a new format changes the prefix, so older cookies stop unlocking. `t` makes another creator's cookie fail on this subdomain. When a request carries several `zp_u` values, only the first is read. Attributes: `Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=30 days`, no `Domain`. It keeps the newest 50 ids, and each unlock restarts the 30 days. A missing, malformed, oversize (> 4000 characters), tampered, expired (`exp` at or before now) or other-tenant cookie, or one with any id that is not a uuid, unlocks nothing. Without a key of at least 32 bytes, no unlock is honoured or issued. `/r/:slug` renders gated blocks only when the cookie covers the resource, and then sends `Cache-Control: private, no-store`; otherwise the page keeps its public cache.
- **Caching unlocked pages:** an unlocked `/r/:slug` response (HTML or `.data`) is `private, no-store`. No Cloudflare cache rule may cache `<handle>.<root>/r/*` while ignoring the origin `Cache-Control`; any rule that caches it must bypass requests that carry `zp_u`. Cloudflare ignores `Vary: Cookie`.
- **Post link parsing** (`app/lib/post-url.ts`, shared by the editor and the paste box): https only, no userinfo or port, and only these hosts (a leading `www.` is ignored): `x.com`, `twitter.com`, `mobile.twitter.com`, `instagram.com`, `tiktok.com`, `m.tiktok.com`, `youtube.com`, `m.youtube.com`, `music.youtube.com`, `youtu.be`. Accepted shapes: X `/<user>/status/<id>` (also `/i/status/<id>`, `/i/web/status/<id>`), Instagram `/p|reel/<code>` (optionally behind `/<user>`), TikTok `/@<user>/video/<id>`, YouTube `watch?v=<id>`, `/shorts/<id>`, `youtu.be/<id>`. Short-link hosts (`vm.tiktok.com`) are refused: resolving them needs a fetch. Query and fragment are dropped, and `resource_posts.url` stores the canonical form.
- **Paste the post link:** parse X (`/status/<id>`), Instagram (`/p|reel/<shortcode>`), TikTok (`/video/<id>`) and YouTube (`v=`/`shorts/`) → look up `resource_posts` within the tenant → go to the resource gate. The box is on the profile, only when it lists a resource and the Turnstile keys exist; Turnstile mounts once the visitor focuses or fills the field, so a profile's HTML never includes its script, and a `<noscript>` note says the box needs JavaScript. It POSTs to `/`, which needs the page's own `Origin` and checks in this order: rate limit (429), link (400), Turnstile (400 or 503), lookup. A match answers `303` to `/r/:slug?p=<source>.<post id>` (§8a). No match answers 404 with a message and the first featured published resource in the profile's order, else the first published one, else the message alone. A post linked to a draft or suspended resource answers exactly like no match. Every answer is `private, no-store`.
- **Reports:** anyone can report a creator's page, or one resource, at `<handle>.<root>/report`. The form asks for a reason and optional plain-text details (at most 1000 characters) and says that the report is anonymous and that the creator is not told: no IP, email or other trace of the visitor is stored, and the details are never logged. `?resource=<slug>` names the resource; a slug that is not a published resource of this workspace gives the form for the whole page and says nothing about the slug. For a resource the form carries a hidden `<resource id>.<sig>`, where `sig` = base64url of HMAC-SHA-256 with `COOKIE_HMAC_KEY` over `report.v1.<tenant id>.<resource id>`. So the report stays on the resource the visitor saw when its slug or status changes while the form is open, and nobody can post other ids to find drafts: a value we did not issue for this workspace counts as a report of the whole page. If the resource was deleted meanwhile the answer is 409, keeping what was typed, and the form is then about the whole page. Without the key, the form is always about the whole page. The POST needs the page's own `Origin`, then passes the rate limit (10 a minute per network, 429), a size check (over 64 KB or no `Content-Length`, 413), validation (400, keeping what was typed) and Turnstile (400 or 503), stores an `open` report and answers `303` to `/report?sent=1`, so a refresh does not send it again. Without the Turnstile keys the form is off and says so; it needs JavaScript, and a `<noscript>` note says so. Deleting a resource keeps its reports the way it keeps leads: in the same batch they lose their `resource_id` and store its title, so a creator cannot hide what was reported. A report posted while the resource is being deleted is kept this way or refused (503).
- **Abuse controls:** Turnstile on email, match and report; Rate Limiting bindings on the public routes (below). The paste box allows 10 tries a minute per workspace and visitor network (an IPv4 address or an IPv6 /64), counted approximately.
- **Public rate limits** (`app/server/public-limits.tsx`): requests a minute per visitor network, each row counted apart, checked in `workers/app.ts` before any session, tenant or KV lookup. Counts are approximate and per Cloudflare location. The paste box, report and upload limits are separate and also apply.

  | Route | Limit | Why this much |
  |---|---|---|
  | `/api/*`, every host | 120 | A visitor sends a few events per page |
  | Creator pages: everything on `<handle>.<root>` not listed here, unknown handles included | 600 | Many visitors can share one mobile-carrier address, and a visit takes a few requests (page, `.data`). CSS, JS and fonts never reach the Worker, so they do not count; nor does React Router's route list, `/__manifest`, which looks nothing up |
  | `POST /r/:slug` (unlock) | 120 | One per visitor and resource; an email unlock also needs Turnstile |
  | `/d/:fileId` | 120 | Each signs a URL; a visitor may take several files in a row |
  | `/_img/*`, every host | 3000 | A profile can show a cover per resource; browsers then cache them |
  | `/auth/:provider` and `/auth/:provider/callback` on `app.<root>`, each | 30 | A sign-in takes one of each, and the start writes to KV |

  Over the limit: 429 with `Retry-After: 60` and `Cache-Control: no-store`. A page, form post, download or sign-in gets a short "Too many requests" page in the visitor's theme with a "Try again" link; React Router's client gets plain text, which the root ErrorBoundary shows as the same message; `/api/*` gets `{ "error": "…" }`. Without `CF-Connecting-IP`, or when a limiter fails, requests are let through: one count shared by everyone would lock everyone out. The rest of the dashboard is not limited here.

## 8. Pages

**`<handle>.<root>`** (public, server-rendered, Shara-like)
- `/`: profile card, "paste the post link" box (§7), and a grid of published resources with lock badges
  - Profile card: avatar, display name, `@handle`, bio and social links (`x.com/<h>`, `instagram.com/<h>`, `tiktok.com/@<h>`, `youtube.com/@<h>`, `rel="me noopener"`). The grid lists `published` resources in the dashboard's order (`sort`, then newest), each with title, summary, cover and a lock badge when it has gates, linking to `/r/:slug`. The badge is per resource, not per visitor, so the page is the same for everyone and is sent with `Cache-Control: public, max-age=60`. Meta: title, description (bio, or a default), `og:title`, `og:description`, `og:url`, `og:image` (the avatar, when set) and `twitter:card` `summary`, with absolute URLs from the request origin. Suspended → 451 "unavailable"; unknown or deleted → 404
- `/r/:slug`: resource page. Title, summary and preview blocks are public; content and files show only once the cookie covers the resource, otherwise the gate modal appears. Until M9 it shows the creator mini header (linking to the profile), title, summary, cover and the non-gated blocks; every gated block is cut from the loader data on the server (`visibleBlocks`), not just hidden, and shows as "Locked". Only `published` resources of the host's workspace: a draft, suspended or unknown slug → 404; a suspended workspace → 451; other hosts → 404. Same headers as the profile (`Cache-Control: public, max-age=60` on 200, no cookie). Meta: title `<resource title> · <display name>`, description (summary, or a default), `og:type` `article`, `og:title`, `og:description`, `og:url`, `og:image` (the cover, else the avatar, else none) and `twitter:card` `summary_large_image` with a cover, else `summary`, all absolute from the request origin
- `/d/:fileId`: download redirect
- `/report`: report form (§7), linked from the bottom of `/r/:slug` (not from the owner preview) as `/report?resource=<slug>`. `Cache-Control: private, no-store` and `robots` `noindex`; a suspended workspace → 451; other hosts → 404

**`app.<root>`** (signed in)
- `/login` (X, Google) → `/onboarding` (handle, prefilled from X)
  - `/onboarding`: handle (prefilled from the X username, lowercased with `_` → `-`, even if that is invalid; errors show on submit) and display name (prefilled from `users.name`, 1–80 characters). Creates the `tenants` row (`active`, `trial`). The UNIQUE indexes on `handle` and `owner_user_id` decide races: a taken handle is an inline error, an existing workspace redirects to `/`. A user with a workspace is sent from `/onboarding` to `/`; dashboard routes (`requireWorkspace`) send a user without one to `/onboarding`.
  - `/login?redirectTo=/path`: signed-out visitors to a protected page land here and return to that path after sign-in; only same-origin paths are kept (not `//host` or `/\host`). Callback failures come back as `/login?error=<code>` (`cancelled`, `bad_state`, `provider_failed`, `unavailable`, `linked_elsewhere`, `try_again`, and for X `x_api_refused`).
  - Sign-in never links accounts by email. A provider identity seen before signs in its user; a new one is linked to the signed-in user, or else gets a new user. OAuth state (state, PKCE verifier, nonce, `redirectTo`) lives in KV for 10 minutes and is deleted when the callback reads it. The start route also sets a `__Host-oauth=<state>` cookie (10 minutes, HttpOnly, SameSite=Lax) and stores who was signed in; the callback needs that cookie to equal `state` and the same signed-in user (or still nobody), else `bad_state`, and every callback response clears the cookie. A successful callback replaces the previous session.
  - Google: `/auth/google` → `/auth/google/callback`, redirect URI from the request origin. `GOOGLE_CLIENT_ID` is a var, `GOOGLE_CLIENT_SECRET` a secret; without both the Google button is disabled. Only a verified Google email is stored.
  - X: `/auth/x` → `/auth/x/callback`, OAuth 2.0 + PKCE with scopes `users.read tweet.read` and HTTP Basic client auth, then `GET /2/users/me` for id, username, name and avatar (an id that is not 1–20 digits or a username that is not 1–15 word characters is `provider_failed`; a non-https avatar URL is dropped). The access token is used once and not stored. `X_CLIENT_ID` is a var, `X_CLIENT_SECRET` a secret; without both the X button is disabled. X users have no email; the username is kept in `auth_accounts.username` and refreshed on every sign-in. A 401, 403 or 429 from X's token endpoint or `/2/users/me` (e.g. our app not enrolled for API access) shows `x_api_refused`.
- `/`: resources list, plus a setup checklist (connect Cloudflare, first resource) like Showthrough
- `/resources/:id`: BlockNote editor, gates panel, linked posts, files, publish. Post links: a creator adds a post by its URL (parsed as in §7) or removes it; a post already linked anywhere in the workspace (the UNIQUE index decides) is an inline error; deleting a resource deletes its post links first. Only the workspace's own resources; any other id is a 404. Metadata: title (1–120 characters, cleaned like a display name), summary (up to 300, empty is stored as NULL), slug (kebab-case, up to 60, unique per tenant: the UNIQUE index decides and a taken slug is an inline error), featured, and order (`sort`, 0–9999, lower first). Publish/unpublish toggles `draft` ↔ `published`; a `suspended` resource (set by an admin) cannot be published or unpublished by the creator. Delete (confirmed on the page) removes the row and its cover object. The cover image follows the avatar rules (§6.3). Content (`blocks`, BlockNote's document JSON) autosaves about 800 ms after the last change; the server checks the block shape and refuses more than 256 KB (413). Each save carries a sequence number (the client's clock in milliseconds, kept above the number stored when the page loaded and increasing within a tab); the server stores `blocks_seq` and refuses (409) a save whose number is not newer, so a late older save cannot overwrite a newer one. This is last-writer-by-clock, not conflict detection: two tabs that edit the same resource do not merge, and the one with the later clock wins. A number more than 24 hours ahead of the server's clock, or a missing one (an editor opened before this change), is refused with 400. Read-only (POST rejected with 403) unless the workspace is active.
- `/resources/:id/preview`: owner preview, linked from the editor. The resource page as visitors see it (gated blocks Locked), for any status, marked "Preview — not public", `Cache-Control: private, no-store` and `robots` `noindex`. Only the workspace's own resources; any other id is a 404.
- `/storage`: connection status, trial usage, connect or reconnect, and pasting keys (§6.1). Failures come back as `/storage?error=<code>`. POSTs need the page's own `Origin` (a missing one is refused too) and an active workspace. Nothing it returns holds the key or its secret; sent `private, no-store`.
- `/leads`: the workspace's leads, newest first, 50 per page, filterable by resource or by "Deleted resources" (leads kept after a delete, shown with the saved title). Pages are by lead id (`?before=<id>`), so new leads don't shift them. `/leads/export` streams every lead of the workspace, whatever the filter, as UTF-8 CSV with a BOM: `Email`, `Resource`, `Collected at (UTC)`. Every cell is quoted, and one starting with `=`, `+`, `-`, `@` (or their full-width forms), a tab or a line break gets a leading `'` so a spreadsheet doesn't run it as a formula; the few addresses that start that way carry the `'` too. Both stay available while the workspace is suspended and are sent `private, no-store`.
- `/stats`: the workspace's numbers (§8a) and its profile's share links, linked from the dashboard. Stays available while the workspace is suspended (without share links) and is sent `private, no-store`.
- `/settings`: profile, handle, socials. Display name 1–80 characters, bio up to 280 (empty is stored as NULL), socials as bare handles (a leading `@` is dropped; empty removes the link). A handle change re-runs the handle rules, a taken handle (UNIQUE index) is an inline error, the old handle becomes free to claim, and both handles' KV cache entries are cleared. Read-only (POST rejected with 403) while the workspace is suspended.
- `/admin/*` (only when `platform_role='admin'`, set by hand with `wrangler d1 execute`): reports, suspend or restore a workspace or resource, basic stats. Every action is written to `admin_audit`
  - The role is checked on the server in every loader and action (`requireAdmin`). Anyone else, signed out included, gets the 404 of an unknown page. An admin needs no workspace. Pages are `private, no-store`.
  - `/admin`: counts (workspaces not deleted, resources, unlocks since midnight UTC), reports of one status (open by default), newest first, 50 per page (`?before=<id>`), and the 20 latest actions. A report's details are shown as plain text. Suspending from a report marks that report `actioned`, even one dismissed before; Dismiss marks it `dismissed`; an open report about something already suspended can be marked actioned.
  - `/admin/suspended`: every suspended workspace or resource, reported or not, with Restore.
  - A change and its `admin_audit` row are one D1 transaction, under the same condition: a double submit or a second admin changes nothing, writes no row and is told so (409). Suspending applies only to an active workspace and a draft or published resource. Restoring a resource returns it to the status it was suspended from. A workspace's handle cache is cleared either way.
  - A creator cannot publish, unpublish or delete a suspended resource. Its slug cannot be changed either, so a copy cannot take the reported URL.

**`<root>`**: marketing page and sign-up CTA.

**Custom blocks for the editor:** prompt/code (copy button), file list (+ download all), video, image, steps, callout. Type names and props live in `app/lib/blocks.ts`, and `blocksSchema` checks them exactly. Every custom block has a `gated` boolean. New blocks start public, except file lists, which start gated (decided by the owner, #31). A stored file list whose flag is missing counts as gated everywhere (`isGated`). Prompt and steps keep plain text in a `text` prop (steps: one per line); callout holds rich text and a `tone` (info, tip, warning); image takes an https `url` and `alt`; video takes an https YouTube or Vimeo `url`, which the visitor renderer shows as a "Watch on YouTube/Vimeo" link rebuilt from the parsed video id (no iframe or third-party script on creator hosts, Turnstile aside (§7); no id, no block); an empty URL means none yet. A file list holds no files itself: it shows all of the resource's `ready` files, oldest first, with sizes, as plain `/d/:fileId` links. Their names, sizes, ids and number reach the page only when it shows a list to that visitor. The owner preview lists an open list's files without links. In the editor, a public file list says that anyone can download its files even if the resource has gates, and a gated one on a resource with no saved gates says that nobody can open it until a gate is added. A URL with a port or login is refused. These image and video blocks replace BlockNote's own, and its audio and file blocks are left out and refused by `blocksSchema`: uploaded files go in our file list. Before loading a document, the editor normalizes ones saved earlier: BlockNote image and video blocks keep only a URL that passes the rule (else empty), and audio and file blocks are dropped, their children taking their place. The `gated` flag is stored now and enforced from M9; the visitor renderer (`app/components/blocks/`) already omits gated blocks and their children, showing a "Locked" placeholder, unless the visitor has unlocked. It renders BlockNote's built-in blocks and ours from the JSON with no BlockNote code, skips unknown types and props that fail the shared schemas, and keeps only links to `https:`, `http:` or `mailto:` (normalized, `rel="nofollow noopener noreferrer"`, new tab); other links show as text.

## 8a. Analytics

**Creator stats: Workers Analytics Engine (server-side only)**
- Events are written by the Worker while it handles each request, so there is no analytics script on creator pages (Turnstile, §7, is the only third-party script there), no cookies, and nothing for ad blockers or in-app browsers to block.
- `writeDataPoint({ indexes: [tenantId], blobs: [event, resourceId, source, platform, postId, country], doubles: [1] })`
- Events:
  - `view` (profile, with an empty `resourceId`, or resource): a 200 page or data load. A page that loads its own data again (after an unlock, a refused post or a theme change: the `Referer` is the page itself) is not another view. Neither is the owner preview
  - `gate_step_click` (with the platform), sent from the client through our own `/api/e` endpoint: the step's link opens the platform directly
  - `unlock`: only when the cookie did not cover the resource yet
  - `download`: the redirect to a file or bundle
  - `prompt_copy` (also through `/api/e`)
  - `email_captured`: a new lead, not an address the resource already has
  - `match_success` / `match_fail` (with the post ID); a link that cannot be read or did not pass Turnstile writes neither
- **Values:** absent ones are empty strings. `source` is `x`, `ig`, `tt`, `yt` or empty; `platform` is `x`, `instagram`, `tiktok` or `youtube`: the gate's for `gate_step_click`, else the post's. A gate step on another platform than the post's has an empty `postId`. `postId` must have its platform's shape (§7). `country` is Cloudflare's two-letter code. No IP, user agent, email or typed text is stored. Known bots and link-preview crawlers (`isbot`) and HEAD requests write no event. Without the `EVENTS` binding, or when a write fails, the request is served as normal.
- **`/api/e`:** POST on creator hosts only, from the page's own `Origin`, at most 512 bytes of strict JSON: `{ event: "prompt_copy", slug }` or `{ event: "gate_step_click", slug, step }`. The server looks the published resource and the step's platform up. It answers the same empty 204 whether or not it wrote, so it says nothing about drafts or gated blocks. The page sends it with `sendBeacon` (or `fetch` with `keepalive`) and ignores failures; without JavaScript these two events are not counted.
- **Where visitors came from:** in-app browsers often strip the referrer, so the dashboard creates share links per platform (`?s=x|ig|tt|yt`). A link pasted into "paste the post link" names the exact post. The referrer is a fallback, for the request it arrives with. No cookie carries the source: `?s=`, and `?p=<source>.<post id>` (e.g. `p=ig.Cabc123`) once a pasted post matched, travel in the URL to the resource page, unlock, downloads, the report form and back, and `/api/e`. Values off the list or of the wrong shape are dropped, and `og:url` never has them.
- **Dashboard queries** use the SQL API filtered by `index1 = tenantId` and weighted by `_sample_interval`.
- **Reading** goes through `queryEvents` (`app/server/events-query.ts`): `EVENTS_DATASET` is a var per environment, `ANALYTICS_ACCOUNT_ID` and `ANALYTICS_API_TOKEN` are secrets. The API has no bound parameters, so every value goes through `sqlString` (which refuses anything but letters, digits and `_.:-`) or `sqlTime`. Missing secrets, an error or no answer within 2 seconds shows as "not available" and never breaks the page.
- **Long-term history:** a nightly cron rolls up yesterday's data into `stats_daily` in D1, because Analytics Engine keeps raw data for only about 3 months. Charts older than that come from `stats_daily`.
- **Creator dashboard shows:**
  - views → gate clicks → unlocks: resource views only (profile views are their own number), over all resources. Counts, with no rates: one visitor can click several steps, email steps send no click, and resources without gates are viewed but never unlocked
  - profile views, downloads, prompt copies
  - top resources (10, by unlocks, then views); one deleted since shows as "Deleted resource"
  - top posts (10, by unlocks), with the link from `resource_posts`, or the post id when it is not linked now
  - breakdown by source: profile views, resource views and unlocks. A visitor known only by the referrer has just the view they arrive with under their platform; their later views and unlocks are under "Other or unknown", and the page says so (#130)
  - email count, from `leads` in D1
- **`/stats` range:** the last 7, 30 (default) or 90 UTC days, today included (`?days=`). The queries (`app/server/stats.ts`) run together; each goes through `tenantEvents`, which takes a `TenantScope`, adds the tenant filter, and takes grouping, order and limit as column names and a number, not SQL. One that fails shows as not available without hiding the rest; the email count and the share links don't need Analytics Engine.
- **Share links:** `https://<handle>.<root>/?s=…` on `/stats` and `https://<handle>.<root>/r/<slug>?s=…` on a published resource's page in the dashboard, each with a copy button. Not shown while the workspace is suspended.

**Our product analytics: PostHog Cloud**
- Loaded only on `app.<root>` and the marketing site, **never on `<handle>.<root>`**.
- Key milestones are sent from the server (`posthog-node`-style capture through `fetch`, sent with `ctx.waitUntil`):
  - `signed_up`
  - `handle_claimed`
  - `cloudflare_connect_started` / `_succeeded` / `_failed` (with a reason)
  - `trial_quota_hit`
  - `resource_published`
  - `first_unlock_received`
- Used for funnels (sign-up → connected → published → first unlock), retention and session replay on the dashboard, with text inputs masked.
- The PostHog distinct ID is our `users.id`. Visitors are never identified to PostHog.

## 9. Routing and DNS
- One Worker with routes `<root>/*` and `*.<root>/*`. A proxied wildcard DNS record `*` is covered by the free Universal SSL certificate (first-level wildcard).
- The root domain comes from the `ROOT_DOMAIN` var in `wrangler.jsonc`: `localhost` locally, `watching.cv` on staging (borrowed, so swappable through config only), `zippitry.com` in production.
- Host parsing (`app/lib/site.ts`): apex → marketing; `app` → dashboard; `www` → 301 to the apex, same path; another reserved name, a multi-level subdomain or a label that isn't a valid handle → 404; anything else → handle lookup. Hosts outside the root domain (`workers.dev`, PR previews) serve marketing. `/_theme` answers on every host; `/_dev/ui` (dev and preview builds only) answers on `app.<root>` and on hosts outside the root, so PR previews keep the UI kit. `/_dev/login` (local dev only: a dev build and `ROOT_DOMAIN` `localhost`; `app.<root>` only) signs in as a named test user without a provider.
- Handles: 3–30 characters, lowercase letters, digits and inner hyphens (always a valid DNS label), and not `--` as the 3rd and 4th characters: that marks an encoded label such as punycode `xn--`, which browsers show as other, possibly look-alike, characters. X handles' underscores become hyphens at onboarding.
- Reserved handles: `www app api admin mail cdn static assets help support blog docs status dev staging`.

## 10. Security
- Session cookie: `__Host-` prefix, HttpOnly, Secure, SameSite=Lax, on `app.<root>`. The session token is stored hashed.
- Cookies on `<handle>.<root>`: only the signed unlock cookie (`zp_u`, §7) and the functional `theme` preference (§2), both first-party and HttpOnly. "Cookieless" creator pages means no tracking or analytics cookies; adding any other cookie there needs an ADR.
- Sessions last 30 days, sliding: a request refreshes the expiry (and the cookie) at most once a day. Sign-out deletes the row. Expired rows, and rows of a soft-deleted user, are deleted when next presented and by a daily cron sweep in batches of 1000 (`scheduled` in `workers/app.ts`, which logs a failure and fails the run). If D1 fails while loading the session, the error is logged and the request is served as signed out.
- CSRF: SameSite plus Origin header check on mutations. The Worker answers 403 to any request other than GET/HEAD/OPTIONS whose Origin header is present and is not the request's own origin, on every host. Never set `Referrer-Policy: no-referrer`: with it, browsers send `Origin: null` on same-origin form posts, which this check refuses.
- Secrets in Workers secrets: `STORAGE_KEK`, `COOKIE_HMAC_KEY`, OAuth client secrets, Turnstile secret, trial-bucket S3 keys (`TRIAL_R2_ACCOUNT_ID`, `TRIAL_R2_ACCESS_KEY_ID`, `TRIAL_R2_SECRET_ACCESS_KEY`), analytics reading (`ANALYTICS_ACCOUNT_ID`, `ANALYTICS_API_TOKEN`).
- Creator R2 keys are never sent to the browser; they're decrypted only inside the request that signs a URL.
- Errors are logged only through `logError` (`app/server/log.ts`): one JSON object with the event, the request id and the redacted error (no SQL values, emails, query strings or secrets). Every Worker response carries the id in `x-request-id`. Finding errors and turning them into issues: `docs/runbooks/errors.md`.
- Uploads: per-file size limit (default 2 GB), executable files blocked by default, and the content type stored for reference only.

## 11. Milestones

Small milestones on purpose (ADR-0001): each is a few PRs and ends in something testable. They are GitHub milestones `M0`–`M18`; issues inside them carry the acceptance criteria. Gates (M9) come before file storage (M12) so files are gated from the first upload.

| # | Milestone | Done when |
|---|---|---|
| M0 | Factory & environments | CI required on `main`; preview deploy per PR, staging on merge, prod on tag with approval; D1 per environment |
| M1 | App scaffold | React Router v8 app runs on Workers locally and in preview; `npm run check` (typecheck, lint, Vitest in Workers pool) passes; design tokens and fonts in place |
| M2 | Host routing | apex / `app` / `<handle>` hosts route to the right app sections locally (`*.localhost`) and in preview; reserved handles rejected |
| M3 | Data & tenancy layer | Drizzle schema for users, auth_accounts, sessions, tenants; migrations apply in CI; `TenantScope` + scoped repo + lint test that fails on raw tenant-table access |
| M4 | Creator sign-in | Google and X sign-in via `oauth4webapi`; D1 sessions; sign-out; protected `app.` routes |
| M5 | Onboarding & profile | Claim a handle (prefilled from X); edit name, bio, socials; avatar upload to our R2 served via `/_img` |
| M6 | Resources (text) | Create, edit metadata, slug, draft/publish, delete; resources list in the dashboard |
| M7 | Block editor | BlockNote with custom blocks (prompt, steps, callout, video, image, file list placeholder); JSON saved; our own read-only renderer |
| M8 | Public pages | `<handle>.<root>` profile and `/r/:slug` render server-side in the Shara-like design with correct OG/X card meta |
| M9 | Unlock core & honor gates | Gate editor; numbered gate modal; honor gates for X, IG, TikTok, YouTube; signed `zp_u` cookie; gated blocks never rendered before unlock |
| M10 | Email gate & leads | Email gate with Turnstile; `leads` table; leads page with CSV export |
| M11 | Post links & matching | Creators attach post links; "paste the post link" box matches X/IG/TikTok/YouTube URLs; suggestion on no match |
| M12 | Trial storage | Presigned uploads to our trial bucket with 50 MB quota; file list block; gated `/d/:fileId` downloads; browser-built "download all" zip |
| M13 | Connect Cloudflare | Spike confirms OAuth scopes (or picks fallback, recorded as an ADR); bucket + CORS + bucket-scoped keys created; secrets encrypted; probe passes; OAuth token discarded |
| M14 | BYO storage operations | Uploads/downloads use the creator's bucket; trial files migrate via Queue; daily health check with reconnect banner |
| M15 | Creator analytics | Analytics Engine events, dashboard funnel/top resources/top posts, share links per platform (`?s=`), nightly rollup into `stats_daily` |
| M16 | Product analytics | PostHog on `app.` and marketing only; server-side milestone events; onboarding funnel visible |
| M17 | Admin & reports | Report form; admin reports list; suspend/restore workspace and resource; `admin_audit` |
| M18 | Hardening & launch | Rate limiting, security review, error monitoring, production domain and OAuth apps, launch checklist |

## 12. Open items

1. **Root domain.** It's needed before the OAuth clients can be registered: their redirect URLs and the Cloudflare OAuth domain verification depend on it. Local development uses `*.localhost`.
2. ~~Avatars and covers on our R2~~ — **decided:** host them ourselves (≤ 1 MB each) for stable link-preview URLs.
3. ~~Cloudflare OAuth scopes~~ — **decided:** OAuth can create one-bucket keys; pasting keys is the way out (ADR-0002).
4. **X API tier.** Make sure Sign in with X (`users.read`) works on our X developer plan.
## 13. Accounts the owner must set up
- The domain, added as a zone on our Cloudflare account
- Cloudflare: Workers Paid plan, D1, R2 (trial bucket), one Turnstile widget per environment whose hostname is that root domain (it covers every subdomain), OAuth client (domain verified)
- For each environment, the Cloudflare OAuth client's redirect URL `https://app.<root>/auth/cloudflare/callback` and its id as `CLOUDFLARE_CLIENT_ID` in `wrangler.jsonc`; its secret, if it has one, as the Workers secret `CLOUDFLARE_CLIENT_SECRET` (token auth method `client_secret_basic`)
- Workers secret `STORAGE_KEK` on staging and production: `openssl rand -base64 32`, different per environment. Losing it makes every connected creator reconnect.
- X developer app (OAuth 2.0, PKCE)
- Google Cloud project: OAuth client for creator sign-in only (basic scopes, no YouTube API)
- PostHog Cloud project (pick the US or EU region): project API key
- Workers secret `COOKIE_HMAC_KEY` on staging and production: at least 32 random bytes (e.g. `openssl rand -base64 32`), different per environment. Rotating it locks out every visitor's unlocks.
- Turnstile keys on staging and production: the widget's site key as `TURNSTILE_SITE_KEY` in that environment's `vars` in `wrangler.jsonc`, its secret key as the Workers secret `TURNSTILE_SECRET_KEY`. Until both exist, resources with an email gate stay locked.
- Workers secrets `ANALYTICS_ACCOUNT_ID` (our Cloudflare account ID) and `ANALYTICS_API_TOKEN` (an API token with only Account Analytics: Read) on staging and production. Until both exist, event counts show as not available.
- The admin role: `UPDATE users SET platform_role = 'admin' WHERE id = '<user id>'` with `wrangler d1 execute`, after that person signed in once.
