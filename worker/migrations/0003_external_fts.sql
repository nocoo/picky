-- Dedicated privacy-safe FTS5 index for external Day-Memory API searches.
-- Never indexes private `people.display_name`; strictly uses `external_alias -> role_hint`.
CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts_external USING fts5(
    photo_id UNINDEXED,
    day_key,
    place_label,
    people_names,
    caption_zh,
    scene_tags,
    story_text,
    ocr_text,
    tokenize = 'unicode61'
);

-- Queue existing active photos so the next FTS drain populates `memory_fts_external`.
INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
SELECT local_id, 'm4-init-external-fts', CAST(strftime('%s', 'now') AS INTEGER)
FROM photos
WHERE asset_status != 'deleted'
ON CONFLICT(photo_id) DO UPDATE SET
  mutation_id = excluded.mutation_id,
  updated_at = excluded.updated_at;
