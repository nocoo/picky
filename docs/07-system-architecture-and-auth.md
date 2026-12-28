# 07 · 系统工程架构、Dev 开发流与跨端通信认证设计

> 状态：`v1.0-ready`（2026-12-28，面向 Phase 1 编码落地的详细系统架构蓝图；复用 `wooly` 已验证的 `cf` 1.2 + Workers + D1 + CF Access 工程模式与 `system0-machine-caddy` 端口规范）

---

## 1. 单仓库目录结构（Monorepo）

前端、Cloudflare Worker 与 Mac 本机极薄 Swift 桥同仓维护，共享一份接口契约，避免跨仓版本漂移：

```text
picky/
├── src/                         # React 19 + Vite 8 + @nocoo/basalt（MVVM · 左侧固定 Sidebar）
│   ├── models/                  # 纯不可变领域模型与 API DTO
│   ├── viewmodels/              # 状态管理、MediaSourceRouter（桥探测与降级）、昵称占位符渲染
│   ├── services/                # CloudClient（/api/*）与 BridgeClient（picky-bridge.dev.hexly.ai）
│   └── views/                   # 时光回忆 / 单日剧场 / 足迹地图 / 人物 / 精选整理 / 专题 / 待删队列 / API&分享
├── worker/                      # Cloudflare Worker（单一边缘后端）
│   ├── migrations/              # D1 SQL 顺序迁移文件（0001_init.sql ...）
│   ├── src/
│   │   ├── index.ts             # 路由分发 + Cache-Control: no-store
│   │   ├── auth.ts              # 4 类鉴权：CF Access JWT / Local Dev / Bridge Key / Memory API Key
│   │   ├── routes/              # album / triage / bridge / memories / media / share
│   │   └── db/                  # D1 强类型查询与 FTS5 同步
│   └── test/                    # Miniflare D1 + R2 单元与集成测试（100% 离线隔离）
├── bridge/                      # Mac 本机极薄原生层（纯 SwiftPM + Swift 6 · arm64 only · 零 Xcode）
│   ├── Package.swift            # PickyBridge（菜单栏 App）+ picky-sync（批处理 CLI）
│   ├── Sources/BridgeCore/      # PhotoKitAdapter / VisionEngine / MediaTranscoder / AIOrchestrator
│   ├── Sources/BridgeServer/    # 127.0.0.1:7073 本地 HTTP 服务（Origin + HMAC + Bearer 校验）
│   └── Scripts/sign-bundle.sh   # 固定 Apple Development SHA-1 + Hardened Runtime + Photos Entitlement
├── cloudflare.config.ts         # cf 1.2.0 三模式配置：local(remote:true) / test(remote:false) / production
├── vite.config.ts               # @cloudflare/vite-plugin 2.2 + 端口 7072
├── tests/api/ & e2e/            # 接口与 Playwright E2E（强制 --mode test）
└── docs/                        # 编号设计与架构文档
```

---

## 2. 本地端长什么样（Mac · Apple Silicon `arm64`）

本机端故意保持**极薄、无业务数据库、无重 UI**，只负责必须访问 macOS 本地能力的四件事：

