-- 0012_m5_snapshot_watermarks_and_face_guard.sql
-- Monotonic per-(library, day, scope) dataset snapshot watermarks (Round 10 P1-1),
-- durable AI decision timestamp watermarks across curation undo (P2-2), and
-- immutable photo_id ownership trigger on photo_faces (P2-4).

CREATE TABLE IF NOT EXISTS ingest_day_watermarks (
    library_id  TEXT NOT NULL,
    day_key     TEXT NOT NULL,
    scope       TEXT NOT NULL,
    snapshot_at REAL NOT NULL,
    updated_at  REAL NOT NULL,
    PRIMARY KEY (library_id, day_key, scope)
);

CREATE TABLE IF NOT EXISTS photo_ai_decision_watermarks (
    photo_id          TEXT PRIMARY KEY NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    last_ai_decided_at REAL NOT NULL,
    updated_at        REAL NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_photo_faces_immutable_photo
BEFORE UPDATE ON photo_faces
WHEN OLD.photo_id != NEW.photo_id
BEGIN
    SELECT RAISE(ABORT, 'FACE_OWNER_CONFLICT');
END;
