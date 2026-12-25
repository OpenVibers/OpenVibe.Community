-- phase: expand
-- A forum thread deleted by a person (its author or a moderator), as against one hidden only because the item it
-- discusses is not public (a Pastes board thread of a private, people-only or deleted paste). Making the paste public
-- again, or the owner's Undo of its delete, brings back only the second kind: a thread a moderator removed stays
-- removed. Additive only; the previous release ignores the column.
ALTER TABLE threads ADD COLUMN IF NOT EXISTS deleted_by_person boolean NOT NULL DEFAULT false;

-- Threads deleted before this column: a delete the moderation log recorded, or a Pastes board thread hidden while its
-- paste is live and public (so not hidden by the paste), was a person's.
UPDATE threads t SET deleted_by_person = true
 WHERE t.deleted_at IS NOT NULL AND NOT t.deleted_by_person
   AND (EXISTS (SELECT 1 FROM forum_moderation_log l WHERE l.thread_id = t.id AND l.post_id IS NULL AND l.action = 'delete')
        OR (t.external_key LIKE 'community:paste:%' AND t.space_id = (SELECT id FROM spaces WHERE slug = 'pastes')
            AND EXISTS (SELECT 1 FROM pastes p WHERE p.slug = substr(t.external_key, 17) AND p.deleted_at IS NULL
                        AND p.visibility = 'public' AND p.burn_after_read = 0)));
