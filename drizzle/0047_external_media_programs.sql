ALTER TABLE scheduling_programs ADD COLUMN external_media_url TEXT;
--> statement-breakpoint
ALTER TABLE materialized_timeline_segments ADD COLUMN external_source_type TEXT;
