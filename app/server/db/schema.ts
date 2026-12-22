// D1 schema (SPEC §5) and the Zod schemas derived from it (ADR-0003).
// Row types: `typeof users.$inferSelect` / `$inferInsert`. Never write row interfaces by hand.
import { sql } from "drizzle-orm";
import {
  type AnySQLiteColumn,
  check,
  foreignKey,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";
import { createInsertSchema, createUpdateSchema } from "drizzle-zod";
import { z } from "zod";

import {
  BLOCKS_MAX_DEPTH,
  CUSTOM_BLOCK_PROP_SCHEMAS,
  INLINE_CONTENT_BLOCKS,
  isCustomBlockType,
  REMOVED_BLOCK_TYPES,
} from "../../lib/blocks";
import { isValidHandle } from "../../lib/handle";
import { cleanDisplayName } from "../../lib/profile";
import { REPORT_DETAILS_MAX } from "../../lib/report";
import { SLUG_MAX, SLUG_PATTERN } from "../../lib/slug";
import { uuidv7 } from "./ids";

// Enum values, defined once: columns, Zod schemas and UI all import these arrays.
export const AUTH_PROVIDERS = ["x", "google"] as const;
export const PLATFORM_ROLES = ["admin"] as const;
export const TENANT_STATUSES = ["active", "suspended", "deleted"] as const;
export const STORAGE_MODES = ["trial", "byo"] as const;
export const SOCIAL_PLATFORMS = ["x", "instagram", "tiktok", "youtube"] as const;
export type SocialPlatform = (typeof SOCIAL_PLATFORMS)[number];
export const RESOURCE_STATUSES = ["draft", "published", "suspended"] as const;
export type ResourceStatus = (typeof RESOURCE_STATUSES)[number];
export const STORAGE_CONN_STATUSES = ["ok", "broken", "migrating"] as const;
// The statuses an admin can suspend, and a restore returns to.
export const SUSPENDABLE_RESOURCE_STATUSES = [
  "draft",
  "published",
] as const satisfies readonly ResourceStatus[];
export const FILE_LOCATIONS = ["trial", "byo"] as const;
export type FileLocation = (typeof FILE_LOCATIONS)[number];
export const FILE_KINDS = ["file", "bundle", "media"] as const;
export const FILE_STATUSES = ["uploading", "ready", "migrating"] as const;
export const REPORT_REASONS = [
  "spam",
  "malware",
  "copyright",
  "sexual",
  "harassment",
  "illegal",
  "other",
] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];
export const REPORT_STATUSES = ["open", "actioned", "dismissed"] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];
// `dismiss` and `mark_actioned` close a report; the others change a workspace or a resource.
export const AUDIT_ACTIONS = ["suspend", "restore", "dismiss", "mark_actioned"] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];
export const AUDIT_TARGETS = ["tenant", "resource", "report"] as const;
export type AuditTarget = (typeof AUDIT_TARGETS)[number];

// A CHECK that the column holds one of an `as const` array's values. The values are our own
// literals, inlined (quotes doubled) because CHECK constraints cannot take bound parameters. NULL passes a
// CHECK, so nullable enum columns still accept NULL.
export const oneOf = (column: AnySQLiteColumn, values: readonly string[]) =>
  sql`${column} in (${sql.raw(values.map((v) => `'${v.replaceAll("'", "''")}'`).join(", "))})`;
// Epoch ms, so raw inserts that skip the ORM still get a timestamp.
const nowMs = sql`(cast(unixepoch('subsec') * 1000 as integer))`;

const id = () =>
  text("id")
    .primaryKey()
    .$defaultFn(() => uuidv7());
const createdAt = () => integer("created_at", { mode: "timestamp_ms" }).notNull().default(nowMs);
// Soft delete: set together on a user and their auth_accounts; unique indexes skip deleted rows.
const deletedAt = () => integer("deleted_at", { mode: "timestamp_ms" });
const notDeleted = sql`deleted_at is null`;

