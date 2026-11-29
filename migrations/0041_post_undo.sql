-- phase: expand
-- Undo a forum reply's delete (plan §U.2, after comments in 0040). A reply its author deletes is hidden at once and keeps
-- its words until purge_after ('YYYY-MM-DD HH:MM:SS' UTC, ov_now()'s text form); until then the author can restore it.
-- The sweep (server/comments/undo.js) clears what passed its time. An opening post (the whole thread), a moderator's
-- delete and a comment-backed post clear at once, as before.
ALTER TABLE posts ADD COLUMN IF NOT EXISTS purge_after text COLLATE "C";
CREATE INDEX IF NOT EXISTS posts_purge_after ON posts (purge_after) WHERE purge_after IS NOT NULL;
