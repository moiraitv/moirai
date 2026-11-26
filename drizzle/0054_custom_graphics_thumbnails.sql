CREATE TABLE custom_graphics_thumbnails (
	layer_id TEXT PRIMARY KEY NOT NULL REFERENCES custom_graphics_layers(id) ON DELETE CASCADE,
	revision TEXT NOT NULL,
	png BLOB
);
