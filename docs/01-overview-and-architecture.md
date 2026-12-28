# 01 · 产品定位、竞品分析、功能层级与混合云架构总览

> 状态：`v0.2-locked`（2026-12-28，基于真机调研、模型基准与产品形态收敛固化；暂未进入业务代码实现）

---

## 1. 背景与定位演进

现代人的手机随手拍是**成本最低、信息密度最高的人生日志**（本机 Apple Photos 实测已沉淀 **66,795 张照片 + 3,288 个视频，总量 653.19 GB**，横跨 2002–2026 年）。围绕这套图库，长期存在两类彼此割裂的需求：

1. **相册与回忆断层**：Apple Photos / iCloud 擅长稳健存储原图与多设备同步，但在**跨端精细浏览体验、按天还原生活事件、结合 GPS 轨迹讲故事、结构化记忆检索、对外开放个人记忆 API** 等方面极其封闭；
2. **清理与整理低效**：数万张照片里混杂大量手动连拍、眨眼废片、糊片、午餐打卡与截屏，传统删图工具把照片拆成冰冷文件列表，割裂了照片背后的记忆语境。

因此，Picky 的产品定位正式从“单机连拍清理小工具”升级并固化为：

> **Picky 是一个“不接管原图、专管记忆与秩序”的混合云智能相册与人生回忆平台（Apple Photos 智能伴生平替）。**
>
> - **原图留在 Apple Photos / iCloud**：零搬迁、零 653 GB 重复托管成本、零 iCloud 破坏风险；
> - **记忆与秩序留在云端 Cloudflare**：单一权威数据库（D1）+ 轻量化预览（R2）+ CF Access（Gmail 登录），随时随地打开浏览器即访问全部时间线、故事与整理状态；
> - **本机极薄 Swift 桥连接苹果生态**：在 Mac 上静默打通 PhotoKit 增量读取、Apple Vision ANE 算力、高清/原图直出与单次安全删除；
> - **最核心的长期宝库**：通过时间、GPS 轨迹与多模态 LLM 视觉还原“每一天在做什么”，并通过 **Day-Memory API** 对外赋能，将照片记忆与日程、账单、运动、笔记等个人多源数据融合成完整的每日人生档案。

---

## 2. GitHub 开源竞品全景与差异化卡位

调研 GitHub 上同类自托管相册、Apple Photos 伴生工具与 Lifelogging 项目，可将现有生态分为三大阵营：

| 阵营 | 代表项目 | 核心能力 | 对我们的核心短板 / 为什么不能直接用 |
| --- | --- | --- | --- |
| **1. 重型自托管全量相册** | `immich-app/immich`<br>`photoprism/photoprism`<br>`LibrePhotos/librephotos`<br>`ente-io/ente`<br>`pulsejet/memories` | 成熟的 Google Photos 平替：高速时间线、历史上的今天、地图、CLIP 语义搜图、人脸聚类（Ente 主打 E2EE） | **必须接管全部 653 GB 原图存储**，需自运维 NAS/大盘与全量备份；与 Apple Photos / iCloud 双份维护、删改割裂；无“按天讲故事 + Day-Memory API”与 Lightroom 级多留做题整理流 |
| **2. Apple Photos 伴生清理 / MCP 工具** | `anthony-rm/keepers`<br>`ram-company/pool-cli`<br>`RhetTbull/osxphotos`<br>`sweetrb/apple-photos-mcp`<br>`Siddhant-K-code/memory-journal-mcp-server` | 原生连拍去重（`keepers`）、CLI/数据库导出（`osxphotos`）、给 Agent 查相册或生成单次旅程摘要（`memory-journal-mcp-server`） | 纯工具形态，**不是常驻云端相册**；缺长期沉淀的结构化回忆库、跨端浏览器体验、以及将整理清理与每日回忆合二为一的闭环 |
| **3. GPS 轨迹与多源 Lifelogging** | `Freika/dawarich`<br>`88917/timeline-ssg`<br>`Mitachi-H/lifelog`<br>`Ivamic/immich-steward` | `dawarich` 做自托管 Google Timeline 并挂接 Immich/PhotoPrism；`timeline-ssg` 拼静态人生轴；`lifelog` 把屏幕/日历/定位切片给 LLM 写每日故事 | `dawarich` 偏纯轨迹、`lifelog` 缺照片这一最高密度视觉事实源、`timeline-ssg` 是离线静态生成器无动态整理与在线 API |

