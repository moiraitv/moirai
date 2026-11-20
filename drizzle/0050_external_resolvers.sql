CREATE TABLE external_resolvers (
	id TEXT PRIMARY KEY NOT NULL,
	name_key TEXT NOT NULL UNIQUE,
	config TEXT NOT NULL CHECK (json_valid(config))
);
