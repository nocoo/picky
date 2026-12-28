-- M5 Round 2 safety hardening:
-- 1. photo_safety_state: durable explicit_protected flag (highest priority over user stage_delete)
--    and monotonic deleted_at timestamp (prevents stale ingest snapshots from resurrecting deleted assets).
-- 2. delete_job_recovery: idempotent claim recovery key & protection_invalidated flag for running leases.

CREATE TABLE IF NOT EXISTS photo_safety_state (
    photo_id                TEXT PRIMARY KEY NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    explicit_protected      INTEGER NOT NULL DEFAULT 0,
    explicit_protected_at   REAL,
    deleted_at              REAL,
    updated_at              REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS delete_job_recovery (
    job_id                  INTEGER PRIMARY KEY NOT NULL REFERENCES delete_jobs(id) ON DELETE CASCADE,
    claim_idempotency_key   TEXT NOT NULL UNIQUE,
    phase                   TEXT NOT NULL DEFAULT 'claimed',
    protection_invalidated  INTEGER NOT NULL DEFAULT 0,
    updated_at              REAL NOT NULL
);