### Picky 的独特卡位

| 维度 | 传统自托管相册（Immich 等） | 传统清理工具（Keepers 等） | **Picky（混合云智能伴生相册）** |
| --- | --- | --- | --- |
| **653 GB 原图归属** | 自建大盘全量双存（重运维） | 留 Apple Photos | **留 Apple Photos / iCloud（零原图托管负担）** |
| **云端访问与跨端一致** | 需暴露家庭 NAS / 租大盘云主机 | 纯单机，离开 Mac 不可用 | **Cloudflare Workers + D1 + R2 轻预览 + CF Access Gmail 登录** |
| **本机高画质与安全删图** | 无法同步删 Apple Photos | 支持 | **本机 `PickyBridge` 直连，在家看高清/原图 & 一键安全删，外出自动降级云端预览** |
| **每日人生还原与叙事** | 仅按日期平铺图片 | 无 | **GPS 轨迹 + 时间 + 多层 LLM（Luna/Terra/Neon）自动拆场景、讲每日故事** |
| **开放个人记忆 API** | 仅媒体管理 API | 无 | **原生 Day-Memory API（供个人多源每日回顾系统/Agent 聚合调用）** |
| **连拍/废片整理体验** | 弱 | 有（单机一次性） | **内嵌 Lightroom 级做题工作台（支持多留 0/1/2/全留，云端可刷、回 Mac 批量删）** |

---

## 3. 产品功能层级与建设次序（四层金字塔）

按**“底座稳固 → 回忆核心优先 → 整理提纯增效 → 开放 API 与分享放大价值”**的逻辑，将全部能力划分为四个清晰层级：

```mermaid
flowchart TB
    L4["L4 · 开放平台与受控分享层 (Platform & Sharing)\nDay-Memory REST/MCP API（对外供数融合多源日常）· CF Access 保护的外部分享精选相册"]
    L3["L3 · 智能整理与应用层 (Smart Triage App)\n多层 AI 质检与连拍聚类 · Lightroom 级做题工作台（自由多留 0/1/2/全留）· 专题清理桶 · 跨端安全删图"]
    L2["L2 · 云端相册与人生回顾核心层 (Album & Life-Memory Core)\n时光流与日历总览 · 每日场景还原与 AI 故事 · 历史上的今天 · GPS 足迹地图 · 人物聚类与全域检索"]
    L1["L1 · 混合桥接与云端权威底座 (Foundation)\n本机 PickyBridge（PhotoKit 增量 + Vision ANE + 转码流 + 删图执行）· 云端 CF Workers + D1 + R2 轻预览 + CF Access"]

    L1 --> L2 --> L3 --> L4
```

### 各层优先级与定位说明

| 层级 | 模块 | 优先级 | 核心价值 |
| --- | --- | --- | --- |
| **L1 · 底座** | `PickyBridge.app`（极薄 Swift 6 桥）+ 云端 Workers/D1/R2 + CF Access（Gmail）+ 按天可控预览同步 | **P0（先打通）** | 确立“原图在本地 Apple Photos、元数据与决策在云端 D1、预览按需在 R2”的单向无冲突数据流；打通本机桥直连与离线平滑降级 |
| **L2 · 核心** | **时光相册 + 每日还原（GPS+时间+AI 场景与故事）+ 历史上的今天 + 足迹地图 + 人物与全文检索** | **P0–P1（产品灵魂）** | 高频日常价值所在：让 6.6 万张老照片重新“活过来”，每天打开就能回顾往年今日与近期每一天发生的事 |
| **L3 · 应用** | **多层 AI 质检 + Lightroom 级做题工作台（连拍多留、左滑右滑、1:1 对眼放大、Blink 闪烁）+ 专题清理** | **P1（核心内建应用）** | 在回忆上下文里顺手清除冗余连拍/废片/打卡，让相册越用越干净、回忆信噪比越高；外出也能在云端做决策，回 Mac 一键进「最近删除」 |
| **L4 · 平台** | **Day-Memory API**（单日/区间/历史上的今天/检索）+ **受 CF Access 保护的精选分享相册** | **P1（API 先行）→ P2（分享）** | 把照片沉淀的每日结构化事实变成个人数据宝库，与其他日常数据源融合还原完整人生；按需对外安全分享精选瞬间 |

