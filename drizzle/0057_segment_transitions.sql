ALTER TABLE schedule_slots ADD COLUMN filler_transitions TEXT;
--> statement-breakpoint
ALTER TABLE materialized_timeline_segments ADD COLUMN transition_edges TEXT;
