-- phase: expand
-- Undo a comment's delete (the owner, 2026-11-12: "a short undo time period on deletion, and undo right on it", plan
-- §U.2; pastes have it since 0038). A comment its author deletes is hidden at once and keeps its words and pictures
-- until purge_after ('YYYY-MM-DD HH:MM:SS' UTC, ov_now()'s text form); until then the author can restore it. A sweep
-- (server/comments/undo.js) clears what passed its time and sets purge_after back to NULL. Every other delete (a
-- moderator, a forum post, an account's erasure) clears at once and never sets it.
ALTER TABLE comments ADD COLUMN IF NOT EXISTS purge_after text COLLATE "C";
CREATE INDEX IF NOT EXISTS comments_purge_after ON comments (purge_after) WHERE purge_after IS NOT NULL;
