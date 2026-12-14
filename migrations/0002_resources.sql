CREATE TABLE `resources` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`slug` text NOT NULL,
	`title` text NOT NULL,
	`summary` text,
	`cover_key` text,
	`status` text DEFAULT 'draft' NOT NULL,
	`blocks` text DEFAULT '[]' NOT NULL,
	`gates` text DEFAULT '[]' NOT NULL,
	`featured` integer DEFAULT false NOT NULL,
	`sort` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "resources_status" CHECK("resources"."status" in ('draft', 'published', 'suspended'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `resources_tenant_slug_unique` ON `resources` (`tenant_id`,`slug`);