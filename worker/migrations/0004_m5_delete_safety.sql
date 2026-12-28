-- M5 fail-closed deletion leases, persistent user protection overrides, and CAS triage versions.
-- 100% idempotent CREATE TABLE / INDEX IF NOT EXISTS so migrations can be safely re-verified.

CREATE TABLE IF NOT EXISTS delete_job_leases (
    job_id                  INTEGER PRIMARY KEY NOT NULL REFERENCES delete_jobs(id) ON DELETE CASCADE,
    creation_token          TEXT NOT NULL UNIQUE,
    claimed_by              TEXT,
    execution_token         TEXT,
    claimed_at              REAL,
    completion_mutation_id  TEXT
);
CREATE INDEX IF NOT EXISTS idx_delete_job_leases_mutation
    ON delete_job_leases(completion_mutation_id)
    WHERE completion_mutation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS photo_protection_overrides (
    photo_id                TEXT PRIMARY KEY NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    user_favorite           INTEGER NOT NULL DEFAULT 1,
    updated_at              REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS triage_decision_versions (
    photo_id                TEXT PRIMARY KEY NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    version                 INTEGER NOT NULL DEFAULT 1,
    last_mutation_id        TEXT,
    updated_at              REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_triage_versions_mutation
    ON triage_decision_versions(last_mutation_id)
    WHERE last_mutation_id IS NOT NULL;
