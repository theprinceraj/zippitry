CREATE TABLE `storage_conns` (
	`tenant_id` text PRIMARY KEY NOT NULL,
	`cf_account_id` text NOT NULL,
	`bucket` text NOT NULL,
	`access_key_id` text NOT NULL,
	`secret_ct` text NOT NULL,
	`secret_iv` text NOT NULL,
	`key_version` integer NOT NULL,
	`status` text DEFAULT 'ok' NOT NULL,
	`last_checked_at` integer,
	`last_error` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "storage_conns_status" CHECK("storage_conns"."status" in ('ok', 'broken', 'migrating'))
);
