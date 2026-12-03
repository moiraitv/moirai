ALTER TABLE schedule_slots ADD COLUMN skip_intro INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE schedule_slots ADD COLUMN skip_credits INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE intro_credit_marker_cache (
	media_item_id TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
	kind TEXT NOT NULL,
	media_version TEXT NOT NULL,
	source TEXT NOT NULL,
	ranges TEXT NOT NULL,
	retry_at INTEGER,
	PRIMARY KEY (media_item_id, kind)
);
--> statement-breakpoint
CREATE TABLE intro_credit_marker_credentials (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	api_key TEXT NOT NULL
);
