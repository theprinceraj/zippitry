CREATE TABLE `leads` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`resource_id` text,
	`resource_title` text,
	`email` text NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`resource_id`) REFERENCES `resources`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "leads_origin" CHECK(("leads"."resource_id" is null) <> ("leads"."resource_title" is null))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `leads_tenant_resource_email_unique` ON `leads` (`tenant_id`,`resource_id`,`email`);--> statement-breakpoint
CREATE INDEX `leads_resource_idx` ON `leads` (`resource_id`);