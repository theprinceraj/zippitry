CREATE TABLE `reports` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`resource_id` text,
	`resource_title` text,
	`reason` text NOT NULL,
	`details` text,
	`status` text DEFAULT 'open' NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`resource_id`) REFERENCES `resources`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "reports_resource" CHECK("reports"."resource_id" is null or "reports"."resource_title" is null),
	CONSTRAINT "reports_reason" CHECK("reports"."reason" in ('spam', 'malware', 'copyright', 'sexual', 'harassment', 'illegal', 'other')),
	CONSTRAINT "reports_status" CHECK("reports"."status" in ('open', 'actioned', 'dismissed'))
);
--> statement-breakpoint
CREATE INDEX `reports_status_id_idx` ON `reports` (`status`,`id`);--> statement-breakpoint
CREATE INDEX `reports_tenant_idx` ON `reports` (`tenant_id`);--> statement-breakpoint
CREATE INDEX `reports_resource_idx` ON `reports` (`resource_id`);