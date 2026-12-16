CREATE TABLE `admin_audit` (
	`id` text PRIMARY KEY NOT NULL,
	`admin_user_id` text NOT NULL,
	`action` text NOT NULL,
	`target_type` text NOT NULL,
	`target_id` text NOT NULL,
	`note` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`admin_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "admin_audit_action" CHECK("admin_audit"."action" in ('suspend', 'restore', 'dismiss', 'mark_actioned')),
	CONSTRAINT "admin_audit_target_type" CHECK("admin_audit"."target_type" in ('tenant', 'resource', 'report'))
);
--> statement-breakpoint
-- By hand: drizzle-kit recreated the table, copying a `suspended_from` the old one does not have.
ALTER TABLE `resources` ADD `suspended_from` text CONSTRAINT "resources_suspended_from" CHECK("suspended_from" in ('draft', 'published'));