| 本地组件 | 位置与监听 | 核心职责 | 持久化内容 |
| --- | --- | --- | --- |
| **`PickyBridge.app`** | 菜单栏常驻；仅监听 `127.0.0.1:7073` | 1. PhotoKit 增量读取与 `deleteAssets` 单次执行<br>2. Apple Vision ANE 特征/美学/人脸提取（~39 ms/张）<br>3. `ImageIO` 实时将 HEIC/RAW 转 WebP/JPEG 流<br>4. 暴露受控本地 HTTP 端点给浏览器直出高清/原图 | `~/Library/Application Support/PickyBridge/state.json`（`0600`，仅存 `PHPersistentChangeToken` 与 `bridge_secret`）<br>`~/Library/Caches/PickyBridge/`（可随时清空的临时缩略图缓存） |
| **`picky-sync`（内置/CLI）** | 与 Bridge 共用 `BridgeCore` | 按需或定时增量扫描新照片 → 调 Google `gemini-decision-2` + 本机 Magpie（`127.0.0.1:3425/v1`）→ 按天策略转码 512px/1600px WebP 上传云端 R2 并写入 D1 | 零本地真相库（高体积 `FeaturePrint` 仅在扫描窗口内存计算，不长驻落盘） |
| **本机 Caddy（`system0-machine-caddy`）** | `443` HTTPS（`mkcert` 受信证书，`localOnly: true`） | 1. `https://picky.dev.hexly.ai` → `127.0.0.1:7072`（本地开发 Web+Worker）<br>2. `https://picky-bridge.dev.hexly.ai` → `127.0.0.1:7073`（本地 Swift 桥） | 统一由 `system` 仓库 `registry.json` 托管（`7072` / `7073`） |
| **本机 Magpie** | `http://127.0.0.1:3425/v1` | 提供 `auto/gpt-6-luna`（全库标注）、`auto/gpt-6.1-terra`（默认日故事）、`auto/gemini-4-neon`（精品精写） | 复用 `~/.config/magpie/providers.json` |

### 为什么本机桥一定要走 Caddy HTTPS（`picky-bridge.dev.hexly.ai`）？

- 线上生产站是 `https://picky.hexly.ai`。现代浏览器（Safari / Chrome）在 HTTPS 页面内请求 `http://127.0.0.1:7073` 会触发 Mixed-Content 拦截或 Private Network Access 弹窗；
- 借助本机已信任的 `mkcert` 证书与 `*.dev.hexly.ai` 泛解析 `127.0.0.1`，浏览器访问 `https://picky-bridge.dev.hexly.ai` **零证书警告、零混合内容报错、且仅在当前这台 Mac 上可解析可达**（`localOnly: true` 拒绝一切非回环来源）。

---

## 3. 云端长什么样（Cloudflare Edge · `picky.hexly.ai`）

云端采用与 `wooly` 同源的**单一 Worker + D1 + R2 + Cloudflare Access** 极简无服务器架构：

```mermaid
flowchart LR
    User["浏览器 (桌面/手机)"] --> Access["Cloudflare Access\nGmail 登录 / Service Token"]
    Access --> Worker["Single Worker: picky-web\nrunWorkerFirst: true"]
    Worker --> Assets["Workers Static Assets\nReact 19 + @nocoo/basalt SPA"]
    Worker --> D1[("Cloudflare D1: picky-db\n唯一结构化权威库 + FTS5")]
    Worker --> R2[("Cloudflare R2: picky-media\n私有 Bucket · 512px/1600px WebP")]
    Bridge["Mac PickyBridge"] -->|"Service Token + Bridge Key"| Access
    ExtSys["外部个人每日复盘中台 / Agent"] -->|"Service Token + ReadOnly API Key"| Access
```

### 云端路由分层（全部经过 `worker/src/index.ts` 前置鉴权）

| 路由前缀 | 调用方 | 鉴权方式 | 缓存策略 | 职责 |
| --- | --- | --- | --- | --- |
| `/` 及静态资产 | 浏览器 | CF Access JWT（生产）/ Local Dev 守卫（开发） | 默认静态缓存 | 下发 React SPA；未认证绝不返回前端包 |
| `/api/session`, `/api/days*`, `/api/photos*`, `/api/people*`, `/api/triage*`, `/api/delete-jobs*` | 浏览器工作台 | CF Access JWT + 写操作强校验 `Origin` | `Cache-Control: no-store` | 相册浏览、昵称映射、同步档位切换、筛选决策与待删队列读写 |
| `/api/media/*` | 浏览器 `<img>` | CF Access Cookie/JWT（同源自动携带） | `private, max-age=31536000, immutable` | 按对象哈希键从私有 R2 流式读取 512px/1600px WebP |
| `/api/bridge/*` | Mac `PickyBridge` | CF Access Service Token + `X-Picky-Bridge-Key` | `no-store` | 批量幂等 Upsert 元数据/AI 结果、上传 R2 预览、拉取并回执 `delete_jobs` |
| `/api/v1/memories/*` | 外部系统 / Agent | CF Access Service Token + 只读 `Bearer` API Key | `no-store` | 对外暴露只读 Day-Memory API（`/day/:day`、`/range`、`/on-this-day`、`/search`） |
| `/s/:slug` | 受邀访客浏览器 | 独立 CF Access 邮箱白名单策略 | `private` | 受保护精选分享相册（只读取 `shares/` 前缀，与主库物理隔离） |

