-- Edited by hand (SPEC §5): D1 ignores foreign_keys=OFF, so the checks are deferred, and the index the
-- new foreign keys point at comes before the rows are copied.
PRAGMA defer_foreign_keys = on;--> statement-breakpoint
CREATE UNIQUE INDEX `resources_tenant_id_unique` ON `resources` (`tenant_id`,`id`);--> statement-breakpoint
CREATE TABLE `__new_files` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`resource_id` text NOT NULL,
	`location` text DEFAULT 'trial' NOT NULL,
	`object_key` text NOT NULL,
	`name` text NOT NULL,
	`size` integer NOT NULL,
	`mime` text NOT NULL,
	`kind` text DEFAULT 'file' NOT NULL,
	`status` text DEFAULT 'uploading' NOT NULL,
	`upload_id` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`missing_at` integer,
	`unused_since` integer,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`tenant_id`,`resource_id`) REFERENCES `resources`(`tenant_id`,`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "files_location" CHECK("__new_files"."location" in ('trial', 'byo')),
	CONSTRAINT "files_kind" CHECK("__new_files"."kind" in ('file', 'bundle', 'media')),
	CONSTRAINT "files_status" CHECK("__new_files"."status" in ('uploading', 'ready', 'migrating'))
);
--> statement-breakpoint
INSERT INTO `__new_files`("id", "tenant_id", "resource_id", "location", "object_key", "name", "size", "mime", "kind", "status", "upload_id", "created_at", "missing_at", "unused_since") SELECT "id", "tenant_id", "resource_id", "location", "object_key", "name", "size", "mime", "kind", "status", "upload_id", "created_at", "missing_at", "unused_since" FROM `files`;--> statement-breakpoint
DROP TABLE `files`;--> statement-breakpoint
ALTER TABLE `__new_files` RENAME TO `files`;--> statement-breakpoint
CREATE INDEX `files_tenant_resource_idx` ON `files` (`tenant_id`,`resource_id`);--> statement-breakpoint
CREATE TABLE `__new_leads` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`resource_id` text,
	`resource_title` text,
	`email` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`tenant_id`,`resource_id`) REFERENCES `resources`(`tenant_id`,`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "leads_origin" CHECK(("__new_leads"."resource_id" is null) <> ("__new_leads"."resource_title" is null))
);
--> statement-breakpoint
INSERT INTO `__new_leads`("id", "tenant_id", "resource_id", "resource_title", "email", "created_at") SELECT "id", "tenant_id", "resource_id", "resource_title", "email", "created_at" FROM `leads`;--> statement-breakpoint
DROP TABLE `leads`;--> statement-breakpoint
ALTER TABLE `__new_leads` RENAME TO `leads`;--> statement-breakpoint
CREATE UNIQUE INDEX `leads_tenant_resource_email_unique` ON `leads` (`tenant_id`,`resource_id`,`email`);--> statement-breakpoint
CREATE INDEX `leads_resource_idx` ON `leads` (`resource_id`);--> statement-breakpoint
CREATE INDEX `leads_tenant_id_idx` ON `leads` (`tenant_id`,`id`);--> statement-breakpoint
CREATE TABLE `__new_reports` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`resource_id` text,
	`resource_title` text,
	`reason` text NOT NULL,
	`details` text,
	`status` text DEFAULT 'open' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`tenant_id`,`resource_id`) REFERENCES `resources`(`tenant_id`,`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "reports_resource" CHECK("__new_reports"."resource_id" is null or "__new_reports"."resource_title" is null),
	CONSTRAINT "reports_reason" CHECK("__new_reports"."reason" in ('spam', 'malware', 'copyright', 'sexual', 'harassment', 'illegal', 'other')),
	CONSTRAINT "reports_status" CHECK("__new_reports"."status" in ('open', 'actioned', 'dismissed'))
);
--> statement-breakpoint
INSERT INTO `__new_reports`("id", "tenant_id", "resource_id", "resource_title", "reason", "details", "status", "created_at") SELECT "id", "tenant_id", "resource_id", "resource_title", "reason", "details", "status", "created_at" FROM `reports`;--> statement-breakpoint
DROP TABLE `reports`;--> statement-breakpoint
ALTER TABLE `__new_reports` RENAME TO `reports`;--> statement-breakpoint
CREATE INDEX `reports_status_id_idx` ON `reports` (`status`,`id`);--> statement-breakpoint
CREATE INDEX `reports_tenant_idx` ON `reports` (`tenant_id`);--> statement-breakpoint
CREATE INDEX `reports_resource_idx` ON `reports` (`resource_id`);--> statement-breakpoint
CREATE TABLE `__new_resource_posts` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`resource_id` text NOT NULL,
	`platform` text NOT NULL,
	`post_id` text NOT NULL,
	`url` text NOT NULL,
	`preview` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`tenant_id`,`resource_id`) REFERENCES `resources`(`tenant_id`,`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "resource_posts_platform" CHECK("__new_resource_posts"."platform" in ('x', 'instagram', 'tiktok', 'youtube'))
);
--> statement-breakpoint
INSERT INTO `__new_resource_posts`("id", "tenant_id", "resource_id", "platform", "post_id", "url", "preview", "created_at") SELECT "id", "tenant_id", "resource_id", "platform", "post_id", "url", "preview", "created_at" FROM `resource_posts`;--> statement-breakpoint
DROP TABLE `resource_posts`;--> statement-breakpoint
ALTER TABLE `__new_resource_posts` RENAME TO `resource_posts`;--> statement-breakpoint
CREATE UNIQUE INDEX `resource_posts_tenant_platform_post_unique` ON `resource_posts` (`tenant_id`,`platform`,`post_id`);--> statement-breakpoint
CREATE INDEX `resource_posts_resource_idx` ON `resource_posts` (`resource_id`);--> statement-breakpoint
PRAGMA defer_foreign_keys = off;
