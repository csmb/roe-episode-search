CREATE TABLE episodes (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    audio_file TEXT,
    duration_ms INTEGER,
    published_at TEXT,
    summary TEXT,
    guests_reviewed INTEGER DEFAULT 0,
    guest_start_ms INTEGER,
    -- The "Chapters" list on the episode cards: [{"start_ms": 0, "title": "…"}, …] (roe-pipeline/src/chapters.js).
    -- NULL: none yet; a replaced transcript sets it back to NULL. Added 2026-10-18 (scripts/archive/migrations/).
    chapters TEXT
);

CREATE TABLE transcript_segments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    episode_id TEXT NOT NULL REFERENCES episodes(id),
    start_ms INTEGER NOT NULL,
    end_ms INTEGER NOT NULL,
    text TEXT NOT NULL
);

CREATE INDEX idx_segments_episode ON transcript_segments(episode_id);

CREATE VIRTUAL TABLE transcript_fts USING fts5(
    text,
    content='transcript_segments',
    content_rowid='rowid'
);

CREATE TABLE episode_guests (
    episode_id TEXT NOT NULL REFERENCES episodes(id),
    guest_name TEXT NOT NULL,
    -- 1: in the interview "Skip to interview" names (a show with an early and a late guest marks the early
    -- ones). None marked: it names every guest. Added 2026-10-15 (scripts/archive/migrations/).
    at_interview INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (episode_id, guest_name)
);

CREATE INDEX idx_guests_name ON episode_guests(guest_name);

-- Keep FTS index in sync with transcript_segments
CREATE TRIGGER segments_ai AFTER INSERT ON transcript_segments BEGIN
    INSERT INTO transcript_fts(rowid, text) VALUES (new.rowid, new.text);
END;

CREATE TRIGGER segments_ad AFTER DELETE ON transcript_segments BEGIN
    INSERT INTO transcript_fts(transcript_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
END;

CREATE TRIGGER segments_au AFTER UPDATE ON transcript_segments BEGIN
    INSERT INTO transcript_fts(transcript_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    INSERT INTO transcript_fts(rowid, text) VALUES (new.rowid, new.text);
END;
CREATE TABLE IF NOT EXISTS places (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    lat REAL NOT NULL,
    lng REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS place_mentions (
    place_id INTEGER NOT NULL REFERENCES places(id),
    episode_id TEXT NOT NULL REFERENCES episodes(id),
    sentiment REAL,
    sentiment_label TEXT,
    snippet TEXT,
    snippet_start_ms INTEGER,
    analyzed_at TEXT,
    PRIMARY KEY (place_id, episode_id)
);
-- One episode's places (the mini-maps, /api/episodes' counts): without it every
-- such query read the whole table (11,748 rows for 13 places).
CREATE INDEX IF NOT EXISTS idx_place_mentions_episode ON place_mentions(episode_id);

CREATE TABLE IF NOT EXISTS place_narratives (
    place_id INTEGER PRIMARY KEY REFERENCES places(id),
    early_text TEXT,
    recent_text TEXT,
    arc_text TEXT,
    episode_count INTEGER,
    year_min INTEGER,
    year_max INTEGER,
    generated_at TEXT
);

-- What became of each upload the pipeline's queue saw (roe-pipeline/src/ingest-log.js):
-- started, skipped (with why), retrying or gave up. The admin page's Uploads tab lists them.
CREATE TABLE IF NOT EXISTS ingest_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    key TEXT NOT NULL,
    size INTEGER,
    outcome TEXT NOT NULL,
    detail TEXT
);
