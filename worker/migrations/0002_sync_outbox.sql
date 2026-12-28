CREATE TABLE IF NOT EXISTS r2_purge_queue (
    object_key         TEXT PRIMARY KEY NOT NULL,
    mutation_id        TEXT NOT NULL,
    queued_at          REAL NOT NULL,
    purged_at          REAL
);
CREATE INDEX IF NOT EXISTS idx_r2_purge_pending
    ON r2_purge_queue(queued_at)
    WHERE purged_at IS NULL;

CREATE TRIGGER IF NOT EXISTS trg_photos_block_tombstoned_insert
BEFORE INSERT ON photos
WHEN (NEW.r2_thumb_key IS NOT NULL AND EXISTS (SELECT 1 FROM r2_purge_queue WHERE object_key = NEW.r2_thumb_key))
  OR (NEW.r2_preview_key IS NOT NULL AND EXISTS (SELECT 1 FROM r2_purge_queue WHERE object_key = NEW.r2_preview_key))
BEGIN
    SELECT RAISE(ABORT, 'KEY_PENDING_PURGE');
END;

CREATE TRIGGER IF NOT EXISTS trg_photos_block_tombstoned_update
BEFORE UPDATE OF r2_thumb_key, r2_preview_key ON photos
WHEN (NEW.r2_thumb_key IS NOT NULL AND EXISTS (SELECT 1 FROM r2_purge_queue WHERE object_key = NEW.r2_thumb_key))
  OR (NEW.r2_preview_key IS NOT NULL AND EXISTS (SELECT 1 FROM r2_purge_queue WHERE object_key = NEW.r2_preview_key))
BEGIN
    SELECT RAISE(ABORT, 'KEY_PENDING_PURGE');
END;

CREATE TABLE IF NOT EXISTS fts_dirty_photos (
    photo_id           TEXT PRIMARY KEY NOT NULL,
    mutation_id        TEXT NOT NULL,
    updated_at         REAL NOT NULL
);