---

## 4. Dev 本地开发流（Dev 与 Prod 共库，自动化测试 100% 隔离）

基于已在 `cf` 1.2.0（`@cloudflare/config`）与 `@cloudflare/vite-plugin` 2.2 验证过的原生 **`dev: { remote: true }`** 远程绑定机制，开发体验与数据安全同时兼得：

### 4.1 三模式配置矩阵（`cloudflare.config.ts`）

| 模式 (`ctx.mode`) | 启动命令 | 访问地址 | `DB` (D1) 与 `MEDIA` (R2) 指向 | 认证行为 |
| --- | --- | --- | --- | --- |
| **`local`（日常 Dev）** | `bun run dev` (`cf dev --mode local`) | `https://picky.dev.hexly.ai` (`:7072`) | **`dev: { remote: true }` → 直连生产 `picky-db` & `picky-media`** | 仅放行经本机 Caddy 回环的 `picky.dev.hexly.ai`，自动注入 `LOCAL_USER_EMAIL`；顶栏常驻醒目 `DEV · LIVE DATA` 徽章 |
| **`test`（自动化测试）** | `bun run test:worker` / `test:api` / `test:e2e:bdd` | 临时进程 / `:17072` / `:27072` | **`dev: { remote: false }` → 100% 本地内存 Miniflare 沙箱**（独立虚拟 `TEST_D1_ID`） | 模拟测试 JWT，启动守卫强断言禁止 `PROD_D1_ID` 传入测试进程 |
| **`default`（线上 Prod）** | `bun run deploy` (`cf build` + `cf deploy`) | `https://picky.hexly.ai` | 生产 `picky-db` & `picky-media` | 强制验证 CF Access RS256 JWT，关闭一切本地开发快捷通道 |

### 4.2 `cloudflare.config.ts` 关键实现骨架

```ts
import { bindings, defineConfig } from "cf/config";

export const PROD_D1_ID = "<picky-prod-d1-uuid>";
export const TEST_D1_ID = "00000000-0000-4000-8000-000000000002";

export default defineConfig((ctx) => {
  if (ctx.mode === "test") {
    return {
      worker: {
        name: "picky-test",
        entrypoint: "worker/src/index.ts",
        env: {
          ENVIRONMENT: bindings.text("test"),
          DB: bindings.d1({ name: "picky-test", id: TEST_D1_ID, dev: { remote: false } }),
          MEDIA: bindings.r2({ name: "picky-test-media", dev: { remote: false } }),
        },
      },
    };
  }
  const isLocal = ctx.mode === "local";
  return {
    worker: {
      name: isLocal ? "picky-local" : "picky-web",
      entrypoint: "worker/src/index.ts",
      domains: isLocal ? undefined : ["picky.hexly.ai"],
      env: {
        ENVIRONMENT: bindings.text(isLocal ? "local" : "production"),
        DB: bindings.d1({ name: "picky-db", id: PROD_D1_ID, dev: { remote: isLocal } }),
        MEDIA: bindings.r2({ name: "picky-media", dev: { remote: isLocal } }),
      },
    },
  };
});
```

### 4.3 日常开发工作流