export const users = sqliteTable(
  "users",
  {
    id: id(),
    email: text("email"),
    name: text("name"),
    avatarUrl: text("avatar_url"),
    platformRole: text("platform_role", { enum: PLATFORM_ROLES }),
    createdAt: createdAt(),
    deletedAt: deletedAt(),
  },
  // X sign-in often has no email, so it is nullable; SQLite lets NULLs repeat under UNIQUE.
  (t) => [
    uniqueIndex("users_email_unique").on(t.email).where(notDeleted),
    check("users_platform_role", oneOf(t.platformRole, PLATFORM_ROLES)),
  ],
);

export const authAccounts = sqliteTable(
  "auth_accounts",
  {
    id: id(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    provider: text("provider", { enum: AUTH_PROVIDERS }).notNull(),
    providerUserId: text("provider_user_id").notNull(),
    // X username; Google has none.
    username: text("username"),
    createdAt: createdAt(),
    deletedAt: deletedAt(),
  },
  (t) => [
    uniqueIndex("auth_accounts_provider_user_unique")
      .on(t.provider, t.providerUserId)
      .where(notDeleted),
    index("auth_accounts_user_id_idx").on(t.userId),
    check("auth_accounts_provider", oneOf(t.provider, AUTH_PROVIDERS)),
  ],
);

export const sessions = sqliteTable(
  "sessions",
  {
    // Hash of the session token; the token itself is never stored.
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("sessions_user_id_idx").on(t.userId),
    index("sessions_expires_at_idx").on(t.expiresAt),
  ],
);

// Bare handles without "@", per each platform's username rules.
// Instagram and TikTok: no leading, trailing or doubled dots.
const SOCIAL_HANDLE_PATTERNS = {
  x: /^[A-Za-z0-9_]{1,15}$/,
  instagram: /^(?!\.)(?!.*\.\.)[A-Za-z0-9._]{1,30}(?<!\.)$/,
  tiktok: /^(?!\.)(?!.*\.\.)[A-Za-z0-9._]{2,24}(?<!\.)$/,
  youtube: /^[A-Za-z0-9._-]{3,30}$/,
} satisfies Record<SocialPlatform, RegExp>;

// Shown under a handle that does not match its platform's pattern.
export const SOCIAL_HANDLE_MESSAGES = {
  x: "Use 1 to 15 letters, digits or underscores.",
  instagram:
    "Use 1 to 30 letters, digits, periods or underscores, with no period at the start or end and no two in a row.",
  tiktok:
    "Use 2 to 24 letters, digits, periods or underscores, with no period at the start or end and no two in a row.",
  youtube: "Use 3 to 30 letters, digits, periods, hyphens or underscores.",
} satisfies Record<SocialPlatform, string>;

const socialHandle = (platform: SocialPlatform) =>
  z.string().regex(SOCIAL_HANDLE_PATTERNS[platform], SOCIAL_HANDLE_MESSAGES[platform]);

export const socialsSchema = z.strictObject({
  x: socialHandle("x").optional(),
  instagram: socialHandle("instagram").optional(),
  tiktok: socialHandle("tiktok").optional(),
  youtube: socialHandle("youtube").optional(),
});
export type Socials = z.infer<typeof socialsSchema>;

export const tenants = sqliteTable(
  "tenants",
  {
    id: id(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .unique()
      .references(() => users.id),
    // Stored lowercase; deleted tenants keep their handle, so it is never reused.
    handle: text("handle").notNull().unique(),
    displayName: text("display_name").notNull(),
    bio: text("bio"),
    avatarKey: text("avatar_key"),
    socials: text("socials", { mode: "json" }).$type<Socials>().notNull().default({}),
    status: text("status", { enum: TENANT_STATUSES }).notNull().default("active"),
    storageMode: text("storage_mode", { enum: STORAGE_MODES }).notNull().default("trial"),
    trialBytesUsed: integer("trial_bytes_used").notNull().default(0),
    // When a visitor first unlocked any of its resources: sends first_unlock_received once (§8a).
    firstUnlockAt: integer("first_unlock_at", { mode: "timestamp_ms" }),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(nowMs)
      .$onUpdateFn(() => new Date()),
  },
  (t) => [
    // The handle format from app/lib/handle.ts, in GLOB (D1 has no REGEXP): 3-30 chars of
    // lowercase letters, digits and hyphens, starting and ending with a letter or digit, no NUL
    // (GLOB and length() stop at one) and no `--` as the 3rd and 4th characters (`xn--`).
    // Reserved names stay a code-level rule.
    check(
      "tenants_handle_format",
      sql`length(${t.handle}) between 3 and 30 and ${t.handle} not glob '*[^a-z0-9-]*' and ${t.handle} glob '[a-z0-9]*[a-z0-9]' and instr(${t.handle}, char(0)) = 0 and substr(${t.handle}, 3, 2) <> '--'`,
    ),
    check("tenants_status", oneOf(t.status, TENANT_STATUSES)),
    check("tenants_storage_mode", oneOf(t.storageMode, STORAGE_MODES)),
  ],
);

// A handle a workspace renamed away from, kept for it until `expires_at` (SPEC §8), so nobody else can
// take over its old links. Past that the row means nothing; the next claim of the handle removes it.
export const handleHolds = sqliteTable(
  "handle_holds",
  {
    handle: text("handle").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("handle_holds_tenant_idx").on(t.tenantId)],
);

// A workspace's own R2 bucket (SPEC §6.1). The secret key is stored only encrypted
// (app/server/storage-crypto.ts); `key_version` names the master key that encrypted it.
export const storageConns = sqliteTable(
  "storage_conns",
  {
    tenantId: text("tenant_id")
      .primaryKey()
      .references(() => tenants.id),
    cfAccountId: text("cf_account_id").notNull(),
    bucket: text("bucket").notNull(),
    accessKeyId: text("access_key_id").notNull(),
    secretCt: text("secret_ct").notNull(),
    secretIv: text("secret_iv").notNull(),
    keyVersion: integer("key_version").notNull(),
    status: text("status", { enum: STORAGE_CONN_STATUSES }).notNull().default("ok"),
    lastCheckedAt: integer("last_checked_at", { mode: "timestamp_ms" }),
    lastError: text("last_error"),
  },
  (t) => [check("storage_conns_status", oneOf(t.status, STORAGE_CONN_STATUSES))],
);

// SPEC §5 `blocks`: BlockNote's document JSON (`editor.document`). The outer block shape is
// checked strictly; inline and table content only need a `type`, since custom blocks add kinds.
export const BLOCKS_MAX_BYTES = 256 * 1024;
export type Block = {
  id: string;
  type: string;
  props: Record<string, string | number | boolean>;
  content?: { type: string; [key: string]: unknown }[] | { type: string; [key: string]: unknown };
  children: Block[];
};
const typeName = z.string().regex(/^[A-Za-z][A-Za-z0-9]{0,49}$/);
const blockContent = z.union([
  z.array(z.looseObject({ type: typeName })),
  z.looseObject({ type: z.literal("tableContent") }),
]);
// Built bottom-up rather than with z.lazy, so the deepest level allows no children.
let blockSchema: z.ZodType<Block> = z.never();
for (let depth = BLOCKS_MAX_DEPTH; depth > 0; depth--) {
  blockSchema = z
    .strictObject({
      id: z.string().min(1).max(64),
      type: typeName,
      props: z.record(z.string().max(64), z.union([z.string(), z.number(), z.boolean()])),
      content: blockContent.optional(),
      children: z.array(blockSchema),
    })
    // Our custom blocks (app/lib/blocks.ts) have exact props: visitors see their URLs.
    .superRefine((block, ctx) => {
      if (REMOVED_BLOCK_TYPES.includes(block.type)) {
        ctx.addIssue({ code: "custom", message: "This block is not available.", path: ["type"] });
      }
      if (!isCustomBlockType(block.type)) return;
      const props = CUSTOM_BLOCK_PROP_SCHEMAS[block.type].safeParse(block.props);
      for (const issue of props.error?.issues ?? []) {
        ctx.addIssue({ code: "custom", message: issue.message, path: ["props", ...issue.path] });
      }
      const inline = INLINE_CONTENT_BLOCKS.includes(block.type);
      if (inline ? !Array.isArray(block.content) : block.content !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: "Wrong content for this block.",
          path: ["content"],
        });
      }
    });
}
const utf8Bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
export const blocksSchema = z
  .array(blockSchema)
  .refine((blocks) => utf8Bytes(blocks) <= BLOCKS_MAX_BYTES, "Content is larger than 256 KB.");
