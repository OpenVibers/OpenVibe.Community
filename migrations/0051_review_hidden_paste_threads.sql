-- phase: migrate
-- A paste the unsafe-image review made private (hidden, quarantined, or pending after Vision could not answer) left its
-- Pastes board thread on the board until 12-25, so what was said under it stayed public. The review now hides that
-- thread (server/pastes/review.js); this hides the ones it left before. A thread already hidden stays as it is, and the
-- previous release reads the same rows, so a rollback is safe.
UPDATE threads t SET deleted_at = ov_now()
 WHERE t.deleted_at IS NULL
   AND t.external_key LIKE 'community:paste:%'
   AND t.space_id = (SELECT id FROM spaces WHERE slug = 'pastes')
   AND EXISTS (SELECT 1 FROM pastes p WHERE p.slug = substr(t.external_key, 17) AND p.deleted_at IS NULL
               AND (p.review_status IN ('pending', 'hidden', 'quarantined') OR p.review_category IN ('sex_acts', 'minor_sexual')));
