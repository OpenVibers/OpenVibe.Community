-- phase: expand
-- Search's minute scan reads only the threads whose document could have changed (server/search/documents.js), not every
-- thread: threads.changed_at is stamped by the database itself whenever the thread, one of its posts, its space or its
-- category changes, so every write path (the forum, comments synced into it, moderation, account erasure, an older
-- release still running) is seen. A view count is not part of a thread's document and does not stamp it.
-- Threads made before this column keep NULL: the hourly refresh still reads every thread.
-- The scan's paste half filters on updated_at, deleted_at and created_at: each gets an index so it no longer reads the
-- whole pastes table. Additive only; the previous release ignores the column, and its writes still stamp it.
ALTER TABLE threads ADD COLUMN IF NOT EXISTS changed_at text COLLATE "C";
ALTER TABLE threads ALTER COLUMN changed_at SET DEFAULT ov_now();
CREATE INDEX IF NOT EXISTS threads_changed_at ON threads (changed_at) WHERE changed_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS pastes_updated_at ON pastes (updated_at);
CREATE INDEX IF NOT EXISTS pastes_created_at ON pastes (created_at);
CREATE INDEX IF NOT EXISTS pastes_deleted_at ON pastes (deleted_at) WHERE deleted_at IS NOT NULL;

-- The thread itself: any change but its view count (an update that sets only changed_at keeps the value it sets).
CREATE OR REPLACE FUNCTION threads_stamp_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.changed_at := ov_now();
    ELSIF (to_jsonb(NEW) - 'views' - 'changed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'views' - 'changed_at') THEN
        NEW.changed_at := ov_now();
    END IF;
    RETURN NEW;
END $$;

-- A post added, edited, deleted or erased changes its thread's body and summary.
CREATE OR REPLACE FUNCTION posts_stamp_thread() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP IN ('UPDATE', 'DELETE') THEN
        UPDATE threads SET changed_at = ov_now() WHERE id = OLD.thread_id;
    END IF;
    IF TG_OP IN ('INSERT', 'UPDATE') AND (TG_OP = 'INSERT' OR NEW.thread_id IS DISTINCT FROM OLD.thread_id) THEN
        UPDATE threads SET changed_at = ov_now() WHERE id = NEW.thread_id;
    END IF;
    RETURN NULL;
END $$;

-- A space renamed, made members-only, staff-only or public again changes every thread in it.
CREATE OR REPLACE FUNCTION spaces_stamp_threads() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
        UPDATE threads SET changed_at = ov_now() WHERE space_id = NEW.id;
    END IF;
    RETURN NULL;
END $$;

-- A category's slug is a thread's facet.
CREATE OR REPLACE FUNCTION categories_stamp_threads() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD) THEN
        UPDATE threads SET changed_at = ov_now() WHERE category_id = NEW.id;
    END IF;
    RETURN NULL;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'threads_changed_at' AND tgrelid = 'threads'::regclass) THEN
        CREATE TRIGGER threads_changed_at BEFORE INSERT OR UPDATE ON threads
        FOR EACH ROW EXECUTE FUNCTION threads_stamp_changed();
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'posts_thread_changed_at' AND tgrelid = 'posts'::regclass) THEN
        CREATE TRIGGER posts_thread_changed_at AFTER INSERT OR UPDATE OR DELETE ON posts
        FOR EACH ROW EXECUTE FUNCTION posts_stamp_thread();
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'spaces_threads_changed_at' AND tgrelid = 'spaces'::regclass) THEN
        CREATE TRIGGER spaces_threads_changed_at AFTER UPDATE ON spaces
        FOR EACH ROW EXECUTE FUNCTION spaces_stamp_threads();
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'categories_threads_changed_at' AND tgrelid = 'categories'::regclass) THEN
        CREATE TRIGGER categories_threads_changed_at AFTER UPDATE ON categories
        FOR EACH ROW EXECUTE FUNCTION categories_stamp_threads();
    END IF;
END $$;
