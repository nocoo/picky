# 05 · 云端 D1/R2 数据模型、分级同步、共库规范与 Day-Memory API

> 状态：`v0.2-draft`（2026-12-28，确立 Cloudflare D1 单一权威库、R2 轻量化预览、本机桥安全鉴权、Dev/Prod 共库策略与对外 Day-Memory API 契约）

---

## 1. 存储分层与单一权威真相源原则

| 物理存储 | 承担职责 | 权威性 | 容量量级（66,795 张） |
| --- | --- | --- | --- |
| **Apple Photos / iCloud** | 653.19 GB 原始照片/HEIC/RAW/Live/视频与真实删除回收站 | **原图与物理删除唯一真相源** | 653.19 GB（已有，零新增成本） |
| **Cloudflare D1（SQLite）** | 照片元数据、GPS 地点缓存、Vision/AI 标注、人物、日/场景故事、连拍聚类、筛选决策、待删任务队列与 FTS5 索引 | **结构化记忆与业务状态唯一权威源** | 约 `80–150 MB`（D1 免费 5 GB 额度绰绰有余） |
| **Cloudflare R2** | 512px WebP 缩略图 + 用户选定同步的 1600px 压缩高清 WebP 预览 + 精选外部分享图 | **云端轻量化只读媒体缓存** | 全库 512px 约 **3.0 GB**（免费 10 GB 内，**\$0/月**）；1–5 万张压缩高清约 **2–10 GB**（\$0–\$0.19/月） |
| **Mac 本机薄缓存** | `PHPersistentChangeToken` 游标、本机桥配对密钥、可随时清空的临时缩略图磁盘缓存 | **可重建薄缓存（无业务真相）** | `< 200 MB`（无 FeaturePrint 长驻膨胀） |

> **为什么不再做“本地 SQLite + 云端数据库双向同步”？**
> 一旦本地与云端各自写入决策/标签/故事，就会立刻掉入离线冲突合并、增量版本号与墓碑清理的工程泥潭。全部业务真相统一落在云端 **D1** 后，浏览器（多端）与本机 `PickyBridge` 均只与同一套 Workers API 交互，复杂度下降一个数量级。

---

## 2. 云端预览分级同步策略与 R2 成本测算

用户可以在全局策略与「每一天」的粒度上自由掌控哪些照片上传预览到 R2（**绝不上传 653 GB 原始大图与视频**）：

| `cloud_sync_tier` 档位 | R2 上传内容 | 单张体积（WebP） | 适用场景与默认策略 |
| --- | --- | --- | --- |
| **`none`** | 不上传任何图片，仅同步元数据、GPS、AI 描述与日故事至 D1 | `0 KB` | 隐私极高或仅需文字回忆的日期；离开 Mac 时显示文字卡片占位 |
| **`thumb_only`** | 仅上传 `512px`（长边）WebP 缩略图 | `~40–50 KB` | **推荐全库默认基线**：66,795 张全库仅 **~3.0 GB**，完全落在 R2 10 GB 免费额度内（**\$0/月**），手机随时可翻 24 年全部历史时间线与「历史上的今天」 |
| **`hd_preview`** | 上传 `512px` 缩略图 + `1600px` 压缩高清 WebP（默认仅传非废片/保留照） | `~180–250 KB` | **推荐用于近 1 年、收藏照、以及用户手动点选的旅行/重要日**：10,000 张仅 ~2 GB，即使 50,000 张保留照也仅 ~10 GB（R2 标准存储自 2027 年起按 `\$0.0185/GB·mo` 计费、零出网费，月费 `< \$0.20`） |

**R2 对象键规划（内容不可变 + 长期边缘缓存）**：
- 缩略图：`thumbs/{day_key}/{asset_hash}_512.webp`
- 压缩高清：`previews/{day_key}/{asset_hash}_1600.webp`
- 精选外部分享：`shares/{share_id}/{asset_hash}_2048.webp`
- 所有 R2 访问经 Cloudflare Worker 校验 **CF Access JWT** 后签发流式响应或短效签名 URL，R2 Bucket 永不对公网匿名公开。