export type Blocks = Block[];

// SPEC §5 `gates`: all must pass, in order. Social gates are honor gates (SPEC §7).
const followByHandle = <P extends "x" | "instagram" | "tiktok">(platform: P) =>
  z.strictObject({
    type: z.literal("follow"),
    platform: z.literal(platform),
    handle: socialHandle(platform),
  });
// The hosts a liked post's URL may be on, per platform (subdomains such as www. included).
export const LIKE_HOSTS = {
  x: ["x.com", "twitter.com"],
  instagram: ["instagram.com"],
  tiktok: ["tiktok.com"],
  youtube: ["youtube.com", "youtu.be"],
} satisfies Record<SocialPlatform, string[]>;
const onHost = (url: string, hosts: readonly string[]) => {
  const u = URL.parse(url);
  // An unparsable URL already failed z.url, so it gets no second message.
  if (!u) return true;
  // A port or userinfo has no place in a post link and can disguise the real host.
  if (u.port || u.username || u.password) return false;
  return hosts.some((host) => u.hostname === host || u.hostname.endsWith(`.${host}`));
};
const likeOn = <P extends SocialPlatform>(platform: P) =>
  z.strictObject({
    type: z.literal("like"),
    platform: z.literal(platform),
    url: z
      .url({ protocol: /^https$/, error: "Enter the post's https:// link." })
      .refine((url) => onHost(url, LIKE_HOSTS[platform]), {
        error: `Use a link on ${LIKE_HOSTS[platform].join(" or ")}.`,
      }),
  });
