-- Applied to production D1 on 2026-10-18 (step 1 of the chapters rollout): each episode's chapters, as JSON. schema.sql has the column; running this again fails, because the column exists.
ALTER TABLE episodes ADD COLUMN chapters TEXT;
