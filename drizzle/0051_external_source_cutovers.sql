CREATE TABLE `external_source_cutovers` (
	`channel_id` text PRIMARY KEY NOT NULL REFERENCES `channel_schedules`(`channel_id`) ON DELETE CASCADE,
	`revision` text NOT NULL,
	`requested_at` text NOT NULL
);