### 明确的非目标（Out of Scope）

| 明确不做 | 原因 |
| --- | --- |
| **全库 653 GB 原始照片/视频上云备份到 R2** | 仅做过容量与带宽评估（见 `02` 文档），Apple Photos / iCloud 已是最稳原图母库；R2 只放 512px 缩略图（全库 ~3 GB 免费额度内）与用户选定同步的压缩高清预览 |
| **视频内容分析与视频转码托管（一期）** | 全库 3,288 个视频占 245 GB 且 100% 抽样在 iCloud；一期聚焦 66,795 张静态照与 Live Photo 静态帧，视频留待二期评估 |
| **旧版「共享相簿」（`.typeCloudShared`）** | 实测 PhotoKit 强制只读（`canDelete = 0`）且不占 iCloud 空间 |
| **本地 SQLite ↔ 云端 D1 双向同步状态机** | 全部业务状态以云端 D1 为唯一权威源，彻底消灭双写合并与冲突解决复杂度 |
| **重型 macOS 原生 UI 客户端** | 界面全部走浏览器 Web 工作台（复用 `@nocoo/basalt`），Mac 本机仅保留无重 UI 的轻量化 `PickyBridge.app`（菜单栏常驻，~700 LOC） |

---

## 4. 混合云 + 本机 Swift 桥总体架构

```mermaid
flowchart TB
    subgraph Client["浏览器工作台 (React 19 + Vite + @nocoo/basalt · MVVM)"]
        UI["云端相册与回忆界面\n时光流 · 历史上的今天 · 单日故事与地图 · 做题筛选台 · 同步策略控制"]
        MediaRouter["MediaSourceRouter (智能画质与桥探测)\n自动探测本机 Bridge (<400ms) · 在线直连高清/原图 · 离线平滑降级 R2 预览或占位"]
    end

    subgraph Cloud["云端核心 (Cloudflare Edge · Dev 与 Prod 共享同一份数据)"]
        Access["Cloudflare Access\nGmail 登录唯一生产鉴权 + Service Token (API)"]
        Worker["Cloudflare Workers (Hono/REST API)\n相册查询 · 回忆故事 · 决策写入 · 待删队列 · Day-Memory API"]
        D1[("Cloudflare D1 (唯一权威 SQLite)\n照片元数据 · GPS 缓存 · Vision/AI · 人物 · 日/场景故事 · 决策 · FTS5")]
        R2[("Cloudflare R2 (轻量化预览存储)\n512px 缩略图 (~3GB) + 按天/策略选同步的 1600px 压缩高清 WebP")]
    end

    subgraph LocalMac["Mac 本机极薄原生层 (Apple Silicon arm64)"]
        Bridge["PickyBridge.app (Swift 6 · ~700 LOC · 菜单栏常驻)\nCaddy 本地 HTTPS (https://picky-bridge.dev.hexly.ai)\n严格 Origin 白名单 + 配对 Token 校验"]
        PhotoKit["PhotoKit + Apple Vision (ANE)\n增量同步 · FeaturePrint/Aesthetics/Face · HEIC/RAW 即时转码 · 单次批量 deleteAssets"]
        AIWorker["AI 编排器 (Bridge 内置或伴生 CLI)\n直连 gemini-decision-2 + 本机 Magpie (Luna/Terra/Neon) → 结果写入云端 D1"]
    end

    UI --> MediaRouter
    UI -->|"HTTPS + CF Access JWT"| Access --> Worker
    Worker --> D1 & R2
    MediaRouter -->|"在家: 本地 HTTPS + Pairing Token (高清/原图/即时删图)"| Bridge
    MediaRouter -->|"外出或缩略图: R2 签名/代理 URL"| Worker
    Bridge --> PhotoKit
    Bridge -->|"增量元数据 / 轻预览上传 / 拉取并回执待删队列"| Worker
    AIWorker -->|"写入分类 / 标注 / 每日故事"| Worker
```

### 三大架构亮点

