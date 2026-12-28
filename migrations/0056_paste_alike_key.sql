-- phase: expand
-- Near-identical public pastes stand as one card with "N more like this" (server/pastes/alike.js). The key is kept at
-- save; NULL = not computed yet (older pastes, filled in batches by the running app), '' = too short or not a text paste.
-- A new nullable column only: the previous release ignores it, so a rollback is safe.
ALTER TABLE pastes ADD COLUMN alike_key text COLLATE "C";
CREATE INDEX idx_pastes_alike_key_todo ON pastes (created_at DESC, id DESC) WHERE alike_key IS NULL;
