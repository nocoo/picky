-- 0011_m5_ingest_monotonic_and_library_scope.sql
-- Library ownership isolation for scenes & burst_clusters (Round 9 P1-2) and transactional scratch
-- tracking for actual triage_decisions mutations to keep idempotent replay CAS versions stable (P2-3).

CREATE TABLE IF NOT EXISTS scene_source_libraries (
    scene_id   TEXT PRIMARY KEY NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
    library_id TEXT NOT NULL,
    updated_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_scene_source_libraries_lib
    ON scene_source_libraries(library_id, scene_id);

CREATE TRIGGER IF NOT EXISTS trg_scene_source_libraries_immutable_owner
BEFORE UPDATE ON scene_source_libraries
WHEN OLD.library_id != NEW.library_id
BEGIN
    SELECT RAISE(ABORT, 'LIBRARY_MISMATCH');
END;

CREATE TABLE IF NOT EXISTS cluster_source_libraries (
    cluster_id TEXT PRIMARY KEY NOT NULL REFERENCES burst_clusters(id) ON DELETE CASCADE,
    library_id TEXT NOT NULL,
    updated_at REAL NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_cluster_source_libraries_lib
    ON cluster_source_libraries(library_id, cluster_id);

CREATE TRIGGER IF NOT EXISTS trg_cluster_source_libraries_immutable_owner
BEFORE UPDATE ON cluster_source_libraries
WHEN OLD.library_id != NEW.library_id
BEGIN
    SELECT RAISE(ABORT, 'LIBRARY_MISMATCH');
END;

CREATE TABLE IF NOT EXISTS ingest_triage_changed_scratch (
    mutation_id TEXT NOT NULL,
    photo_id    TEXT NOT NULL,
    PRIMARY KEY (mutation_id, photo_id)
);
