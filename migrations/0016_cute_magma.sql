CREATE TABLE `stats_daily` (
	`tenant_id` text NOT NULL,
	`resource_id` text NOT NULL,
	`day` text NOT NULL,
	`source` text NOT NULL,
	`views` integer NOT NULL,
	`gate_clicks` integer NOT NULL,
	`unlocks` integer NOT NULL,
	`downloads` integer NOT NULL,
	`prompt_copies` integer NOT NULL,
	`emails` integer NOT NULL,
	PRIMARY KEY(`tenant_id`, `resource_id`, `day`, `source`),
	CONSTRAINT "stats_daily_source" CHECK("stats_daily"."source" in ('', 'x', 'ig', 'tt', 'yt')),
	CONSTRAINT "stats_daily_day" CHECK("stats_daily"."day" glob '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]')
);
--> statement-breakpoint
CREATE INDEX `stats_daily_day_idx` ON `stats_daily` (`day`);