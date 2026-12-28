-- phase: migrate
-- What earlier releases left public, now that the code closes it (server/forum/service.js closeGatedPastes,
-- server/identity/account-data.js erase):
--
-- 1. A status with pictures made members-only (its thread, or its whole space) before 12-28 kept the paste its opening
--    post made public: its page, picture and feed item stayed open to everyone. That paste becomes private now, as the
--    gate makes it today: hand_audience private, a held review request private, its share row private (revision + 1),
--    and updated_at moved so Search's next scan sends its tombstone. Only the paste the opening post made
--    (metadata.source_post.id is that post); a paste the post only attached keeps its audience.
-- 2. An account erased before 12-28 left each of its pastes' Pastes board threads on the board, its system opening
--    post still naming the paste and linking its picture. Those threads are hidden now, and their title and system
--    opening post become "[deleted]": the paste is an erasure tombstone, or its row is gone and its slug retired.
--    What other people wrote below stays.
--
-- Data only; the previous release reads the same rows, so a rollback is safe. Runs once.

UPDATE pastes p SET visibility = 'private', hand_audience = 'private', updated_at = ov_now(),
       review_requested_visibility = CASE WHEN p.review_status = 'pending' THEN 'private' ELSE p.review_requested_visibility END,
       review_requested_audience = CASE WHEN p.review_status = 'pending' THEN 'private' ELSE p.review_requested_audience END
 WHERE p.deleted_at IS NULL
   AND EXISTS (SELECT 1 FROM post_pastes pp JOIN posts o ON o.id = pp.post_id AND o.is_opening = 1
               JOIN threads t ON t.id = o.thread_id JOIN spaces s ON s.id = t.space_id
               WHERE pp.paste_id = p.id AND (t.members_only_owner IS NOT NULL OR s.members_only_owner IS NOT NULL)
                 AND p.metadata LIKE '%"source\_post":{"id":' || o.id || ',%')
   AND (p.visibility <> 'private' OR EXISTS (SELECT 1 FROM shares sh WHERE sh.service = 'community' AND sh.kind = 'paste'
                                             AND sh.resource_id = p.slug AND sh.audience <> 'private'));

UPDATE shares sh SET audience = 'private', revision = sh.revision + 1
 WHERE sh.service = 'community' AND sh.kind = 'paste' AND sh.audience <> 'private'
   AND EXISTS (SELECT 1 FROM pastes p JOIN post_pastes pp ON pp.paste_id = p.id JOIN posts o ON o.id = pp.post_id AND o.is_opening = 1
               JOIN threads t ON t.id = o.thread_id JOIN spaces s ON s.id = t.space_id
               WHERE p.slug = sh.resource_id AND p.deleted_at IS NULL
                 AND (t.members_only_owner IS NOT NULL OR s.members_only_owner IS NOT NULL)
                 AND p.metadata LIKE '%"source\_post":{"id":' || o.id || ',%');

-- A private paste's Pastes board thread is hidden (store.setVisibility does the same).
UPDATE threads t SET deleted_at = ov_now()
 WHERE t.deleted_at IS NULL
   AND t.external_key LIKE 'community:paste:%'
   AND t.space_id = (SELECT id FROM spaces WHERE slug = 'pastes')
   AND EXISTS (SELECT 1 FROM pastes p WHERE p.slug = substr(t.external_key, 17) AND p.deleted_at IS NULL AND p.visibility = 'private'
               AND EXISTS (SELECT 1 FROM post_pastes pp JOIN posts o ON o.id = pp.post_id AND o.is_opening = 1
                           JOIN threads gt ON gt.id = o.thread_id JOIN spaces gs ON gs.id = gt.space_id
                           WHERE pp.paste_id = p.id AND (gt.members_only_owner IS NOT NULL OR gs.members_only_owner IS NOT NULL)
                             AND p.metadata LIKE '%"source\_post":{"id":' || o.id || ',%'));

-- 2. The opening system post first (it is found by its thread's key, which the next statement keeps), then the thread.
UPDATE posts o SET body_markdown = '[deleted]', updated_at = ov_now()
 WHERE o.is_opening = 1 AND o.author_subject IS NULL AND o.body_markdown <> '[deleted]'
   AND o.thread_id IN (
       SELECT t.id FROM threads t
        WHERE t.external_key LIKE 'community:paste:%'
          AND t.space_id = (SELECT id FROM spaces WHERE slug = 'pastes')
          AND (EXISTS (SELECT 1 FROM pastes p WHERE p.slug = substr(t.external_key, 17)
                       AND p.owner_subject IS NULL AND p.deleted_at IS NOT NULL AND p.title = '[deleted]')
               OR (NOT EXISTS (SELECT 1 FROM pastes p WHERE p.slug = substr(t.external_key, 17))
                   AND EXISTS (SELECT 1 FROM retired_paste_slugs r
                               WHERE r.slug_hash = encode(sha256(convert_to(substr(t.external_key, 17), 'UTF8')), 'hex')))));

UPDATE threads t SET deleted_at = COALESCE(t.deleted_at, ov_now()), title = '[deleted]'
 WHERE t.external_key LIKE 'community:paste:%'
   AND t.space_id = (SELECT id FROM spaces WHERE slug = 'pastes')
   AND (t.deleted_at IS NULL OR t.title <> '[deleted]')
   AND (EXISTS (SELECT 1 FROM pastes p WHERE p.slug = substr(t.external_key, 17)
                AND p.owner_subject IS NULL AND p.deleted_at IS NOT NULL AND p.title = '[deleted]')
        OR (NOT EXISTS (SELECT 1 FROM pastes p WHERE p.slug = substr(t.external_key, 17))
            AND EXISTS (SELECT 1 FROM retired_paste_slugs r
                        WHERE r.slug_hash = encode(sha256(convert_to(substr(t.external_key, 17), 'UTF8')), 'hex'))));
