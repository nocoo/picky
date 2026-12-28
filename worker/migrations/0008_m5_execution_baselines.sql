-- Picky M5 Round 6 execution snapshot baselines & atomic ingest scratch tables
-- Strictly idempotent CREATE TABLE IF NOT EXISTS for repeat-execution safety.

CREATE TABLE IF NOT EXISTS delete_job_execution_baselines (
  job_id              INTEGER NOT NULL REFERENCES delete_jobs(id) ON DELETE CASCADE,
  photo_id            TEXT NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
  synced_at_at_consume INTEGER NOT NULL,
  PRIMARY KEY (job_id, photo_id)
);

CREATE TABLE IF NOT EXISTS ingest_affected_days_scratch (
  mutation_id         TEXT NOT NULL,
  day_key             TEXT NOT NULL,
  PRIMARY KEY (mutation_id, day_key)
);

CREATE TABLE IF NOT EXISTS ingest_cluster_members_scratch (
  mutation_id         TEXT NOT NULL,
  cluster_id          TEXT NOT NULL,
  photo_id            TEXT NOT NULL,
  PRIMARY KEY (mutation_id, cluster_id, photo_id)
);
