WITH RECURSIVE candidates(n, name) AS (
 SELECT 0, 'Camera Passthrough'
 UNION ALL
 SELECT n + 1, 'Camera Passthrough (built-in ' || (n + 1) || ')' FROM candidates
 WHERE n <= (SELECT COUNT(*) FROM encoding_profiles)
), available AS (
 SELECT name FROM candidates WHERE NOT EXISTS (
 SELECT 1 FROM encoding_profiles WHERE name_key = lower(candidates.name)
 ) ORDER BY n LIMIT 1
)
INSERT INTO encoding_profiles (id, name, name_key, config, created_at, updated_at, is_builtin, is_default)
SELECT '10000000-0000-4000-8000-000000010001', name, lower(name),
 json_object(
  'name', name,
  'description', 'Copy compatible camera video and encode AAC audio without loudness normalization.',
  'audio', json('{"format":"aac","bitrateKbps":192,"bufferKbps":384,"channels":2,"sampleRateHz":48000,"normalizeLoudness":false,"loudness":{"integratedTarget":-16,"rangeTarget":11,"truePeak":-1.5}}'),
  'video', json('{"format":null,"bitDepth":8,"width":1920,"height":1080,"scalingMode":"scale_and_pad","bitrateKbps":2000,"bufferKbps":4000,"accel":"automatic","vaapiDevice":null,"vaapiDriver":null,"deinterlace":false}')
 ),
 '2026-11-18T00:00:00Z', '2026-11-18T00:00:00Z', 1, 0 FROM available;
