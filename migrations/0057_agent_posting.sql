-- phase: expand
-- Agents posting for their person (12-17, M20): a post, reply or comment written by an agent the person
-- authorized is the person's (author_subject stays), with origin 'agent' and the agent's name and id beside
-- it (via_name / via_by), so every surface can label it "via <agent>" and a reader can filter it out.
-- The CHECK constraints on origin are replaced whole: drop whatever the initial schema named them, add the
-- widened list back.
DO $$
DECLARE r record;
BEGIN
    FOR r IN
        SELECT conname, rel.relname AS tbl
        FROM pg_constraint c JOIN pg_class rel ON rel.oid = c.conrelid
        WHERE rel.relname IN ('threads', 'posts', 'comments')
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) LIKE '%origin%'
    LOOP
        EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', r.tbl, r.conname);
    END LOOP;
END $$;
ALTER TABLE threads ADD COLUMN via_name text, ADD COLUMN via_by text;
ALTER TABLE posts ADD COLUMN via_name text, ADD COLUMN via_by text;
ALTER TABLE comments ADD COLUMN via_name text, ADD COLUMN via_by text;
ALTER TABLE threads ADD CONSTRAINT threads_origin_agent CHECK (origin IN ('user', 'ai', 'discord', 'system', 'agent'));
ALTER TABLE posts ADD CONSTRAINT posts_origin_agent CHECK (origin IN ('user', 'ai', 'discord', 'system', 'agent'));
ALTER TABLE comments ADD CONSTRAINT comments_origin_agent CHECK (origin IN ('user', 'ai', 'agent'));
