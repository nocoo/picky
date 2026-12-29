-- 0016_m5_r2_media_key_indexes.sql
-- Partial covering indexes on photos.r2_thumb_key and photos.r2_preview_key so R2 reference
-- checks during organize-commit, delete-jobs, abandon, and purge drain execute in O(log N)
-- instead of O(N) full table scans. Strictly idempotent CREATE INDEX IF NOT EXISTS.

CREATE INDEX IF NOT EXISTS idx_photos_r2_thumb_key
    ON photos(r2_thumb_key)
    WHERE r2_thumb_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_photos_r2_preview_key
    ON photos(r2_preview_key)
    WHERE r2_preview_key IS NOT NULL;
