-- 0010_m5_reconcile_sessions.sql
-- Server-issued single-use reconciliation sessions binding photo synced_at baselines to a
-- cryptographically signed Bridge reconcile-proof-v3 (Round 8 P1-3).

CREATE TABLE IF NOT EXISTS delete_job_reconcile_sessions (
    reconcile_token      TEXT PRIMARY KEY NOT NULL,
    job_id               INTEGER NOT NULL REFERENCES delete_jobs(id) ON DELETE CASCADE,
    execution_nonce      TEXT NOT NULL,
    device_id            TEXT,
    library_id           TEXT NOT NULL,
    photo_baselines_json TEXT NOT NULL,
    created_at           REAL NOT NULL,
    expires_at           INTEGER NOT NULL,
    consumed_at          INTEGER
);

CREATE INDEX IF NOT EXISTS idx_reconcile_sessions_job
    ON delete_job_reconcile_sessions(job_id, expires_at);
