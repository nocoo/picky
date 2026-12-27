# 05 · 本地 SQLite 数据模型、增量同步与持久化设计

> 状态：`v0.1-draft`（2026-12-28，面向 10 万级照片库与回忆故事持久化的本地 SQLite 架构）

---

## 1. 存储选型与核心原则

1. **零第三方依赖直连系统 `libsqlite3`**：
   - macOS 内置高性能 SQLite（含 `FTS5` 全文检索与 JSON1 扩展），在 SwiftPM 中通过 `import SQLite3` 封装轻量并发安全 Actor（`PickySQLiteStore`），不引入重型 ORM 或外部二进制依赖。
2. **数据路径与并发配置**：
   - 主库位置：`~/Library/Application Support/Picky/picky.sqlite`（权限 `0700` 目录 + `0600` 文件）；
   - 开启 `PRAGMA journal_mode = WAL;`、`PRAGMA synchronous = NORMAL;`、`PRAGMA foreign_keys = ON;`、`PRAGMA busy_timeout = 5000;`，保证后台增量扫描写库与前台 Lightroom 界面丝滑读取互不阻塞；
   - 严格区分元数据/AI 结果与大体积二进制缓存：缩略图磁盘缓存放 `~/Library/Caches/Picky/thumbs/`（可随时清空重建，不污染数据库体积）。
3. **只读映射，绝不越权**：
   - SQLite 以 `PHAsset.localIdentifier` 作为照片主键，同时记录 `PHCloudIdentifier`（可选跨设备重定位），所有删除操作完成后更新本地状态字段，绝不直接写入 Apple Photos 内部数据库。

---

## 2. 实体关系总览（ER 图）

```mermaid
erDiagram
    days ||--o{ scenes : "contains"
    days ||--o{ photos : "groups_by_capture_day"
    scenes ||--o{ scene_photos : "includes"
    photos ||--o{ scene_photos : "belongs_to"
    photos ||--o| photo_vision_signals : "has"
    photos ||--o| photo_ai_analysis : "has"
    photos ||--o{ photo_faces : "detects"
    people ||--o{ photo_faces : "identifies"
    burst_clusters ||--o{ burst_cluster_members : "contains"
    photos ||--o{ burst_cluster_members : "member_of"
    photos ||--o| triage_decisions : "has_current_decision"
    commit_batches ||--o{ triage_decisions : "committed_in"
```

---

## 3. 核心表结构设计（DDL 草案）

### 3.1 照片基础元数据与地理时间信息（`photos` & `geo_cache`）

```sql
CREATE TABLE photos (
    local_id           TEXT PRIMARY KEY,        -- PHAsset.localIdentifier
    cloud_id           TEXT,                    -- PHCloudIdentifier (optional)
    filename           TEXT NOT NULL,           -- extendedMetadata.originalFilename
    creation_ts        REAL NOT NULL,           -- Unix timestamp (UTC)
    capture_tz_offset  INTEGER NOT NULL DEFAULT 0, -- 拍摄地时区偏移(秒)
    day_key            TEXT NOT NULL,           -- 本地拍摄日 YYYY-MM-DD
    pixel_width        INTEGER NOT NULL,
    pixel_height       INTEGER NOT NULL,
    media_subtypes     INTEGER NOT NULL DEFAULT 0,
    is_live_photo      INTEGER NOT NULL DEFAULT 0,
    is_screenshot      INTEGER NOT NULL DEFAULT 0,
    is_favorite        INTEGER NOT NULL DEFAULT 0,
    adjustments_state  INTEGER NOT NULL DEFAULT 0, -- 0=none, 2=user, 3=cameraAuto
    burst_id           TEXT,
    can_delete         INTEGER NOT NULL DEFAULT 1,
    lat                REAL,                    -- GPS 纬度
    lng                REAL,                    -- GPS 经度
    geo_cell_key       TEXT,                    -- 约 100m 精度网格键，关联 geo_cache
    place_label        TEXT,                    -- 逆地理编码地点简称（如“朝阳区 · 某餐厅”）
    asset_status       TEXT NOT NULL DEFAULT 'active', -- active / deleted_externally / committed_delete
    synced_at          REAL NOT NULL
);
CREATE INDEX idx_photos_day_ts ON photos(day_key, creation_ts);
CREATE INDEX idx_photos_burst ON photos(burst_id) WHERE burst_id IS NOT NULL;
CREATE INDEX idx_photos_geo ON photos(geo_cell_key) WHERE geo_cell_key IS NOT NULL;

CREATE TABLE geo_cache (
    geo_cell_key       TEXT PRIMARY KEY,        -- round(lat, 3) + "," + round(lng, 3) (~110m)
    lat                REAL NOT NULL,
    lng                REAL NOT NULL,
    country            TEXT,
    city               TEXT,
    district           TEXT,
    poi_name           TEXT,
    display_label      TEXT NOT NULL,           -- 展示用简洁中文地名
    resolved_at        REAL NOT NULL
);
```

