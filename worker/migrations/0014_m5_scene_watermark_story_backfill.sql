-- 0014_m5_scene_watermark_story_backfill.sql
-- Fold days.story_generated_at into per-day 'scenes' watermarks on single-library days
-- (Round 12 P2-1) so days whose story & scenes were regenerated later than photos.synced_at
-- cannot have their newer scenes overwritten or deleted by an older snapshot replay.

INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
SELECT
    cand.lib_id,
    cand.day_key,
    'scenes',
    cand.story_ts,
    CAST(strftime('%s', 'now') AS REAL)
FROM (
    SELECT DISTINCT
        COALESCE(
            ssl.library_id,
            (
                SELECT psl.library_id
                FROM scene_photos sp
                JOIN photo_source_libraries psl ON psl.photo_id = sp.photo_id
                WHERE sp.scene_id = s.id
                LIMIT 1
            ),
            ''
        ) AS lib_id,
        s.day_key AS day_key,
        d.story_generated_at AS story_ts
    FROM scenes s
    JOIN days d ON d.day_key = s.day_key
    LEFT JOIN scene_source_libraries ssl ON ssl.scene_id = s.id
    WHERE d.story_generated_at IS NOT NULL
      AND d.story_generated_at > 0
    UNION
    SELECT DISTINCT
        COALESCE(psl.library_id, '') AS lib_id,
        p.day_key AS day_key,
        d.story_generated_at AS story_ts
    FROM photos p
    JOIN days d ON d.day_key = p.day_key
    LEFT JOIN photo_source_libraries psl ON psl.photo_id = p.local_id
    WHERE d.story_generated_at IS NOT NULL
      AND d.story_generated_at > 0
) cand
WHERE NOT EXISTS (
    SELECT 1 FROM (
        SELECT COALESCE(ssl2.library_id, '') AS other_lib
        FROM scenes s2
        LEFT JOIN scene_source_libraries ssl2 ON ssl2.scene_id = s2.id
        WHERE s2.day_key = cand.day_key
        UNION
        SELECT COALESCE(psl2.library_id, '') AS other_lib
        FROM photos p2
        LEFT JOIN photo_source_libraries psl2 ON psl2.photo_id = p2.local_id
        WHERE p2.day_key = cand.day_key
    ) o
    WHERE o.other_lib != cand.lib_id
)
ON CONFLICT(library_id, day_key, scope) DO UPDATE SET
    snapshot_at = MAX(ingest_day_watermarks.snapshot_at, excluded.snapshot_at),
    updated_at = excluded.updated_at;
