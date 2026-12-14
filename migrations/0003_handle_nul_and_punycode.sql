PRAGMA defer_foreign_keys = on;--> statement-breakpoint
CREATE TABLE `__new_tenants` (
	`id` text PRIMARY KEY NOT NULL,
	`owner_user_id` text NOT NULL,
	`handle` text NOT NULL,
	`display_name` text NOT NULL,
	`bio` text,
	`avatar_key` text,
	`socials` text DEFAULT '{}' NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`storage_mode` text DEFAULT 'trial' NOT NULL,
	`trial_bytes_used` integer DEFAULT 0 NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`owner_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "tenants_handle_format" CHECK(length("__new_tenants"."handle") between 3 and 30 and "__new_tenants"."handle" not glob '*[^a-z0-9-]*' and "__new_tenants"."handle" glob '[a-z0-9]*[a-z0-9]' and instr("__new_tenants"."handle", char(0)) = 0 and substr("__new_tenants"."handle", 3, 2) <> '--'),
	CONSTRAINT "tenants_status" CHECK("__new_tenants"."status" in ('active', 'suspended', 'deleted')),
	CONSTRAINT "tenants_storage_mode" CHECK("__new_tenants"."storage_mode" in ('trial', 'byo'))
);
--> statement-breakpoint
INSERT INTO `__new_tenants`("id", "owner_user_id", "handle", "display_name", "bio", "avatar_key", "socials", "status", "storage_mode", "trial_bytes_used", "created_at", "updated_at") SELECT "id", "owner_user_id", "handle", "display_name", "bio", "avatar_key", "socials", "status", "storage_mode", "trial_bytes_used", "created_at", "updated_at" FROM `tenants`;--> statement-breakpoint
DROP TABLE `tenants`;--> statement-breakpoint
ALTER TABLE `__new_tenants` RENAME TO `tenants`;--> statement-breakpoint
PRAGMA defer_foreign_keys = off;--> statement-breakpoint
CREATE UNIQUE INDEX `tenants_owner_user_id_unique` ON `tenants` (`owner_user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `tenants_handle_unique` ON `tenants` (`handle`);