> **GPS 逆地理编码省流设计**：将 GPS 经纬度按 `~110m` 网格量化为 `geo_cell_key`，同一家餐厅/公园/家里拍的数千张照片只需逆地理编码**一次**并永久缓存在 `geo_cache`，规避 Apple `CLGeocoder` 限流。

### 3.2 本地 Apple Vision 信号（`photo_vision_signals`）

```sql
CREATE TABLE photo_vision_signals (
    photo_id           TEXT PRIMARY KEY REFERENCES photos(local_id) ON DELETE CASCADE,
    vision_version     INTEGER NOT NULL,
    aesthetics_score   REAL,                    -- VNCalculateImageAestheticsScoresRequest [-1, 1]
    is_utility         INTEGER,                 -- 0 / 1
    laplacian_512      REAL,
    face_count         INTEGER NOT NULL DEFAULT 0,
    max_face_quality   REAL,
    top_labels_json    TEXT,                    -- ["people:0.90", "child:0.86", ...]
    ocr_text           TEXT,                    -- 可选文档/截屏 OCR 文本
    feature_print_blob BLOB,                    -- 序列化 VNFeaturePrintObservation (Rev 2)
    computed_at        REAL NOT NULL
);
```

### 3.3 多模态 AI 分类与画面描述（`photo_ai_analysis`）

```sql
CREATE TABLE photo_ai_analysis (
    photo_id           TEXT PRIMARY KEY REFERENCES photos(local_id) ON DELETE CASCADE,
    triage_model       TEXT NOT NULL,           -- e.g. gemini-decision-2
    triage_prompt_ver  TEXT NOT NULL,           -- e.g. v3 / v4
    effective_category TEXT NOT NULL,           -- people / food / document / screenshot / scenery_life / accidental
    category_probs_json TEXT NOT NULL,
    blur_prob          REAL NOT NULL,
    pflaw_prob         REAL,
    qual_score         REAL NOT NULL,           -- 0.0 .. 4.0
    triage_at          REAL NOT NULL,
    -- 画面内容描述层（可延迟/按需由本地 MLX 或云端 Batch 补齐）
    caption_zh         TEXT,                    -- 中文一句话描述
    scene_tags_json    TEXT,                    -- ["室内", "聚餐", "亲子"]
    caption_model      TEXT,                    -- e.g. qwen3-vl-4b-mlx / gemini-3.5-flash-lite
    captioned_at       REAL
);
CREATE INDEX idx_ai_category ON photo_ai_analysis(effective_category);
```

### 3.4 人物识别与人脸聚类（`people` & `photo_faces`）

```sql
CREATE TABLE people (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    name               TEXT,                    -- NULL 表示未命名人物簇（如“待命名 #1”）
    relationship       TEXT,                    -- 可选（如“家人”“朋友”，辅助故事生成）
    cover_face_id      INTEGER,
    photo_count        INTEGER NOT NULL DEFAULT 0,
    source             TEXT NOT NULL DEFAULT 'local_cluster', -- local_cluster / photos_sqlite_import
    created_at         REAL NOT NULL
);

CREATE TABLE photo_faces (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    photo_id           TEXT NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    person_id          INTEGER REFERENCES people(id) ON DELETE SET NULL,
    bbox_x             REAL NOT NULL,
    bbox_y             REAL NOT NULL,
    bbox_w             REAL NOT NULL,
    bbox_h             REAL NOT NULL,
    capture_quality    REAL,
    embedding_blob     BLOB                     -- 512-dim float16 人脸向量 (1 KB/人脸)
);
CREATE INDEX idx_faces_photo ON photo_faces(photo_id);
CREATE INDEX idx_faces_person ON photo_faces(person_id);
```

### 3.5 按天回忆、日内场景章节与故事层（`days`, `scenes`, `scene_photos`）

```sql
CREATE TABLE days (
    day_key            TEXT PRIMARY KEY,        -- YYYY-MM-DD
    photo_count        INTEGER NOT NULL DEFAULT 0,
    pending_quiz_count INTEGER NOT NULL DEFAULT 0,
    place_summary      TEXT,                    -- 如 “朝阳区 · 家中”
    story_title        TEXT,                    -- 如 “周末餐厅亲子聚餐”
    story_body         TEXT,                    -- 2-3 句回忆导览
    story_model        TEXT,
    story_generated_at REAL,
    triage_status      TEXT NOT NULL DEFAULT 'unstarted', -- unstarted / in_progress / completed
    reviewed_at        REAL
);

CREATE TABLE scenes (
    id                 TEXT PRIMARY KEY,        -- e.g. 2026-11-28#01
    day_key            TEXT NOT NULL REFERENCES days(day_key) ON DELETE CASCADE,
    seq_index          INTEGER NOT NULL,
    start_ts           REAL NOT NULL,
    end_ts             REAL NOT NULL,
    center_lat         REAL,
    center_lng         REAL,
    place_label        TEXT,
    scene_title        TEXT,                    -- 如 “中午 11:58 · 餐厅聚餐”
    story_snippet      TEXT,
    cover_photo_id     TEXT REFERENCES photos(local_id) ON DELETE SET NULL,
    photo_count        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_scenes_day ON scenes(day_key, seq_index);

CREATE TABLE scene_photos (
    scene_id           TEXT NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
    photo_id           TEXT NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    PRIMARY KEY (scene_id, photo_id)
);
```