// One schema per gate kind (`type:platform`, or `email`), so an editor knows each kind's fields.
export const GATE_SCHEMAS = {
  "follow:x": followByHandle("x"),
  "follow:instagram": followByHandle("instagram"),
  "follow:tiktok": followByHandle("tiktok"),
  "follow:youtube": z.strictObject({
    type: z.literal("follow"),
    platform: z.literal("youtube"),
    channelId: z
      .string()
      .regex(
        /^UC[A-Za-z0-9_-]{22}$/,
        "Use the channel ID: UC followed by 22 letters, digits, hyphens or underscores.",
      ),
  }),
  "like:x": likeOn("x"),
  "like:instagram": likeOn("instagram"),
  "like:tiktok": likeOn("tiktok"),
  "like:youtube": likeOn("youtube"),
  email: z.strictObject({ type: z.literal("email") }),
};
export type GateKind = keyof typeof GATE_SCHEMAS;
export const gateSchema = z.union([
  GATE_SCHEMAS["follow:x"],
  GATE_SCHEMAS["follow:instagram"],
  GATE_SCHEMAS["follow:tiktok"],
  GATE_SCHEMAS["follow:youtube"],
  GATE_SCHEMAS["like:x"],
  GATE_SCHEMAS["like:instagram"],
  GATE_SCHEMAS["like:tiktok"],
  GATE_SCHEMAS["like:youtube"],
  GATE_SCHEMAS.email,
]);
export const GATES_MAX = 10;
export const gatesSchema = z.array(gateSchema).max(GATES_MAX);
export type Gate = z.infer<typeof gateSchema>;

export const RESOURCE_TITLE_MAX = 120;

