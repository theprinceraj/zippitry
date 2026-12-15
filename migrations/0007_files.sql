CREATE TABLE `file_deletions` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`object_key` text NOT NULL,
	`size` integer NOT NULL,
	`delete_after` integer NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `file_deletions_tenant_due_idx` ON `file_deletions` (`tenant_id`,`delete_after`);--> statement-breakpoint
CREATE INDEX `file_deletions_due_idx` ON `file_deletions` (`delete_after`);--> statement-breakpoint
CREATE TABLE `files` (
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
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`resource_id`) REFERENCES `resources`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "files_location" CHECK("files"."location" in ('trial', 'byo')),
	CONSTRAINT "files_kind" CHECK("files"."kind" in ('file', 'bundle', 'media')),
	CONSTRAINT "files_status" CHECK("files"."status" in ('uploading', 'ready', 'migrating'))
);
--> statement-breakpoint
CREATE INDEX `files_tenant_resource_idx` ON `files` (`tenant_id`,`resource_id`);