1. **平时只开一个终端**：运行 `bun run dev`（Vite 毫秒 HMR 前端 + 本地热重载 Worker，自动通过 Cloudflare Remote Bindings 读写云端真实相册数据）；
2. **`PickyBridge.app` 常驻菜单栏**：不改 Swift 代码时完全不动它，浏览器访问 `https://picky.dev.hexly.ai` 自动连上 `https://picky-bridge.dev.hexly.ai`；
3. **改桥代码时**：在 `bridge/` 下 `swift build && ./Scripts/sign-bundle.sh` 几秒重编并热重启菜单栏进程（固定签名 SHA-1 保证照片权限零重弹）；
4. **D1 表结构变更纪律**：由于 Dev 与 Prod 共库，所有 Schema 变更必须写成向前兼容的顺序迁移 `worker/migrations/000N_*.sql`，先在 `--mode test` 验证通过，再执行 `cf d1 migrations apply picky-db --remote`。

---

## 5. 四条跨端通信与认证协议全解

### 5.1 链路 A：浏览器 ↔ 云端 Worker

- **生产态**：浏览器首次打开 `https://picky.hexly.ai` → Cloudflare Access 重定向至 Google/Gmail 登录 → 登录成功后颁布 `CF_Authorization` HttpOnly Cookie → 每次请求由 Edge 注入 `cf-access-jwt-assertion` 请求头 → Worker 使用 `jose` 校验 RS256 签名、`iss`、`aud`、`exp`、`email`（白名单仅本人 Gmail）；所有非 `GET/HEAD/OPTIONS` 写请求强制检查 `Origin === new URL(request.url).origin` 且拒绝 `sec-fetch-site: cross-site`。
- **本地 Dev 态**：`https://picky.dev.hexly.ai` 经本机 Caddy（`localOnly: true`）反代至本地 `127.0.0.1:7072`；Worker 校验 `ENVIRONMENT === "local"` + `hostname === "picky.dev.hexly.ai"` + `cf-connecting-ip ∈ {127.0.0.1, ::1}` 后签发开发态用户身份。

### 5.2 链路 B：浏览器 ↔ Mac 本机 `PickyBridge`（零手动配对 + 防恶意网页窥探）

这是混合架构最关键的安全边界：**绝不允许浏览器访问的任何第三方网站偷读你的本地相册**。通过 **三层防线 + 云端托管配对密钥** 实现“零手工输码 + 军工级防越权”：

```mermaid
sequenceDiagram
    participant Bridge as Mac PickyBridge (127.0.0.1:7073)
    participant Cloud as Cloudflare Worker + D1
    participant Browser as 浏览器 (picky.hexly.ai / dev)

    Note over Bridge,Cloud: 1. 首次启动或轮换密钥（一次性自动完成）
    Bridge->>Bridge: 生成 256-bit 随机 bridge_secret (存 state.json 0600)
    Bridge->>Cloud: PUT /api/bridge/register (Service Token + Bridge Key)
    Cloud-->>Bridge: 200 OK (加密存入 D1 bridge_devices 表)

    Note over Browser,Cloud: 2. 浏览器登录后自动拿到短效桥会话令牌
    Browser->>Cloud: GET /api/session (CF Access Gmail JWT)
    Cloud-->>Browser: user + bridgeSessionToken (由 bridge_secret 派生，24h 有效)

    Note over Browser,Bridge: 3. 浏览器探测、批量签发并直连本机桥（严格 Origin + Token/HMAC）
    Browser->>Bridge: GET https://picky-bridge.dev.hexly.ai/health (400ms 超时)
    Bridge-->>Browser: 200 OK (在线 + 校验 Origin 白名单 + PNA 头)
    Browser->>Bridge: POST /media/sign (Bearer bridgeSessionToken)
    Bridge-->>Browser: 200 signed paths (5 分钟短效 HMAC)
    Browser->>Bridge: GET /assets/:id/image?size=2048&network=0&exp=...&sig=...
    Bridge-->>Browser: 200 JPEG/PNG 流 (毫秒本机出图)
```

