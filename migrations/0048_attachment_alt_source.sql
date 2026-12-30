-- phase: expand
-- Who wrote a picture's description (plan 115, an AI description that was wrong and read as the person's own): 'ai'
-- when the composer had AI describe it, 'person' when the poster wrote it, NULL when the caller did not say (every
-- row before this). The forum marks an AI description as AI's. Additive only.
ALTER TABLE attachments ADD COLUMN IF NOT EXISTS alt_source text COLLATE "C";