### 3.6 连拍聚类与多张推荐（`burst_clusters` & `burst_cluster_members`）

```sql
CREATE TABLE burst_clusters (
    id                     TEXT PRIMARY KEY,    -- e.g. 2026-11-28#c01
    day_key                TEXT NOT NULL REFERENCES days(day_key) ON DELETE CASCADE,
    scene_id               TEXT REFERENCES scenes(id) ON DELETE SET NULL,
    kind                   TEXT NOT NULL,       -- system_burst / hybrid_burst
    start_ts               REAL NOT NULL,
    span_sec               REAL NOT NULL,
    photo_count            INTEGER NOT NULL,
    distinct_multi         REAL,                -- Stage 2 多动作差异度 [0, 1]
    recommended_keep_count INTEGER NOT NULL DEFAULT 1,
    winner_photo_id        TEXT REFERENCES photos(local_id) ON DELETE SET NULL,
    winner_confidence      REAL,
    stage2_model           TEXT,
    cluster_status         TEXT NOT NULL DEFAULT 'pending', -- pending / decided
    updated_at             REAL NOT NULL
);

CREATE TABLE burst_cluster_members (
    cluster_id         TEXT NOT NULL REFERENCES burst_clusters(id) ON DELETE CASCADE,
    photo_id           TEXT NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    rank_order         INTEGER NOT NULL,        -- 0 = 最佳, 1 = 次佳...
    choice_prob        REAL,
    rank_score         REAL,
    sharp_score        REAL,
    expr_score         REAL,
    redundant_prob     REAL,                    -- v4: 与最佳照的冗余度
    recommended_keep   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (cluster_id, photo_id)
);
```

### 3.7 决策状态、提交审计与全文检索（`triage_decisions`, `commit_batches`, `memory_fts`）

```sql
CREATE TABLE commit_batches (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    committed_at       REAL NOT NULL,
    deleted_count      INTEGER NOT NULL,
    estimated_bytes    INTEGER NOT NULL DEFAULT 0,
    status             TEXT NOT NULL            -- succeeded / cancelled / failed
);

CREATE TABLE triage_decisions (
    photo_id           TEXT PRIMARY KEY REFERENCES photos(local_id) ON DELETE CASCADE,
    decision           TEXT NOT NULL DEFAULT 'pending', -- pending / keep / staged_delete / committed_delete / skipped
    decided_by         TEXT NOT NULL DEFAULT 'ai',      -- ai / user
    source_quiz_id     TEXT,                    -- 关联题目（cluster_id 或单张题 ID）
    commit_batch_id    INTEGER REFERENCES commit_batches(id) ON DELETE SET NULL,
    decided_at         REAL NOT NULL
);
CREATE INDEX idx_decisions_state ON triage_decisions(decision);

-- SQLite FTS5 虚表：支持毫秒级检索地点、故事、画面描述、人物与 OCR 文字
CREATE VIRTUAL TABLE memory_fts USING fts5(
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

CREATE TABLE sync_state (
    key                TEXT PRIMARY KEY,        -- e.g. persistent_change_token, last_full_scan_ts
    value_blob         BLOB,
    value_text         TEXT,
    updated_at         REAL NOT NULL
);
```

---

## 4. 增量同步与性能保证

1. **首次建库 vs 日常增量**：
   - 利用 PhotoKit **`PHPersistentChangeToken`**（存入 `sync_state`）追踪图库增量变化：下次打开 Picky 时，只拉取新增/修改/外部已删的照片，毫秒级完成同步；
   - 已标为 `keep` 且确认完毕的连拍组和日期，不会因模型微调被反复打扰重新出题。
2. **数据体积估算（66,795 张全库）**：
   - 基础元数据 + Vision 数值 + AI JSON + 故事 + 决策 ≈ `~80–120 MB`；
   - `FeaturePrint` 向量（若仅保留最近 90 天或按日窗口计算后裁剪，否则每张 ~8 KB ≈ 530 MB）可按需定期清理已固化旧日期的原始特征向量，保持 `picky.sqlite` 常态 `< 150 MB`。
