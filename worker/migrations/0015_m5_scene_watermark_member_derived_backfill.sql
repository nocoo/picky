-- 0015_m5_scene_watermark_member_derived_backfill.sql
-- Unify effective scene library derivation (explicit scene_source_libraries -> member
-- photo_source_libraries -> unowned '') across BOTH candidate selection and other-library
-- exclusion when folding days.story_generated_at into 'scenes' watermarks (Round 13 P2-3).

INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
SELECT
    cand.lib_id,
    cand.day_key,
    'scenes',
    cand.story_ts,
    CAST(strftime('%s', 'now') AS REAL)
FROM (
    SELECT DISTINCT
        ssl.library_id AS lib_id,
        s.day_key AS day_key,
        d.story_generated_at AS story_ts
    FROM scenes s
    JOIN days d ON d.day_key = s.day_key
    JOIN scene_source_libraries ssl ON ssl.scene_id = s.id
    WHERE d.story_generated_at IS NOT NULL
      AND d.story_generated_at > 0
    UNION
    SELECT DISTINCT
        psl.library_id AS lib_id,
        s.day_key AS day_key,
        d.story_generated_at AS story_ts
    FROM scenes s
    JOIN days d ON d.day_key = s.day_key
    JOIN scene_photos sp ON sp.scene_id = s.id
    JOIN photo_source_libraries psl ON psl.photo_id = sp.photo_id
    WHERE NOT EXISTS (SELECT 1 FROM scene_source_libraries ssl WHERE ssl.scene_id = s.id)
      AND d.story_generated_at IS NOT NULL
      AND d.story_generated_at > 0
    UNION
    SELECT DISTINCT
        '' AS lib_id,
        s.day_key AS day_key,
        d.story_generated_at AS story_ts
    FROM scenes s
    JOIN days d ON d.day_key = s.day_key
    WHERE NOT EXISTS (SELECT 1 FROM scene_source_libraries ssl WHERE ssl.scene_id = s.id)
      AND NOT EXISTS (
          SELECT 1
          FROM scene_photos sp
          JOIN photo_source_libraries psl ON psl.photo_id = sp.photo_id
          WHERE sp.scene_id = s.id
      )
      AND d.story_generated_at IS NOT NULL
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
        SELECT ssl2.library_id AS other_lib
        FROM scenes s2
        JOIN scene_source_libraries ssl2 ON ssl2.scene_id = s2.id
        WHERE s2.day_key = cand.day_key
        UNION
        SELECT psl2.library_id AS other_lib
        FROM scenes s2
        JOIN scene_photos sp2 ON sp2.scene_id = s2.id
        JOIN photo_source_libraries psl2 ON psl2.photo_id = sp2.photo_id
        WHERE s2.day_key = cand.day_key
          AND NOT EXISTS (SELECT 1 FROM scene_source_libraries ssl2 WHERE ssl2.scene_id = s2.id)
        UNION
        SELECT '' AS other_lib
        FROM scenes s2
        WHERE s2.day_key = cand.day_key
          AND NOT EXISTS (SELECT 1 FROM scene_source_libraries ssl2 WHERE ssl2.scene_id = s2.id)
          AND NOT EXISTS (
              SELECT 1
              FROM scene_photos sp2
              JOIN photo_source_libraries psl2 ON psl2.photo_id = sp2.photo_id
              WHERE sp2.scene_id = s2.id
          )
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
