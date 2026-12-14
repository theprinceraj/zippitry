PRAGMA foreign_keys=OFF;--> statement-breakpoint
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
	CONSTRAINT "tenants_handle_format" CHECK(length("__new_tenants"."handle") between 3 and 30 and "__new_tenants"."handle" not glob '*[^a-z0-9-]*' and "__new_tenants"."handle" glob '[a-z0-9]*[a-z0-9]'),
	CONSTRAINT "tenants_status" CHECK("__new_tenants"."status" in ('active', 'suspended', 'deleted')),
	CONSTRAINT "tenants_storage_mode" CHECK("__new_tenants"."storage_mode" in ('trial', 'byo'))
);
--> statement-breakpoint
INSERT INTO `__new_tenants`("id", "owner_user_id", "handle", "display_name", "bio", "avatar_key", "socials", "status", "storage_mode", "trial_bytes_used", "created_at", "updated_at") SELECT "id", "owner_user_id", "handle", "display_name", "bio", "avatar_key", "socials", "status", "storage_mode", "trial_bytes_used", "created_at", "updated_at" FROM `tenants`;--> statement-breakpoint
DROP TABLE `tenants`;--> statement-breakpoint
ALTER TABLE `__new_tenants` RENAME TO `tenants`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `tenants_owner_user_id_unique` ON `tenants` (`owner_user_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `tenants_handle_unique` ON `tenants` (`handle`);--> statement-breakpoint
CREATE TABLE `__new_auth_accounts` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`provider` text NOT NULL,
	`provider_user_id` text NOT NULL,
	`username` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`deleted_at` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "auth_accounts_provider" CHECK("__new_auth_accounts"."provider" in ('x', 'google'))
);
--> statement-breakpoint
INSERT INTO `__new_auth_accounts`("id", "user_id", "provider", "provider_user_id", "username", "created_at", "deleted_at") SELECT "id", "user_id", "provider", "provider_user_id", "username", "created_at", "deleted_at" FROM `auth_accounts`;--> statement-breakpoint
DROP TABLE `auth_accounts`;--> statement-breakpoint
ALTER TABLE `__new_auth_accounts` RENAME TO `auth_accounts`;--> statement-breakpoint
CREATE UNIQUE INDEX `auth_accounts_provider_user_unique` ON `auth_accounts` (`provider`,`provider_user_id`) WHERE deleted_at is null;--> statement-breakpoint
CREATE INDEX `auth_accounts_user_id_idx` ON `auth_accounts` (`user_id`);--> statement-breakpoint
CREATE TABLE `__new_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_sessions`("id", "user_id", "expires_at", "created_at") SELECT "id", "user_id", "expires_at", "created_at" FROM `sessions`;--> statement-breakpoint
DROP TABLE `sessions`;--> statement-breakpoint
ALTER TABLE `__new_sessions` RENAME TO `sessions`;--> statement-breakpoint
CREATE INDEX `sessions_user_id_idx` ON `sessions` (`user_id`);--> statement-breakpoint
CREATE TABLE `__new_users` (
	`id` text PRIMARY KEY NOT NULL,
	`email` text,
	`name` text,
	`avatar_url` text,
	`platform_role` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`deleted_at` integer,
	CONSTRAINT "users_platform_role" CHECK("__new_users"."platform_role" in ('admin'))
);
--> statement-breakpoint
INSERT INTO `__new_users`("id", "email", "name", "avatar_url", "platform_role", "created_at", "deleted_at") SELECT "id", "email", "name", "avatar_url", "platform_role", "created_at", "deleted_at" FROM `users`;--> statement-breakpoint
DROP TABLE `users`;--> statement-breakpoint
ALTER TABLE `__new_users` RENAME TO `users`;--> statement-breakpoint
CREATE UNIQUE INDEX `users_email_unique` ON `users` (`email`) WHERE deleted_at is null;