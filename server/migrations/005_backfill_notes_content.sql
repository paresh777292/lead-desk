-- Backfill note text missed by 003_notes_content.sql (which checked WHERE content IS NOT NULL).
-- Leaves notes that already have content untouched, and keeps `body` intact.
UPDATE notes SET content = body WHERE content IS NULL;