1. **单一权威云端库（Zero Sync Headache）**：
   - 浏览器端（电脑 / 手机 / iPad）的每一次筛选、多留决策、收藏、人物命名、故事编辑，全部直写云端 D1；
   - 本机 `PickyBridge` 是无状态执行器 + 增量采集器：扫描到新照片后向上推送元数据与用户指定档位的轻预览，同时拉取云端 `delete_jobs` 待删队列并在用户确认后调用 PhotoKit 执行删除并回写状态；
   - 本地仅保留极简的 `PHPersistentChangeToken` 与可随时清空的缩略图磁盘缓存，彻底告别双端同步冲突。
2. **本机桥无缝增强 + 离线平滑降级**：
   - 前端打开时以 `< 400ms` 超时探测本机 HTTPS 桥（`https://picky-bridge.dev.hexly.ai/health`，由 `system0-machine-caddy` 提供本机受信任 mkcert TLS，避免浏览器 HTTPS 混合内容拦截）；
   - **桥在线（在本机 Mac 上）**：点击大图、1:1 放大看眼神、下载 RAW/HEIC 原图直接走本机零流量高速直出；提交删除立刻弹出 macOS 唯一确认框；
   - **桥离线（外出用手机或他机）**：自动切换云端模式——已同步 `hd_preview` 的日期高清畅看，仅同步 `thumb_only` 的日期展示 512px 预览并标注“回 Mac 可看原图”，未同步图档（`none`）展示时间/地点/AI 描述/故事占位卡片；筛选与打标全部照常可用，删除操作自动排队等回 Mac 后执行。
3. **Dev 与 Production 共享真实数据，自动化测试强隔离**：
   - 本地开发环境（`https://picky.dev.hexly.ai`）与线上生产环境（`https://picky.hexly.ai`）默认对接**同一套云端 D1 与 R2 真实图库数据**，方便在真实 6.6 万张相册与每日故事上持续打磨交互与算法；
   - 任何自动化测试（单元、Worker 集成、API/E2E）**严禁触碰共享数据**，必须运行在独立临时内存 Miniflare D1/R2 沙箱中，并在配置与脚本层设置强守卫防止误连生产。

---

## 5. 关键架构决策记录（ADR）

| 维度 | 最终决策 | 依据 |
| --- | --- | --- |
| **产品形态** | **混合云 Web 应用 + 本机极薄 Swift 桥** | 复用个人生态成熟 Web 资产（`@nocoo/basalt` + `wooly` 同源 CF Workers/D1/Access 架构），迭代速度远超从零写原生 macOS App，且天然解锁跨端访问、Day-Memory API 与外部分享 |
| **前端与工具链** | React 19 + TypeScript + Vite + `@nocoo/basalt`（MVVM）+ Bun 1.5+ | 统一复用既有组件库与色彩/暗房体系，符合本机个人项目统一技术栈 |
| **云端底座与认证** | Cloudflare Workers + D1 + R2 + **Cloudflare Access（Gmail 登录）**，使用仓库锁定 `cf` CLI | 复用 `wooly` 验证过的生产级方案；零常驻服务器运维，R2 免费 10 GB 即可装下全库 6.6 万张 512px 缩略图，CF Access 零密码守门 |
| **本机桥技术栈** | 纯 SwiftPM + Swift 6（`arm64` only，零 Xcode，~700 LOC），通过 Caddy 本地 HTTPS 暴露给受信任前端 Origin | 仅保留必须调用系统 API 的最小内核（PhotoKit + Vision ANE + ImageIO 转码），常驻内存极低；通过严格 `Origin` + 配对 Token 杜绝任意网页窃取本地相册 |
| **原图存储策略** | 100% 留在 Apple Photos / iCloud，R2 仅存用户可控的轻量 WebP 预览 | 避免 653 GB 原图双份托管的成本与同步泥潭，保持“单点原图真相源” |
| **AI 多层漏斗** | Apple Vision ANE（¥0）→ `gemini-decision-2` 质检聚类 → Magpie `gpt-6-luna` 全库标注 + `gpt-6.1-terra` 每日故事 + `gemini-4-neon` 精品精写 | 均已在真实图库完成端到端实测：月度质检 ~¥0.07、6.6 万张全库标注 ~¥33、每日故事 ~¥0.05/天（详见 `03` 文档） |
