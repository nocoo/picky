-- Picky M5 Round 4 execution binding & persistent Apple Photos library identity
-- Strictly idempotent CREATE TABLE IF NOT EXISTS for repeat-execution safety.

CREATE TABLE IF NOT EXISTS delete_job_executions (
  job_id           INTEGER PRIMARY KEY REFERENCES delete_jobs(id) ON DELETE CASCADE,
  device_id        TEXT    NOT NULL,
  execution_nonce  TEXT    NOT NULL,
  library_id       TEXT    NOT NULL,
  consumed_at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bridge_device_libraries (
  device_id        TEXT PRIMARY KEY REFERENCES bridge_devices(device_id) ON DELETE CASCADE,
  library_id       TEXT    NOT NULL,
  updated_at       INTEGER NOT NULL
);