export const resources = sqliteTable(
  "resources",
  {
    id: id(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    // Unique within the tenant; the public URL is `<handle>.<root>/r/<slug>`.
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    summary: text("summary"),
    coverKey: text("cover_key"),
    status: text("status", { enum: RESOURCE_STATUSES }).notNull().default("draft"),
    // The status an admin's suspension replaced, for the restore; NULL unless suspended.
    suspendedFrom: text("suspended_from", { enum: SUSPENDABLE_RESOURCE_STATUSES }),
    blocks: text("blocks", { mode: "json" }).$type<Blocks>().notNull().default([]),
    // The sequence number of the autosave that stored `blocks`; an older save is refused.
    blocksSeq: integer("blocks_seq").notNull().default(0),
    gates: text("gates", { mode: "json" }).$type<Gate[]>().notNull().default([]),
    featured: integer("featured", { mode: "boolean" }).notNull().default(false),
    sort: integer("sort").notNull().default(0),
    createdAt: createdAt(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(nowMs)
      .$onUpdateFn(() => new Date()),
  },
  // The unique index leads with tenant_id, so it is also the tenant_id index.
  (t) => [
    uniqueIndex("resources_tenant_slug_unique").on(t.tenantId, t.slug),
    // What the child tables' foreign keys point at (ofResource).
    uniqueIndex("resources_tenant_id_unique").on(t.tenantId, t.id),
    check("resources_status", oneOf(t.status, RESOURCE_STATUSES)),
    check("resources_suspended_from", oneOf(t.suspendedFrom, SUSPENDABLE_RESOURCE_STATUSES)),
  ],
);

// A child row's resource must be its own tenant's: the database refuses another tenant's, even if a
// caller forgot to check (SPEC §4). A NULL resource_id is not checked.
const ofResource = (t: { tenantId: AnySQLiteColumn; resourceId: AnySQLiteColumn }) =>
  foreignKey({
    columns: [t.tenantId, t.resourceId],
    foreignColumns: [resources.tenantId, resources.id],
  });

// What we know about a linked post, filled in later by a preview fetch; unused until then.
export const postPreviewSchema = z.object({
  title: z.string().max(300).optional(),
  thumbnailUrl: z.url().max(2048).optional(),
});
export type PostPreview = z.infer<typeof postPreviewSchema>;

export const resourcePosts = sqliteTable(
  "resource_posts",
  {
    id: id(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    resourceId: text("resource_id").notNull(),
    platform: text("platform", { enum: SOCIAL_PLATFORMS }).notNull(),
    postId: text("post_id").notNull(),
    // The canonical URL (app/lib/post-url.ts), not the text the creator pasted.
    url: text("url").notNull(),
    preview: text("preview", { mode: "json" }).$type<PostPreview>(),
    createdAt: createdAt(),
  },
  // One post links to one resource per workspace; the index leads with tenant_id, and the
  // resource_id index serves the editor's list.
  (t) => [
    ofResource(t),
    uniqueIndex("resource_posts_tenant_platform_post_unique").on(t.tenantId, t.platform, t.postId),
    index("resource_posts_resource_idx").on(t.resourceId),
    check("resource_posts_platform", oneOf(t.platform, SOCIAL_PLATFORMS)),
  ],
);

// A resource's files (SPEC §5, §6). The bytes live in R2 under `object_key`, never in D1; a row is
// `uploading` from the presigned PUT until a HEAD confirms the object (SPEC §6.2).
export const FILE_NAME_MAX = 200;
export const files = sqliteTable(
  "files",
  {
    id: id(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    resourceId: text("resource_id").notNull(),
    location: text("location", { enum: FILE_LOCATIONS }).notNull().default("trial"),
    objectKey: text("object_key").notNull(),
    name: text("name").notNull(),
    // Bytes: the declared size while uploading, the size R2 reports once ready.
    size: integer("size").notNull(),
    // As the browser declared it; for reference only (SPEC §10).
    mime: text("mime").notNull(),
    kind: text("kind", { enum: FILE_KINDS }).notNull().default("file"),
    status: text("status", { enum: FILE_STATUSES }).notNull().default("uploading"),
    // R2's id of a multipart upload (SPEC §6.3), to join or abort it; NULL for a single PUT.
    uploadId: text("upload_id"),
    createdAt: createdAt(),
    // When moving it to the creator's bucket found its trial object missing (SPEC §6.4): it is not
    // tried again, and the storage page counts it as not moved.
    missingAt: integer("missing_at", { mode: "timestamp_ms" }),
    // An uploaded image (`media`) whose resource's saved blocks stopped using it: deleted 3 hours
    // later unless a save uses it again (SPEC §6.3). NULL while used.
    unusedSince: integer("unused_since", { mode: "timestamp_ms" }),
  },
  // The index leads with tenant_id, so it is also the tenant_id index.
  (t) => [
    ofResource(t),
    index("files_tenant_resource_idx").on(t.tenantId, t.resourceId),
    check("files_location", oneOf(t.location, FILE_LOCATIONS)),
    check("files_kind", oneOf(t.kind, FILE_KINDS)),
    check("files_status", oneOf(t.status, FILE_STATUSES)),
  ],
);

// Objects to delete once their presigned PUT can no longer write them (SPEC §6.2). A trial file's
// `size` stays counted in `tenants.trial_bytes_used` until then. No resource_id, so a row outlives
// its resource; `id` is the removed file's id, so a file is queued once.
export const fileDeletions = sqliteTable(
  "file_deletions",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    location: text("location", { enum: FILE_LOCATIONS }).notNull().default("trial"),
    objectKey: text("object_key").notNull(),
    uploadId: text("upload_id"),
    size: integer("size").notNull(),
    deleteAfter: integer("delete_after", { mode: "timestamp_ms" }).notNull(),
    // How often the creator's bucket failed to delete it; after some tries we give up.
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => [
    index("file_deletions_tenant_due_idx").on(t.tenantId, t.deleteAfter),
    index("file_deletions_due_idx").on(t.deleteAfter),
    check("file_deletions_location", oneOf(t.location, FILE_LOCATIONS)),
  ],
);

// Emails given at a resource's email gate: personal data, never logged. Unverified (SPEC §7).
// They outlive their resource: deleting it clears `resourceId` and saves its title.
export const leads = sqliteTable(
  "leads",
  {
    id: id(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    // NULL once the resource is deleted; `resourceTitle` is NULL until then.
    resourceId: text("resource_id"),
    resourceTitle: text("resource_title"),
    email: text("email").notNull(),
    createdAt: createdAt(),
  },
  // The unique index leads with tenant_id, and NULLs repeat in it, so deleted resources may share
  // an email. The resource_id index serves the foreign key when a
  // resource is deleted.
  (t) => [
    ofResource(t),
    uniqueIndex("leads_tenant_resource_email_unique").on(t.tenantId, t.resourceId, t.email),
    index("leads_resource_idx").on(t.resourceId),
    // Serves the leads page and the export, which read a workspace's leads by id.
    index("leads_tenant_id_idx").on(t.tenantId, t.id),
    check("leads_origin", sql`(${t.resourceId} is null) <> (${t.resourceTitle} is null)`),
  ],
);

// Visitors' abuse reports, for admins only (SPEC §7). Nothing about the reporter is stored. Like
// leads they outlive their resource, so deleting it does not hide what was reported.
export const reports = sqliteTable(
  "reports",
  {
    id: id(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id),
    // Both NULL when the whole page was reported. Deleting the resource clears `resourceId` and
    // saves its title.
    resourceId: text("resource_id"),
    resourceTitle: text("resource_title"),
    reason: text("reason", { enum: REPORT_REASONS }).notNull(),
    details: text("details"),
    status: text("status", { enum: REPORT_STATUSES }).notNull().default("open"),
    createdAt: createdAt(),
  },
  // The admin list reads every workspace's reports by status, newest first (ids are UUIDv7). The
  // resource_id index serves the foreign key when a resource is deleted.
  (t) => [
    ofResource(t),
    index("reports_status_id_idx").on(t.status, t.id),
    index("reports_tenant_idx").on(t.tenantId),
    index("reports_resource_idx").on(t.resourceId),
    check("reports_resource", sql`${t.resourceId} is null or ${t.resourceTitle} is null`),
    check("reports_reason", oneOf(t.reason, REPORT_REASONS)),
    check("reports_status", oneOf(t.status, REPORT_STATUSES)),
  ],
);

// What admins did (SPEC §8 `/admin`), never changed or deleted. Written only together with the change
// itself, by app/server/repo/admin.ts. `target_id` has no foreign key: it names one of three tables,
// and a row outlives its target.
export const adminAudit = sqliteTable(
  "admin_audit",
  {
    id: id(),
    adminUserId: text("admin_user_id")
      .notNull()
      .references(() => users.id),
    action: text("action", { enum: AUDIT_ACTIONS }).notNull(),
    targetType: text("target_type", { enum: AUDIT_TARGETS }).notNull(),
    targetId: text("target_id").notNull(),
    note: text("note"),
    createdAt: createdAt(),
  },
  (t) => [
    check("admin_audit_action", oneOf(t.action, AUDIT_ACTIONS)),
    check("admin_audit_target_type", oneOf(t.targetType, AUDIT_TARGETS)),
  ],
);

// The `?s=` values events are counted under (SPEC §8a); empty when no source is known.
export const STAT_SOURCES = ["", "x", "ig", "tt", "yt"] as const;

// One UTC day of a workspace's events, per resource and source (SPEC §5, §8a), rolled up each night
// from Analytics Engine, which keeps raw events for about 3 months. `resource_id` is empty for
// profile views. Neither id has a foreign key: the numbers outlive the resource, and one event of an
// unknown tenant (a reset staging D1 shares its dataset) would otherwise fail the whole night.
export const statsDaily = sqliteTable(
  "stats_daily",
  {
    tenantId: text("tenant_id").notNull(),
    resourceId: text("resource_id").notNull(),
    // YYYY-MM-DD, in UTC.
    day: text("day").notNull(),
    source: text("source", { enum: STAT_SOURCES }).notNull(),
    views: integer("views").notNull(),
    gateClicks: integer("gate_clicks").notNull(),
    unlocks: integer("unlocks").notNull(),
    downloads: integer("downloads").notNull(),
    promptCopies: integer("prompt_copies").notNull(),
    emails: integer("emails").notNull(),
  },
  // The dashboard reads one workspace's days, which the primary key's order serves. The day index
  // serves the rollup, which replaces whole days.
  (t) => [
    primaryKey({ columns: [t.tenantId, t.resourceId, t.day, t.source] }),
    index("stats_daily_day_idx").on(t.day),
    check("stats_daily_source", oneOf(t.source, STAT_SOURCES)),
    check("stats_daily_day", sql`${t.day} glob '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'`),
  ],
);

// Write schemas (ADR-0003), for the repo layer. They accept every column, including
// id, platformRole, status and deletedAt, so never parse a request body with them directly:
// .pick the fields a form or API may set.
// Overrides are whole Zod schemas, which replace the column's optionality too.
// Emails and handles are stored trimmed and lowercase, so uniqueness ignores case.
const email = z.string().trim().toLowerCase().pipe(z.email()).nullable().optional();
const handle = z.string().trim().toLowerCase().refine(isValidHandle, "Invalid handle");
const trialBytesUsed = z.number().int().nonnegative().optional();
const tenantOverrides = { handle, socials: socialsSchema.optional(), trialBytesUsed };

export const userInsertSchema = createInsertSchema(users, { email });
export const userUpdateSchema = createUpdateSchema(users, { email });
export const authAccountInsertSchema = createInsertSchema(authAccounts);
export const authAccountUpdateSchema = createUpdateSchema(authAccounts);
export const sessionInsertSchema = createInsertSchema(sessions);
export const sessionUpdateSchema = createUpdateSchema(sessions);
export const tenantInsertSchema = createInsertSchema(tenants, tenantOverrides);
export const tenantUpdateSchema = createUpdateSchema(tenants, {
  ...tenantOverrides,
  handle: handle.optional(),
});
// Both become part of the S3 endpoint's hostname and path, so nothing else may get through.
export const cfAccountIdSchema = z.string().regex(/^[0-9a-f]{32}$/);
export const bucketNameSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
// An R2 access key ID is the API token's id, and its secret the SHA-256 of the token's value.
export const accessKeyIdSchema = z.string().regex(/^[0-9a-f]{32}$/);
export const secretAccessKeySchema = z.string().regex(/^[0-9a-f]{64}$/);
export const storageConnInsertSchema = createInsertSchema(storageConns, {
  cfAccountId: cfAccountIdSchema,
  bucket: bucketNameSchema,
  accessKeyId: accessKeyIdSchema,
});
export const storageConnUpdateSchema = createUpdateSchema(storageConns, {
  cfAccountId: cfAccountIdSchema.optional(),
  bucket: bucketNameSchema.optional(),
  accessKeyId: accessKeyIdSchema.optional(),
});
// Titles are cleaned like display names: invisible characters removed, then trimmed.
const resourceTitle = z
  .string()
  .transform(cleanDisplayName)
  .pipe(z.string().min(1).max(RESOURCE_TITLE_MAX));
const slug = z.string().regex(SLUG_PATTERN).max(SLUG_MAX);
const resourceOverrides = { blocks: blocksSchema.optional(), gates: gatesSchema.optional() };
export const resourceInsertSchema = createInsertSchema(resources, {
  ...resourceOverrides,
  title: resourceTitle,
  slug,
});
export const resourceUpdateSchema = createUpdateSchema(resources, {
  ...resourceOverrides,
  title: resourceTitle.optional(),
  slug: slug.optional(),
});
export const resourcePostInsertSchema = createInsertSchema(resourcePosts, {
  preview: postPreviewSchema.nullable().optional(),
});
export const resourcePostUpdateSchema = createUpdateSchema(resourcePosts, {
  preview: postPreviewSchema.nullable().optional(),
});
const fileOverrides = {
  name: z.string().min(1).max(FILE_NAME_MAX),
  size: z.number().int().nonnegative(),
};
export const fileInsertSchema = createInsertSchema(files, fileOverrides);
export const fileUpdateSchema = createUpdateSchema(files, {
  name: fileOverrides.name.optional(),
  size: fileOverrides.size.optional(),
});
// Format only: nobody checks that the address exists or is the visitor's. 254 is SMTP's limit.
export const leadEmailSchema = z.string().trim().toLowerCase().max(254).pipe(z.email());
export const leadInsertSchema = createInsertSchema(leads, { email: leadEmailSchema });
export const leadUpdateSchema = createUpdateSchema(leads, { email: leadEmailSchema.optional() });
export const reportReasonSchema = z.enum(REPORT_REASONS);
// Forms send line breaks as CRLF; the browser's maxLength counts each as one character.
export const reportDetailsSchema = z
  .string()
  .transform((value) => value.replaceAll("\r\n", "\n").trim())
  .pipe(z.string().max(REPORT_DETAILS_MAX));
const details = reportDetailsSchema.nullable().optional();
export const reportInsertSchema = createInsertSchema(reports, { details });
export const reportUpdateSchema = createUpdateSchema(reports, { details });
const statCount = z.number().int().nonnegative();
const statOverrides = {
  views: statCount,
  gateClicks: statCount,
  unlocks: statCount,
  downloads: statCount,
  promptCopies: statCount,
  emails: statCount,
};
export const statsDailyInsertSchema = createInsertSchema(statsDaily, statOverrides);
export const statsDailyUpdateSchema = createUpdateSchema(statsDaily, {
  views: statCount.optional(),
  gateClicks: statCount.optional(),
  unlocks: statCount.optional(),
  downloads: statCount.optional(),
  promptCopies: statCount.optional(),
  emails: statCount.optional(),
});
