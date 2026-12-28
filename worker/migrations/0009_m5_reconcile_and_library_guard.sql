-- Picky M5 Round 7 immutable photo source library owner trigger & restored-photo cluster re-open scratch
-- Strictly idempotent CREATE TABLE / TRIGGER IF NOT EXISTS for repeat-execution safety.

CREATE TABLE IF NOT EXISTS ingest_restored_photos_scratch (
  mutation_id         TEXT NOT NULL,
  photo_id            TEXT NOT NULL,
  PRIMARY KEY (mutation_id, photo_id)
);

CREATE TRIGGER IF NOT EXISTS trg_photo_source_libraries_immutable_owner
BEFORE UPDATE ON photo_source_libraries
WHEN OLD.library_id != NEW.library_id
BEGIN
  SELECT RAISE(ABORT, 'LIBRARY_MISMATCH');
END;