- **防线 1（网络层）**：`PickyBridge` 仅绑定 `127.0.0.1:7073`，Caddy 配置 `localOnly: true`，局域网其他设备完全不可见；
- **防线 2（浏览器层）**：`PickyBridge` 严格校验 `Origin ∈ {"https://picky.hexly.ai", "https://picky.dev.hexly.ai"}`，并返回 `Access-Control-Allow-Private-Network: true`，拒绝其他任意网页的跨域探测；
- **防线 3（密码学层）**：
  - 所有 JSON / 写操作（`/media/sign`、`/assets/recent`、`/delete-jobs/execute`）必须携带 `Authorization: Bearer <bridgeSessionToken>`；
  - 所有 `<img>` 媒体请求携带短效（5 分钟）HMAC-SHA256 签名 `?exp=<ts>&sig=<hmac>`（防静态链接外泄或跨站嵌入）；
  - 离开 Mac 后，`/health` 400ms 超时自动静默降级为云端 R2 预览模式，零报错弹窗。

### 5.3 链路 C：Mac 本机 `PickyBridge` ↔ 云端 Worker（上行同步与待删回执）

- **双密钥认证**：外层携带 **Cloudflare Access Service Token**（`CF-Access-Client-Id` / `CF-Access-Client-Secret`）穿过 Access 门禁；内层携带 Worker Secret **`X-Picky-Bridge-Key`**（仅授权访问 `/api/bridge/*` 路由，与人机界面权限物理隔离）；
- **增量上行流程**：`PickyBridge` 按 `PHPersistentChangeToken` 扫出新照片 → 本机 ANE 跑 Vision → 调 `gemini-decision-2` / 本机 Magpie → 按该日 `sync_policy` 转码上传 512px/1600px WebP 至 `PUT /api/bridge/media/:key` → 幂等批量写入 `POST /api/bridge/ingest`；
- **跨端删图闭环**：用户在手机或电脑点确认待删 → 写入 D1 `delete_jobs (status='queued')` → 本机桥在线拉取 `GET /api/bridge/delete-jobs/pending` 并抢占为 `claimed` → 校验安全护栏后调用 `PHAssetChangeRequest.deleteAssets`（弹出唯一系统确认框）→ 回写 `POST /api/bridge/delete-jobs/:id/complete`。

### 5.4 链路 D：外部个人系统 / Agent ↔ Day-Memory API

- **只读最小权限认证**：携带 Cloudflare Access Service Token + 独立只读 **`Authorization: Bearer <MEMORY_API_KEY>`**；
- Worker 严格限定该令牌**只能 `GET /api/v1/memories/*`**，任何写操作、删图路由或原图桥接路由直接返回 `403`。

---

## 6. 安全与隐私底线清单

| 风险点 | 防护设计 |
| --- | --- |
| **恶意网页访问本机桥偷看相册** | `127.0.0.1` + Caddy `localOnly` + 严格 `Origin` 白名单 + 云端签发 `bridgeSessionToken` + `<img>` 5 分钟 HMAC 签名 |
| **自动化测试误连共库删掉真数据** | `cloudflare.config.ts` `--mode test` 强制 `dev: { remote: false }` + 独立 `TEST_D1_ID` + 启动守卫断言 |
| **R2 预览图链接泄露** | R2 Bucket 严禁公网匿名读；所有访问必须经 Worker 校验 CF Access 身份后吐流 |
| **删图误操作不可逆** | 所有删图只进 Apple Photos「最近删除」（保留 30 天）；执行前强过滤收藏照、用户修图与受保护文档 |
| **个人密钥入仓** | `bridge_secret`、Service Token、`Bridge Key`、`Memory API Key` 全部走 Cloudflare Worker Secrets 与本机 `0600` 配置文件，绝不写入 Git |
