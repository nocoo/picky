-- Picky M5 Round 5 persistent source library ownership, cluster capacity guard & outcome digest
-- Strictly idempotent CREATE TABLE / TRIGGER IF NOT EXISTS & INSERT OR IGNORE for repeat-execution safety.

CREATE TABLE IF NOT EXISTS photo_source_libraries (
  photo_id          TEXT PRIMARY KEY REFERENCES photos(local_id) ON DELETE CASCADE,
  library_id        TEXT NOT NULL,
  updated_at        INTEGER NOT NULL
);

INSERT OR IGNORE INTO photo_source_libraries (photo_id, library_id, updated_at)
SELECT p.local_id, l.library_id, l.updated_at
FROM photos p
JOIN bridge_device_libraries l
  ON (SELECT COUNT(DISTINCT library_id) FROM bridge_device_libraries) = 1;

CREATE TABLE IF NOT EXISTS delete_job_final_outcomes (
  job_id            INTEGER PRIMARY KEY REFERENCES delete_jobs(id) ON DELETE CASCADE,
  final_status      TEXT NOT NULL CHECK (final_status IN ('completed', 'failed')),
  result_digest     TEXT NOT NULL,
  finalized_at      INTEGER NOT NULL
);

CREATE TRIGGER IF NOT EXISTS trg_burst_cluster_members_max_200
AFTER INSERT ON burst_cluster_members
WHEN (SELECT COUNT(*) FROM burst_cluster_members WHERE cluster_id = NEW.cluster_id) > 200
BEGIN
  SELECT RAISE(ABORT, 'CLUSTER_MEMBER_LIMIT_EXCEEDED');
END;
