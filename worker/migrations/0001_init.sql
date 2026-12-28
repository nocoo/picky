CREATE TABLE IF NOT EXISTS photos (
    local_id           TEXT PRIMARY KEY NOT NULL,
    cloud_id           TEXT,
    asset_hash         TEXT NOT NULL UNIQUE,
    filename           TEXT NOT NULL,
    uti                TEXT,
    orig_bytes         INTEGER,
    creation_ts        REAL NOT NULL,
    capture_tz_offset  INTEGER NOT NULL DEFAULT 0,
    day_key            TEXT NOT NULL,
    month_day          TEXT NOT NULL,
    pixel_width        INTEGER NOT NULL,
    pixel_height       INTEGER NOT NULL,
    is_live_photo      INTEGER NOT NULL DEFAULT 0,
    is_screenshot      INTEGER NOT NULL DEFAULT 0,
    is_favorite        INTEGER NOT NULL DEFAULT 0,
    adjustments_state  INTEGER NOT NULL DEFAULT 0,
    burst_id           TEXT,
    can_delete         INTEGER NOT NULL DEFAULT 1,
    lat                REAL,
    lng                REAL,
    geo_cell_key       TEXT,
    place_label        TEXT,
    cloud_sync_tier    TEXT NOT NULL DEFAULT 'none',
    r2_thumb_key       TEXT,
    r2_preview_key     TEXT,
    asset_status       TEXT NOT NULL DEFAULT 'active',
    synced_at          REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_photos_day_ts ON photos(day_key, creation_ts);
CREATE INDEX IF NOT EXISTS idx_photos_month_day ON photos(month_day, day_key);
CREATE INDEX IF NOT EXISTS idx_photos_burst ON photos(burst_id) WHERE burst_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_photos_geo ON photos(geo_cell_key) WHERE geo_cell_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_photos_sync_tier ON photos(cloud_sync_tier, day_key);

CREATE TABLE IF NOT EXISTS geo_cache (
    geo_cell_key       TEXT PRIMARY KEY NOT NULL,
    lat                REAL NOT NULL,
    lng                REAL NOT NULL,
    country            TEXT,
    city               TEXT,
    district           TEXT,
    poi_name           TEXT,
    display_label      TEXT NOT NULL,
    resolved_at        REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS photo_vision_signals (
    photo_id           TEXT PRIMARY KEY NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    vision_version     INTEGER NOT NULL,
    aesthetics_score   REAL,
    is_utility         INTEGER,
    laplacian_512      REAL,
    face_count         INTEGER NOT NULL DEFAULT 0,
    max_face_quality   REAL,
    top_labels_json    TEXT,
    ocr_text           TEXT,
    computed_at        REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS photo_ai_analysis (
    photo_id           TEXT PRIMARY KEY NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    triage_model       TEXT NOT NULL,
    triage_prompt_ver  TEXT NOT NULL,
    effective_category TEXT NOT NULL,
    category_probs_json TEXT NOT NULL,
    blur_prob          REAL NOT NULL,
    pflaw_prob         REAL,
    qual_score         REAL NOT NULL,
    triage_at          REAL NOT NULL,
    caption_zh         TEXT,
    scene_tags_json    TEXT,
    caption_model      TEXT,
    captioned_at       REAL
);
CREATE INDEX IF NOT EXISTS idx_ai_category ON photo_ai_analysis(effective_category);

CREATE TABLE IF NOT EXISTS people (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    role_hint          TEXT,
    display_name       TEXT,
    external_alias     TEXT,
    relationship       TEXT,
    cover_face_id      INTEGER REFERENCES photo_faces(id) ON DELETE SET NULL,
    photo_count        INTEGER NOT NULL DEFAULT 0,
    source             TEXT NOT NULL DEFAULT 'local_cluster',
    created_at         REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_people_cover_face ON people(cover_face_id) WHERE cover_face_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS photo_faces (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    photo_id           TEXT NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    person_id          INTEGER REFERENCES people(id) ON DELETE SET NULL,
    bbox_x             REAL NOT NULL,
    bbox_y             REAL NOT NULL,
    bbox_w             REAL NOT NULL,
    bbox_h             REAL NOT NULL,
    capture_quality    REAL
);
CREATE INDEX IF NOT EXISTS idx_faces_photo ON photo_faces(photo_id);
CREATE INDEX IF NOT EXISTS idx_faces_person ON photo_faces(person_id);

CREATE TABLE IF NOT EXISTS days (
    day_key            TEXT PRIMARY KEY NOT NULL,
    month_day          TEXT NOT NULL,
    photo_count        INTEGER NOT NULL DEFAULT 0,
    pending_quiz_count INTEGER NOT NULL DEFAULT 0,
    sync_policy        TEXT NOT NULL DEFAULT 'inherit',
    place_summary      TEXT,
    cities_json        TEXT,
    story_title        TEXT,
    story_body         TEXT,
    key_activities_json TEXT,
    mood_tags_json     TEXT,
    highlight_ids_json TEXT,
    story_model        TEXT,
    story_tier         TEXT NOT NULL DEFAULT 'standard',
    story_generated_at REAL,
    triage_status      TEXT NOT NULL DEFAULT 'unstarted',
    reviewed_at        REAL
);
CREATE INDEX IF NOT EXISTS idx_days_month_day ON days(month_day, day_key);

CREATE TABLE IF NOT EXISTS scenes (
    id                 TEXT PRIMARY KEY NOT NULL,
    day_key            TEXT NOT NULL REFERENCES days(day_key) ON DELETE CASCADE,
    seq_index          INTEGER NOT NULL,
    start_ts           REAL NOT NULL,
    end_ts             REAL NOT NULL,
    center_lat         REAL,
    center_lng         REAL,
    place_label        TEXT,
    scene_title        TEXT,
    story_snippet      TEXT,
    decision_tip       TEXT,
    cover_photo_id     TEXT REFERENCES photos(local_id) ON DELETE SET NULL,
    photo_count        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_scenes_day ON scenes(day_key, seq_index);
CREATE INDEX IF NOT EXISTS idx_scenes_cover_photo ON scenes(cover_photo_id) WHERE cover_photo_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS scene_photos (
    scene_id           TEXT NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
    photo_id           TEXT NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    PRIMARY KEY (scene_id, photo_id)
);
CREATE INDEX IF NOT EXISTS idx_scene_photos_photo ON scene_photos(photo_id);

CREATE TABLE IF NOT EXISTS burst_clusters (
    id                     TEXT PRIMARY KEY NOT NULL,
    day_key                TEXT NOT NULL REFERENCES days(day_key) ON DELETE CASCADE,
    scene_id               TEXT REFERENCES scenes(id) ON DELETE SET NULL,
    kind                   TEXT NOT NULL,
    start_ts               REAL NOT NULL,
    span_sec               REAL NOT NULL,
    photo_count            INTEGER NOT NULL,
    distinct_multi         REAL,
    recommended_keep_count INTEGER NOT NULL DEFAULT 1,
    winner_photo_id        TEXT REFERENCES photos(local_id) ON DELETE SET NULL,
    winner_confidence      REAL,
    stage2_model           TEXT,
    cluster_status         TEXT NOT NULL DEFAULT 'pending',
    updated_at             REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_burst_clusters_day ON burst_clusters(day_key);
CREATE INDEX IF NOT EXISTS idx_burst_clusters_scene ON burst_clusters(scene_id) WHERE scene_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_burst_clusters_winner ON burst_clusters(winner_photo_id) WHERE winner_photo_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS burst_cluster_members (
    cluster_id         TEXT NOT NULL REFERENCES burst_clusters(id) ON DELETE CASCADE,
    photo_id           TEXT NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    rank_order         INTEGER NOT NULL,
    choice_prob        REAL,
    rank_score         REAL,
    sharp_score        REAL,
    expr_score         REAL,
    redundant_prob     REAL,
    recommended_keep   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (cluster_id, photo_id)
);
CREATE INDEX IF NOT EXISTS idx_burst_members_photo ON burst_cluster_members(photo_id);

CREATE TABLE IF NOT EXISTS delete_jobs (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    requested_at       REAL NOT NULL,
    requested_by       TEXT NOT NULL,
    status             TEXT NOT NULL DEFAULT 'queued',
    photo_count        INTEGER NOT NULL,
    estimated_bytes    INTEGER NOT NULL DEFAULT 0,
    executed_at        REAL,
    error_message      TEXT
);

CREATE TABLE IF NOT EXISTS triage_decisions (
    photo_id           TEXT PRIMARY KEY NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    decision           TEXT NOT NULL DEFAULT 'pending',
    decided_by         TEXT NOT NULL DEFAULT 'ai',
    source_quiz_id     TEXT,
    delete_job_id      INTEGER REFERENCES delete_jobs(id) ON DELETE SET NULL,
    decided_at         REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_state ON triage_decisions(decision);
CREATE INDEX IF NOT EXISTS idx_decisions_delete_job ON triage_decisions(delete_job_id) WHERE delete_job_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS shared_albums (
    id                 TEXT PRIMARY KEY NOT NULL,
    slug               TEXT NOT NULL UNIQUE,
    title              TEXT NOT NULL,
    description        TEXT,
    access_policy_note TEXT,
    expires_at         REAL,
    is_revoked         INTEGER NOT NULL DEFAULT 0,
    created_at         REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS shared_album_photos (
    album_id           TEXT NOT NULL REFERENCES shared_albums(id) ON DELETE CASCADE,
    photo_id           TEXT NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    seq_index          INTEGER NOT NULL,
    r2_share_key       TEXT,
    PRIMARY KEY (album_id, photo_id)
);
CREATE INDEX IF NOT EXISTS idx_shared_album_photos_photo ON shared_album_photos(photo_id);

CREATE TABLE IF NOT EXISTS bridge_devices (
    device_id          TEXT PRIMARY KEY NOT NULL,
    bridge_url         TEXT NOT NULL,
    secret_ciphertext  TEXT NOT NULL,
    last_seen_at       REAL NOT NULL,
    rotated_at         REAL NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
    photo_id UNINDEXED,
    day_key,
    place_label,
    people_names,
    caption_zh,
    scene_tags,
    story_text,
    ocr_text,
    tokenize = 'unicode61'
);
