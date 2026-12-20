-- phase: expand
-- Every paste is a thread (plan-connected-content-1219, piece 4): a paste carries its
-- common.thread-reference@1 id, minted at creation by server/pastes/store.js; existing
-- pastes are backfilled deterministically. Rows inserted outside the store keep NULL.
ALTER TABLE pastes ADD COLUMN IF NOT EXISTS thread_id text COLLATE "C";
UPDATE pastes SET thread_id = 'thr_' || upper(substr(md5('community-paste-a-' || id) || md5('community-paste-b-' || id), 1, 26)) WHERE thread_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_pastes_thread_id ON pastes (thread_id) WHERE thread_id IS NOT NULL;
