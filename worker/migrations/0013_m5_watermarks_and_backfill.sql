-- 0013_m5_watermarks_and_backfill.sql
-- Idempotent initialization of day-level scene/cluster watermarks (Round 11 P1-2),
-- durable AI decision watermarks (P2-1), and per-photo face analysis watermarks (P2-3)
-- so pre-0013 databases are immediately protected on the first post-upgrade ingest or undo.

CREATE TABLE IF NOT EXISTS photo_face_watermarks (
    photo_id    TEXT PRIMARY KEY NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    snapshot_at REAL NOT NULL,
    updated_at  REAL NOT NULL
);

-- P2-1: Backfill photo_ai_decision_watermarks from existing AI triage decisions and AI analysis rows.
INSERT INTO photo_ai_decision_watermarks (photo_id, last_ai_decided_at, updated_at)
SELECT
    p.local_id,
    MAX(
        CASE WHEN td.decided_by = 'ai' THEN COALESCE(td.decided_at, 0) ELSE 0 END,
        COALESCE(ai.triage_at, 0)
    ),
    CAST(strftime('%s', 'now') AS REAL)
FROM photos p
LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
WHERE (td.decided_by = 'ai' AND td.decided_at IS NOT NULL)
   OR ai.triage_at IS NOT NULL
ON CONFLICT(photo_id) DO UPDATE SET
    last_ai_decided_at = MAX(photo_ai_decision_watermarks.last_ai_decided_at, excluded.last_ai_decided_at),
    updated_at = excluded.updated_at;

-- P2-3: Backfill photo_face_watermarks for all existing photos from vision/AI/photo snapshot timestamps.
INSERT INTO photo_face_watermarks (photo_id, snapshot_at, updated_at)
SELECT
    p.local_id,
    MAX(
        COALESCE(vs.computed_at, 0),
        COALESCE(ai.triage_at, 0),
        COALESCE(p.synced_at, 0)
    ),
    CAST(strftime('%s', 'now') AS REAL)
FROM photos p
LEFT JOIN photo_vision_signals vs ON vs.photo_id = p.local_id
LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
WHERE p.synced_at IS NOT NULL
   OR vs.computed_at IS NOT NULL
   OR ai.triage_at IS NOT NULL
   OR EXISTS (SELECT 1 FROM photo_faces pf WHERE pf.photo_id = p.local_id)
ON CONFLICT(photo_id) DO UPDATE SET
    snapshot_at = MAX(photo_face_watermarks.snapshot_at, excluded.snapshot_at),
    updated_at = excluded.updated_at;

-- P1-2 (1/4): Initialize 'scenes' watermarks from existing scenes using library-scoped snapshot
-- timestamps first, falling back to days.story_generated_at and then recorded ownership/migration
-- time when a legacy scene has zero derivable timestamps.
INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
SELECT
    lib_id,
    day_key,
    'scenes',
    MAX(scene_ts),
    CAST(strftime('%s', 'now') AS REAL)
FROM (
    SELECT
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
        CASE
            WHEN MAX(
                COALESCE((SELECT MAX(p.synced_at) FROM scene_photos sp JOIN photos p ON p.local_id = sp.photo_id WHERE sp.scene_id = s.id), 0),
                COALESCE((
                    SELECT MAX(p.synced_at)
                    FROM photos p
                    LEFT JOIN photo_source_libraries psl ON psl.photo_id = p.local_id
                    WHERE p.day_key = s.day_key
                      AND (ssl.library_id IS NULL OR psl.library_id = ssl.library_id)
                ), 0),
                COALESCE((
                    SELECT MAX(bc.updated_at)
                    FROM burst_clusters bc
                    LEFT JOIN cluster_source_libraries csl ON csl.cluster_id = bc.id
                    WHERE bc.day_key = s.day_key
                      AND (ssl.library_id IS NULL OR COALESCE(csl.library_id, '') = ssl.library_id)
                ), 0)
            ) > 0
            THEN MAX(
                COALESCE((SELECT MAX(p.synced_at) FROM scene_photos sp JOIN photos p ON p.local_id = sp.photo_id WHERE sp.scene_id = s.id), 0),
                COALESCE((
                    SELECT MAX(p.synced_at)
                    FROM photos p
                    LEFT JOIN photo_source_libraries psl ON psl.photo_id = p.local_id
                    WHERE p.day_key = s.day_key
                      AND (ssl.library_id IS NULL OR psl.library_id = ssl.library_id)
                ), 0),
                COALESCE((
                    SELECT MAX(bc.updated_at)
                    FROM burst_clusters bc
                    LEFT JOIN cluster_source_libraries csl ON csl.cluster_id = bc.id
                    WHERE bc.day_key = s.day_key
                      AND (ssl.library_id IS NULL OR COALESCE(csl.library_id, '') = ssl.library_id)
                ), 0)
            )
            WHEN COALESCE((SELECT d.story_generated_at FROM days d WHERE d.day_key = s.day_key), 0) > 0
            THEN (SELECT d.story_generated_at FROM days d WHERE d.day_key = s.day_key)
            ELSE COALESCE(ssl.updated_at, CAST(strftime('%s', 'now') AS REAL))
        END AS scene_ts
    FROM scenes s
    LEFT JOIN scene_source_libraries ssl ON ssl.scene_id = s.id
)
WHERE 1 = 1
GROUP BY lib_id, day_key
ON CONFLICT(library_id, day_key, scope) DO UPDATE SET
    snapshot_at = MAX(ingest_day_watermarks.snapshot_at, excluded.snapshot_at),
    updated_at = excluded.updated_at;

