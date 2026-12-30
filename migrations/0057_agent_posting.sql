-- phase: expand
-- Agents posting for their person (12-17, M20): a post, reply or comment written by an agent the person
-- authorized is the person's (author_subject stays), with origin 'agent' and the agent's name and id beside
-- it (via_name / via_by), so every surface can label it "via <agent>" and a reader can filter it out.
-- The CHECK constraints on origin are replaced whole: drop whatever the initial schema named them, add the
-- widened list back. Only this database's own schema (current_schema(), the one the boot migrates) is read
-- and changed: a database holding other schemas with tables of the same names (the PostgreSQL test run gives
-- each test file one) keeps theirs untouched, and their constraint names never reach a DROP here.
DO $$
DECLARE r record;
BEGIN
    FOR r IN
        SELECT c.conname, rel.relname AS tbl
        FROM pg_constraint c
        JOIN pg_class rel ON rel.oid = c.conrelid
        JOIN pg_namespace ns ON ns.oid = rel.relnamespace
        WHERE ns.nspname = current_schema()
          AND rel.relname IN ('threads', 'posts', 'comments')
          AND c.contype = 'c'
          AND pg_get_constraintdef(c.oid) LIKE '%origin%'
    LOOP
        EXECUTE format('ALTER TABLE %I.%I DROP CONSTRAINT %I', current_schema(), r.tbl, r.conname);
    END LOOP;
    EXECUTE format('ALTER TABLE %I.threads ADD COLUMN via_name text, ADD COLUMN via_by text', current_schema());
    EXECUTE format('ALTER TABLE %I.posts ADD COLUMN via_name text, ADD COLUMN via_by text', current_schema());
    EXECUTE format('ALTER TABLE %I.comments ADD COLUMN via_name text, ADD COLUMN via_by text', current_schema());
    EXECUTE format($q$ALTER TABLE %I.threads ADD CONSTRAINT threads_origin_agent CHECK (origin IN ('user', 'ai', 'discord', 'system', 'agent'))$q$, current_schema());
    EXECUTE format($q$ALTER TABLE %I.posts ADD CONSTRAINT posts_origin_agent CHECK (origin IN ('user', 'ai', 'discord', 'system', 'agent'))$q$, current_schema());
    EXECUTE format($q$ALTER TABLE %I.comments ADD CONSTRAINT comments_origin_agent CHECK (origin IN ('user', 'ai', 'agent'))$q$, current_schema());
END $$;
