-- For production D1 (step 1 of the chapters rollout, docs/superpowers/plans/2026-10-18-episode-chapters.md): each
-- episode's chapters, as JSON. schema.sql has the column; running this again fails, because the column exists.
ALTER TABLE episodes ADD COLUMN chapters TEXT;
