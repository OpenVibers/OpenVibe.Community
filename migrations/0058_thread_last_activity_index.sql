-- phase: expand
-- The sitemap dates /forum and /pulse by the newest activity in any public thread (server/discovery.js): an index on
-- last_activity_at lets that read stop at the first public thread instead of reading every thread. Additive only.
CREATE INDEX IF NOT EXISTS threads_last_activity ON threads (last_activity_at DESC, id DESC) WHERE deleted_at IS NULL;
