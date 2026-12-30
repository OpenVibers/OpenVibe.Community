-- phase: expand
-- A screenshot that burns after reading: its first reader's page holds the picture for them for a short time, by a
-- one-time picture address. burn_hold is that address's sha256 (never the address itself), burn_hold_at when the page
-- opened (epoch ms). Both stay NULL for every other paste. Additive only; the previous release ignores the columns.
ALTER TABLE pastes ADD COLUMN IF NOT EXISTS burn_hold text;
ALTER TABLE pastes ADD COLUMN IF NOT EXISTS burn_hold_at bigint;
