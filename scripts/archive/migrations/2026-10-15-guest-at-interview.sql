-- Applied to production D1 on 2026-10-15: which of a show's guests are in the interview "Skip to interview" names
-- (a show with an early and a late guest marks the early ones). schema.sql has the column now; running this again
-- fails, because the column exists.
ALTER TABLE episode_guests ADD COLUMN at_interview INTEGER NOT NULL DEFAULT 0;
