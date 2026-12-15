CREATE TABLE `resource_posts` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`resource_id` text NOT NULL,
	`platform` text NOT NULL,
	`post_id` text NOT NULL,
	`url` text NOT NULL,
	`preview` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`resource_id`) REFERENCES `resources`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "resource_posts_platform" CHECK("resource_posts"."platform" in ('x', 'instagram', 'tiktok', 'youtube'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `resource_posts_tenant_platform_post_unique` ON `resource_posts` (`tenant_id`,`platform`,`post_id`);--> statement-breakpoint
CREATE INDEX `resource_posts_resource_idx` ON `resource_posts` (`resource_id`);