---

## 3. Cloudflare D1 核心数据模型（DDL 草案）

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
    photos ||--o| triage_decisions : "has_decision"
    delete_jobs ||--o{ triage_decisions : "executes"
    shared_albums ||--o{ shared_album_photos : "publishes"
    photos ||--o{ shared_album_photos : "included_in"
```

### 3.1 照片主表与地理缓存（`photos` & `geo_cache`）

```sql
CREATE TABLE photos (
    local_id           TEXT PRIMARY KEY,        -- PHAsset.localIdentifier
    cloud_id           TEXT,                    -- PHCloudIdentifier
    asset_hash         TEXT NOT NULL UNIQUE,    -- 短稳定哈希，用于 URL 与 R2 对象键
    filename           TEXT NOT NULL,           -- extendedMetadata.originalFilename
    uti                TEXT,                    -- public.heic / public.jpeg / com.adobe.raw-image
    orig_bytes         INTEGER,                 -- PHAssetResource.dataSize
    creation_ts        REAL NOT NULL,           -- Unix timestamp (UTC)
    capture_tz_offset  INTEGER NOT NULL DEFAULT 0,
    day_key            TEXT NOT NULL,           -- 本地拍摄日 YYYY-MM-DD
    month_day          TEXT NOT NULL,           -- MM-DD，专用于「历史上的今天」索引查询
    pixel_width        INTEGER NOT NULL,
    pixel_height       INTEGER NOT NULL,
    is_live_photo      INTEGER NOT NULL DEFAULT 0,
    is_screenshot      INTEGER NOT NULL DEFAULT 0,
    is_favorite        INTEGER NOT NULL DEFAULT 0,
    adjustments_state  INTEGER NOT NULL DEFAULT 0, -- 0=none, 2=user, 3=cameraAuto
    burst_id           TEXT,
    can_delete         INTEGER NOT NULL DEFAULT 1,
    lat                REAL,
    lng                REAL,
    geo_cell_key       TEXT,                    -- ~110m 网格键
    place_label        TEXT,
    -- 云端预览同步状态
    cloud_sync_tier    TEXT NOT NULL DEFAULT 'none', -- none / thumb_only / hd_preview
    r2_thumb_key       TEXT,
    r2_preview_key     TEXT,
    asset_status       TEXT NOT NULL DEFAULT 'active', -- active / deleted_externally / committed_delete
    synced_at          REAL NOT NULL
);
CREATE INDEX idx_photos_day_ts ON photos(day_key, creation_ts);
CREATE INDEX idx_photos_month_day ON photos(month_day, day_key);
CREATE INDEX idx_photos_burst ON photos(burst_id) WHERE burst_id IS NOT NULL;
CREATE INDEX idx_photos_geo ON photos(geo_cell_key) WHERE geo_cell_key IS NOT NULL;
CREATE INDEX idx_photos_sync_tier ON photos(cloud_sync_tier, day_key);

CREATE TABLE geo_cache (
    geo_cell_key       TEXT PRIMARY KEY,        -- round(lat, 3) + "," + round(lng, 3) (~110m)
    lat                REAL NOT NULL,
    lng                REAL NOT NULL,
    country            TEXT,
    city               TEXT,
    district           TEXT,
    poi_name           TEXT,
    display_label      TEXT NOT NULL,
    resolved_at        REAL NOT NULL
);
```

### 3.2 本地 Vision 数值信号与多模态 AI 分析（`photo_vision_signals` & `photo_ai_analysis`）

> 注：高体积的 `VNFeaturePrintObservation`（~8 KB/张）仅在 Mac 本机扫描窗口内用于计算成对相似度矩阵，**不上传 D1**，保持 D1 轻盈高速。

```sql
CREATE TABLE photo_vision_signals (
    photo_id           TEXT PRIMARY KEY REFERENCES photos(local_id) ON DELETE CASCADE,
    vision_version     INTEGER NOT NULL,
    aesthetics_score   REAL,                    -- [-1, 1]
    is_utility         INTEGER,                 -- 0 / 1
    laplacian_512      REAL,
    face_count         INTEGER NOT NULL DEFAULT 0,
    max_face_quality   REAL,
    top_labels_json    TEXT,
    ocr_text           TEXT,
    computed_at        REAL NOT NULL
);

CREATE TABLE photo_ai_analysis (
    photo_id           TEXT PRIMARY KEY REFERENCES photos(local_id) ON DELETE CASCADE,
    triage_model       TEXT NOT NULL,           -- gemini-decision-2
    triage_prompt_ver  TEXT NOT NULL,           -- v3 / v4
    effective_category TEXT NOT NULL,           -- people / food / document / screenshot / scenery_life / accidental
    category_probs_json TEXT NOT NULL,
    blur_prob          REAL NOT NULL,
    pflaw_prob         REAL,
    qual_score         REAL NOT NULL,
    triage_at          REAL NOT NULL,
    caption_zh         TEXT,                    -- Tier 2 (gpt-6-luna / terra) 中文一句话描述
    scene_tags_json    TEXT,                    -- ["室内", "聚餐", "亲子"]
    caption_model      TEXT,
    captioned_at       REAL
);
CREATE INDEX idx_ai_category ON photo_ai_analysis(effective_category);
```

### 3.3 人物识别、按天回忆与场景章节（`people`, `photo_faces`, `days`, `scenes`, `scene_photos`）

```sql
CREATE TABLE people (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    role_hint          TEXT,                    -- 模型/聚类识别语义角色（如 child / mother / grandparent）
    display_name       TEXT,                    -- 界面与故事展示的真实昵称（NULL 表示待命名簇）
    external_alias     TEXT,                    -- 对外分享或 API 可选脱敏代称（external 模式严格按 external_alias -> role_hint -> 未命名回退，永不泄露 display_name）
    relationship       TEXT,                    -- 如 家人 / 朋友
    cover_face_id      INTEGER,
    photo_count        INTEGER NOT NULL DEFAULT 0,
    source             TEXT NOT NULL DEFAULT 'local_cluster',
    created_at         REAL NOT NULL
);

-- 角色→昵称动态映射规则：
-- AI 生成故事与描述时使用 {{p:<person_id>}} 占位符落库，前端与 Day-Memory API 按 people.display_name
-- （或 external_alias）实时渲染；随时修改任意人物昵称即可零 Token 重跑瞬间刷新全库历史故事。

CREATE TABLE photo_faces (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    photo_id           TEXT NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    person_id          INTEGER REFERENCES people(id) ON DELETE SET NULL,
    bbox_x             REAL NOT NULL,
    bbox_y             REAL NOT NULL,
    bbox_w             REAL NOT NULL,
    bbox_h             REAL NOT NULL,
    capture_quality    REAL
);
CREATE INDEX idx_faces_photo ON photo_faces(photo_id);
CREATE INDEX idx_faces_person ON photo_faces(person_id);

CREATE TABLE days (
    day_key            TEXT PRIMARY KEY,        -- YYYY-MM-DD
    month_day          TEXT NOT NULL,           -- MM-DD（「历史上的今天」直查）
    photo_count        INTEGER NOT NULL DEFAULT 0,
    pending_quiz_count INTEGER NOT NULL DEFAULT 0,
    sync_policy        TEXT NOT NULL DEFAULT 'inherit', -- inherit / none / thumb_only / hd_preview
    place_summary      TEXT,                    -- 如 “朝阳区某餐厅 · 家中”
    cities_json        TEXT,                    -- ["北京"]
    story_title        TEXT,
    story_body         TEXT,                    -- 2-3 句客观温暖还原叙事
    key_activities_json TEXT,                   -- ["家庭午餐", "休息区照料"]
    mood_tags_json     TEXT,                    -- ["温馨", "亲子"]
    highlight_ids_json TEXT,                    -- 精选代表照 local_id 列表
    story_model        TEXT,                    -- auto/gpt-6.1-terra 或 auto/gemini-4-neon
    story_tier         TEXT NOT NULL DEFAULT 'standard', -- standard / refined
    story_generated_at REAL,
    triage_status      TEXT NOT NULL DEFAULT 'unstarted', -- unstarted / in_progress / completed
    reviewed_at        REAL
);
CREATE INDEX idx_days_month_day ON days(month_day, day_key);

CREATE TABLE scenes (
    id                 TEXT PRIMARY KEY,        -- e.g. 2026-11-28#01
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
CREATE INDEX idx_scenes_day ON scenes(day_key, seq_index);

CREATE TABLE scene_photos (
    scene_id           TEXT NOT NULL REFERENCES scenes(id) ON DELETE CASCADE,
    photo_id           TEXT NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    PRIMARY KEY (scene_id, photo_id)
);
```

### 3.4 连拍聚类、跨端筛选决策、待删任务队列与外部分享

```sql
CREATE TABLE burst_clusters (
    id                     TEXT PRIMARY KEY,
    day_key                TEXT NOT NULL REFERENCES days(day_key) ON DELETE CASCADE,
    scene_id               TEXT REFERENCES scenes(id) ON DELETE SET NULL,
    kind                   TEXT NOT NULL,       -- system_burst / hybrid_burst
    start_ts               REAL NOT NULL,
    span_sec               REAL NOT NULL,
    photo_count            INTEGER NOT NULL,
    distinct_multi         REAL,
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
    rank_order         INTEGER NOT NULL,
    choice_prob        REAL,
    rank_score         REAL,
    sharp_score        REAL,
    expr_score         REAL,
    redundant_prob     REAL,
    recommended_keep   INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (cluster_id, photo_id)
);

-- 跨端待删执行批次：外出在手机点确认 → 进入 queued → 回到 Mac 由 PickyBridge 认领执行 PhotoKit 删除
CREATE TABLE delete_jobs (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    requested_at       REAL NOT NULL,
    requested_by       TEXT NOT NULL,           -- web_remote / web_local
    status             TEXT NOT NULL DEFAULT 'queued', -- queued / claimed / succeeded / cancelled / failed
    photo_count        INTEGER NOT NULL,
    estimated_bytes    INTEGER NOT NULL DEFAULT 0,
    executed_at        REAL,
    error_message      TEXT
);

CREATE TABLE triage_decisions (
    photo_id           TEXT PRIMARY KEY REFERENCES photos(local_id) ON DELETE CASCADE,
    decision           TEXT NOT NULL DEFAULT 'pending', -- pending / keep / staged_delete / queued_delete / committed_delete / skipped
    decided_by         TEXT NOT NULL DEFAULT 'ai',      -- ai / user
    source_quiz_id     TEXT,
    delete_job_id      INTEGER REFERENCES delete_jobs(id) ON DELETE SET NULL,
    decided_at         REAL NOT NULL
);
CREATE INDEX idx_decisions_state ON triage_decisions(decision);

-- 受 CF Access 保护的外部分享精选相册（L4 能力，预留表结构）
CREATE TABLE shared_albums (
    id                 TEXT PRIMARY KEY,
    slug               TEXT NOT NULL UNIQUE,
    title              TEXT NOT NULL,
    description        TEXT,
    access_policy_note TEXT,                    -- 关联的 CF Access 邮箱白名单备注
    expires_at         REAL,
    is_revoked         INTEGER NOT NULL DEFAULT 0,
    created_at         REAL NOT NULL
);

CREATE TABLE shared_album_photos (
    album_id           TEXT NOT NULL REFERENCES shared_albums(id) ON DELETE CASCADE,
    photo_id           TEXT NOT NULL REFERENCES photos(local_id) ON DELETE CASCADE,
    seq_index          INTEGER NOT NULL,
    r2_share_key       TEXT,
    PRIMARY KEY (album_id, photo_id)
);

-- 本机桥设备登记表（托管 bridge_secret 密文，用于登录后零手动配对）
CREATE TABLE bridge_devices (
    device_id          TEXT PRIMARY KEY,        -- Mac 设备标识
    bridge_url         TEXT NOT NULL,           -- https://picky-bridge.dev.hexly.ai
    secret_ciphertext  TEXT NOT NULL,           -- 由 Worker Secret 加密的 256-bit bridge_secret
    last_seen_at       REAL NOT NULL,
    rotated_at         REAL NOT NULL
);

-- D1 原生 FTS5 全文回忆检索引擎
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
```

---

## 4. 本机 Swift 桥（`PickyBridge`）通信与安全协议

为了兼顾** HTTPS 无混合内容警告**与**防任意网页窥探本地相册**，`PickyBridge` 采用以下严格边界：

1. **本地受信任 HTTPS 域名**：
   - `PickyBridge` 仅监听 `127.0.0.1:7073`（登记于 `system0-machine-caddy`，绝不绑定 `0.0.0.0`），通过 Caddy 暴露为 `https://picky-bridge.dev.hexly.ai`（`localOnly: true` + `mkcert` 本机受信证书）；
   - 浏览器访问云端 `https://picky.hexly.ai` 或本地开发 `https://picky.dev.hexly.ai` 时均可干净直连，零 Mixed-Content 报错。
2. **三道防线防越权（完整时序见 [07](./07-system-architecture-and-auth.md)）**：
   - **严格 `Origin` 白名单**：仅放行 `https://picky.hexly.ai` 与 `https://picky.dev.hexly.ai`，响应 `Access-Control-Allow-Private-Network: true`；
   - **云端托管自动配对 + 5 分钟 HMAC 签名**：`PickyBridge` 首次启动生成 256-bit `bridge_secret` 并经认证接口注册进 D1 `bridge_devices`；浏览器过 CF Access 登录后由 `/api/session` 自动签发 24h `bridgeSessionToken`，`<img>` 媒体请求附带 5 分钟 HMAC-SHA256 签名，零手动输码且第三方网页 100% 拿不到密钥。
3. **本机桥核心本地端点**：
   - `GET /health`：毫秒探活（返回在线状态、已授权照片总数、待推送增量数）；
   - `GET /asset/:localId/image?size=512|1024|2048|original&network=0|1&sig=...`：按需实时转码输出 WebP/JPEG 或原片下载流；
   - `POST /sync/trigger`：触发一次增量 PhotoKit 扫描与按策略上传预览到云端；
   - `POST /delete-jobs/:jobId/execute`：拉取云端指定待删批次，强校验安全护栏后执行单次 `PHAssetChangeRequest.deleteAssets` 并回传结果。

---

## 5. Dev 与 Production 共库规范（含自动化测试强隔离）

满足“开发环境与生产环境读同一份真实相册数据”，同时杜绝测试污染真实家庭记忆：

| 运行模式 | 入口域名 | 所连数据库与对象存储 | 鉴权方式 | 安全护栏 |
| --- | --- | --- | --- | --- |
| **Production** | `https://picky.hexly.ai` | 云端主 D1（`picky-db`）+ 云端主 R2（`picky-media`） | Cloudflare Access（Gmail 登录） | 全链路验证 JWT `sig/iss/aud/exp` + `Origin` + `Cache-Control: no-store` |
| **Local Dev（联调真数据）** | `https://picky.dev.hexly.ai`（Caddy 代理） | **同一份云端主 D1 & R2**（通过远端绑定或受控 Dev Worker 通道直连） | 本机 CF Access / 个人受控 Dev Token | 顶栏常驻醒目 `DEV · LIVE DATA` 标识；默认关闭自动破坏性写入，删除仍必须经 `PickyBridge` 系统确认框 |
| **Automated Tests（单测 / Worker / E2E）** | 本地临时进程 | **100% 隔离的临时内存 Miniflare D1 & R2**（含合成测试夹具） | 模拟测试 JWT | 脚本与配置强制检查禁止连接真实 `picky-db` UUID，**零概率触碰真实相册** |

---

## 6. Day-Memory API 契约（对外开放的每日人生记忆宝库）

Picky 最具长期复利价值的能力，是把照片沉淀的时间、轨迹与 AI 视觉理解封装为标准 API，供个人每日回顾中台、日记应用或 AI Agent 调用，与其他日常数据源（日程、消费、运动、代码提交、笔记）拼接出完整真实的每一天。

### 6.1 鉴权与接入方式

- 支持 **Cloudflare Access Service Token**（`CF-Access-Client-Id` + `CF-Access-Client-Secret`）或个人长效只读 `Bearer` API Key（仅限受控个人中台调用）；
- 未来可零成本在同一套接口上薄包一层 **MCP Server**，让任意 Agent 直接对话查询人生记忆。

### 6.2 核心端点清单

| 端点 | 方法 | 用途 |
| --- | --- | --- |
| `/api/v1/memories/day/:YYYY-MM-DD` | `GET` | 获取指定日期的完整人生还原载荷（故事、停留点与轨迹、场景章节、出场人物、精选图、统计） |
| `/api/v1/memories/range?from=YYYY-MM-DD&to=YYYY-MM-DD` | `GET` | 获取一段时期（如一周、一趟旅行或一整月）的每日摘要与轨迹聚合 |
| `/api/v1/memories/on-this-day?md=MM-DD` | `GET` | 获取历史上所有年份同一天的回忆故事与精选代表照 |
| `/api/v1/memories/search?q=&person=&city=&category=&from=&to=` | `GET` | 基于 D1 FTS5 + 多维结构化过滤检索历史瞬间与日期 |

### 6.3 `GET /api/v1/memories/day/2026-11-28` 响应示例

```json
{
  "day": "2026-11-28",
  "timezone_offset_sec": 28800,
  "story": {
    "title": "餐桌边的亲昵时光",
    "summary": "中午 11:58 到 12:42，一家人在餐厅聚餐并记录下大人与孩子的多组温馨互动；饭后在休息区照料喂食。",
    "key_activities": ["家庭午餐", "亲子合影", "休息区喂食"],
    "mood_tags": ["温馨", "亲子", "日常"],
    "model": "auto/gpt-6.1-terra",
    "tier": "standard"
  },
  "places": [
    {
      "label": "朝阳区 · 某餐厅",
      "city": "北京",
      "lat": 39.921,
      "lng": 116.443,
      "first_seen": "2026-11-28T11:58:02+08:00",
      "last_seen": "2026-11-28T12:42:18+08:00",
      "photo_count": 19
    }
  ],
  "people": [
    { "id": 1, "name": "宝宝", "photo_count": 18 },
    { "id": 2, "name": "妈妈", "photo_count": 14 }
  ],
  "scenes": [
    {
      "id": "2026-11-28#01",
      "time_range": ["11:58", "12:32"],
      "place_label": "朝阳区 · 某餐厅",
      "title": "餐桌合影与互动",
      "summary": "在餐桌旁连续拍下多组亲子合影与贴近耳语的温馨画面。",
      "photo_count": 17,
      "highlight_photo_ids": ["P02", "P04", "P08", "P15"]
    },
    {
      "id": "2026-11-28#02",
      "time_range": ["12:42", "12:42"],
      "place_label": "餐厅休息区",
      "title": "饭后照料喂食",
      "summary": "长辈在休息区喂宝宝吃水果，留下一组全景与特写互补镜头。",
      "photo_count": 2,
      "highlight_photo_ids": ["P17", "P18"]
    }
  ],
  "highlights": [
    {
      "photo_id": "P04",
      "captured_at": "2026-11-28T11:58:31+08:00",
      "caption_zh": "女子与幼童坐在餐厅桌旁，两人面向镜头微笑。",
      "category": "people",
      "thumb_url": "https://picky.hexly.ai/api/media/thumbs/...",
      "preview_url": "https://picky.hexly.ai/api/media/previews/..."
    }
  ],
  "stats": {
    "total_photos": 19,
    "kept_photos": 11,
    "burst_groups": 4,
    "triage_status": "completed"
  }
}
```
