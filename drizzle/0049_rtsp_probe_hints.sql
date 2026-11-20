CREATE TABLE rtsp_probe_hints (
	program_id TEXT PRIMARY KEY NOT NULL REFERENCES scheduling_programs(id) ON DELETE CASCADE,
	fingerprint TEXT NOT NULL,
	expires_at INTEGER NOT NULL,
	hint TEXT NOT NULL CHECK (json_valid(hint))
);
--> statement-breakpoint
CREATE TRIGGER clear_rtsp_probe_hint_on_source_change
AFTER UPDATE OF external_media_url ON scheduling_programs
WHEN OLD.external_media_url IS NOT NEW.external_media_url
BEGIN
	DELETE FROM rtsp_probe_hints WHERE program_id = NEW.id;
END;
