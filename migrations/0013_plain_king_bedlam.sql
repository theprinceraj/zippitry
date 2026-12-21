ALTER TABLE `files` ADD `upload_id` text;--> statement-breakpoint
-- By hand: drizzle-kit recreated the table, copying columns the old one does not have.
ALTER TABLE `file_deletions` ADD `location` text DEFAULT 'trial' NOT NULL CONSTRAINT "file_deletions_location" CHECK("location" in ('trial', 'byo'));--> statement-breakpoint
ALTER TABLE `file_deletions` ADD `upload_id` text;--> statement-breakpoint
ALTER TABLE `file_deletions` ADD `attempts` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Connecting now switches the workspace's uploads to its bucket; workspaces connected earlier follow.
UPDATE `tenants` SET `storage_mode` = 'byo' WHERE `id` IN (SELECT `tenant_id` FROM `storage_conns`);
