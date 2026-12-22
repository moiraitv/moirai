CREATE TABLE external_provider_outages (
	program_id TEXT PRIMARY KEY NOT NULL REFERENCES scheduling_programs(id) ON DELETE CASCADE,
	since INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TRIGGER clear_changed_external_source AFTER UPDATE OF config, external_media_url ON scheduling_programs
WHEN OLD.external_media_url IS NOT NEW.external_media_url
	OR json_extract(OLD.config, '$.sourceType') IS NOT json_extract(NEW.config, '$.sourceType')
	OR json_extract(OLD.config, '$.resolverId') IS NOT json_extract(NEW.config, '$.resolverId')
BEGIN
	DELETE FROM external_provider_outages WHERE program_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER clear_changed_external_resolver AFTER UPDATE OF config ON external_resolvers
WHEN json_remove(OLD.config, '$.name') IS NOT json_remove(NEW.config, '$.name')
BEGIN
	DELETE FROM external_provider_outages WHERE program_id IN (
		SELECT id FROM scheduling_programs WHERE json_extract(config, '$.resolverId') = NEW.id
	);
END;