-- P1-2 (2/4): Initialize 'clusters' watermarks from existing burst_clusters.
INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
SELECT
    lib_id,
    day_key,
    'clusters',
    MAX(cluster_ts),
    CAST(strftime('%s', 'now') AS REAL)
FROM (
    SELECT
        COALESCE(
            csl.library_id,
            (
                SELECT psl.library_id
                FROM burst_cluster_members m
                JOIN photo_source_libraries psl ON psl.photo_id = m.photo_id
                WHERE m.cluster_id = bc.id
                LIMIT 1
            ),
            ''
        ) AS lib_id,
        bc.day_key AS day_key,
        bc.updated_at AS cluster_ts
    FROM burst_clusters bc
    LEFT JOIN cluster_source_libraries csl ON csl.cluster_id = bc.id
)
WHERE 1 = 1
GROUP BY lib_id, day_key
ON CONFLICT(library_id, day_key, scope) DO UPDATE SET
    snapshot_at = MAX(ingest_day_watermarks.snapshot_at, excluded.snapshot_at),
    updated_at = excluded.updated_at;

-- P1-2 (3/4): Initialize 'scenes' and 'clusters' watermarks for synced photo days (including days
-- where all older clusters/scenes were reconciled away before 0013 so stale replays cannot recreate them).
INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
SELECT
    COALESCE(psl.library_id, ''),
    p.day_key,
    'scenes',
    MAX(p.synced_at),
    CAST(strftime('%s', 'now') AS REAL)
FROM photos p
LEFT JOIN photo_source_libraries psl ON psl.photo_id = p.local_id
WHERE p.synced_at > 0
GROUP BY COALESCE(psl.library_id, ''), p.day_key
ON CONFLICT(library_id, day_key, scope) DO UPDATE SET
    snapshot_at = MAX(ingest_day_watermarks.snapshot_at, excluded.snapshot_at),
    updated_at = excluded.updated_at;

INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
SELECT
    COALESCE(psl.library_id, ''),
    p.day_key,
    'clusters',
    MAX(p.synced_at),
    CAST(strftime('%s', 'now') AS REAL)
FROM photos p
LEFT JOIN photo_source_libraries psl ON psl.photo_id = p.local_id
WHERE p.synced_at > 0
GROUP BY COALESCE(psl.library_id, ''), p.day_key
ON CONFLICT(library_id, day_key, scope) DO UPDATE SET
    snapshot_at = MAX(ingest_day_watermarks.snapshot_at, excluded.snapshot_at),
    updated_at = excluded.updated_at;

-- P1-2 (4/4): For days with story_generated_at > 0 and no library-scoped watermark yet, seed legacy '' floor.
INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
SELECT
    '',
    d.day_key,
    'scenes',
    d.story_generated_at,
    CAST(strftime('%s', 'now') AS REAL)
FROM days d
WHERE d.story_generated_at IS NOT NULL
  AND d.story_generated_at > 0
  AND NOT EXISTS (
      SELECT 1 FROM ingest_day_watermarks w
      WHERE w.day_key = d.day_key AND w.scope = 'scenes'
  )
ON CONFLICT(library_id, day_key, scope) DO UPDATE SET
    snapshot_at = MAX(ingest_day_watermarks.snapshot_at, excluded.snapshot_at),
    updated_at = excluded.updated_at;

INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
SELECT
    '',
    d.day_key,
    'clusters',
    d.story_generated_at,
    CAST(strftime('%s', 'now') AS REAL)
FROM days d
WHERE d.story_generated_at IS NOT NULL
  AND d.story_generated_at > 0
  AND NOT EXISTS (
      SELECT 1 FROM ingest_day_watermarks w
      WHERE w.day_key = d.day_key AND w.scope = 'clusters'
  )
ON CONFLICT(library_id, day_key, scope) DO UPDATE SET
    snapshot_at = MAX(ingest_day_watermarks.snapshot_at, excluded.snapshot_at),
    updated_at = excluded.updated_at;
