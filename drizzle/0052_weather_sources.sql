CREATE TABLE weather_sources (
	id TEXT PRIMARY KEY NOT NULL,
	name_key TEXT NOT NULL UNIQUE,
	config TEXT NOT NULL CHECK (json_valid(config)),
	credentials TEXT CHECK (credentials IS NULL OR json_valid(credentials))
);
