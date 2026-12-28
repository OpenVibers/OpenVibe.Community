-- phase: expand
ALTER TABLE pastes ADD COLUMN preview_data text COLLATE "C";

-- A visibility change can happen outside paste/store.js (review, sharing, recording follow).
-- Keep derived content out of storage for every non-public or one-read row.
CREATE FUNCTION paste_preview_public_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.visibility <> 'public' OR NEW.locked OR NEW.burn_after_read <> 0 OR NEW.deleted_at IS NOT NULL THEN
        NEW.preview_data := NULL;
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER paste_preview_public_only BEFORE INSERT OR UPDATE ON pastes
    FOR EACH ROW EXECUTE FUNCTION paste_preview_public_only();
