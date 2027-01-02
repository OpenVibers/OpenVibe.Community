-- phase: migrate
-- A public paste marked 18+ kept its Pastes board thread public and unlabelled, so it was listed, indexed for
-- Search and counted like any other thread. The code now treats an 18+ paste as not public for its board thread
-- (server/comments/forum-links.js): no thread is opened for one, and the thread is hidden while the paste is
-- 18+. This hides the ones opened before, so Search's next scan sends their tombstones. A thread already
-- hidden stays as it is, and the previous release reads the same rows, so a rollback is safe.
UPDATE threads t SET deleted_at = ov_now()
 WHERE t.deleted_at IS NULL
   AND t.external_key LIKE 'community:paste:%'
   AND t.space_id = (SELECT id FROM spaces WHERE slug = 'pastes')
   AND EXISTS (SELECT 1 FROM pastes p WHERE p.slug = substr(t.external_key, 17) AND p.is_nsfw = 1);
