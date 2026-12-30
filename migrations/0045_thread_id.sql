-- phase: expand
-- Every forum thread carries its shared thread id (common.thread-reference@1, plan-connected-content-1219).
-- New threads mint it in server/forum/store.js; existing threads keep a stable deterministic id.
ALTER TABLE threads ADD COLUMN thread_id text COLLATE "C";

UPDATE threads
SET thread_id = 'thr_' || upper(substr(md5('community-thread-a-' || id) || md5('community-thread-b-' || id), 1, 26))
WHERE thread_id IS NULL;

ALTER TABLE threads ALTER COLUMN thread_id SET DEFAULT (
    'thr_' || upper(substr(md5(random()::text || clock_timestamp()::text) || md5(clock_timestamp()::text || random()::text), 1, 26))
);
ALTER TABLE threads ALTER COLUMN thread_id SET NOT NULL;
CREATE UNIQUE INDEX threads_thread_id_uniq ON threads (thread_id);
