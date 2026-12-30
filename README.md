<p align="center"><img src="logo.png" width="128" alt="Picky logo" /></p>
<h1 align="center">Picky</h1>

<p align="center">以 Apple Photos 为原图母库的个人混合云智能相册、每日回忆与连拍清理工作台。</p>

<p align="center">
  <a href="docs/README.en.md">English</a>
</p>

## 这是什么

Picky 是一套面向个人自用的混合云相册与人生回忆工具。它不接管原始照片的存储，而是继续以本机 Apple Photos（含 iCloud 照片图库）作为原图母库，通过「本机 macOS Swift 桥接服务（`PickyBridge.app`） + 云端 Cloudflare（Workers + D1 + R2 轻量预览 + Cloudflare Access） + Web 工作台」的组合，把日常随手拍沉淀为可浏览、可检索、可对外供数的每日故事，并顺带完成连拍去重与废片清理。

当前面向单人或单家庭图库自用；在线时优先直连本机 `PickyBridge` 读取 512px/1024px 预览与原图，离家或本机离线时自动平滑降级到云端 R2 轻预览，所有删除操作最终由用户在本机确认后通过 PhotoKit 移入 Apple Photos「最近删除」（保留 30 天）。

## 功能

- **照片日历主页**：支持按月 / 按年切换、自适应视口高度与 1–4 图多样性拼贴（连拍折叠、收藏优先），空日采用确定性轻量占位，点击任意日期跳转至瀑布流当日位置。
- **全库照片瀑布流**：支持按天分组与虚线日期故事条、原比例横竖完整展示、无限下滑全库加载，以及全屏左右横滑暗房预览与快捷键筛选。
- **单屏 AI 每日整理工作台**：结合 Apple Vision 特征距离、多层多模态模型与本地 SQLite 缓存的 GPS 地名/日出日落/农历节气/历史天气上下文，原地切换保留与待删、识别连拍组、生成并编辑当日故事，一键原子同步至云端。
- **每日故事、单日剧场与人物目录**：按天聚合场景章节、活动与氛围标签，支持中文 FTS5 检索与「历史上的今天」；人物目录区分站内昵称与对外脱敏别名，防止私密姓名泄露。
- **连拍审片台与安全待删队列**：支持键盘快捷键与 Blink Diff 对比，云端跨端标记待删并签发短期删除授权，回到 Mac 后由 `PickyBridge` 经 PhotoKit 一次性批量移入「最近删除」，自动保护收藏、编辑与文档类照片。
- **Day-Memory API**：提供 `/api/v1/memories/*` 结构化只读接口与在线调试页，输出脱敏后的每日轨迹与故事，便于与其他个人生活数据融合。

## 使用

日常本地自用通过本机 Caddy HTTPS 域名访问（不直接使用 `localhost:<port>`）：

- Web 工作台：`https://picky.dev.hexly.ai`
- 本机 macOS 桥接服务：`https://picky-bridge.dev.hexly.ai`

首次使用需在本机 Mac 上完成 Apple ID（Personal Team）签名编译 `PickyBridge.app` 并授予 Apple Photos 读写权限；若仅在外部查看已同步到云端的缩略图与故事，可直接在左下角开启「模拟离线」或等待本机桥离线降级，无需本机桥在线。

## 开发

需要 macOS 15+（Apple Silicon `arm64`，运行本机 Swift 桥）、Swift 6 工具链与 Bun（精确版本见 [package.json](package.json) 的 `packageManager`）。

```bash
git clone https://github.com/nocoo/picky.git
cd picky
bun install --frozen-lockfile
bash scripts/setup-hooks.sh
```

在仓库根目录准备本地 `.env`（不入仓，包含 `PICKY_BRIDGE_KEY`、`PICKY_MEMORY_API_KEY`、`PICKY_BRIDGE_SECRET_ENC_KEY` 及可选 `PICKY_CF_ACCESS_AUD`）：

```bash
# 1. 编译、使用 Apple ID 签名并启动本机 PickyBridge.app（禁止 ad-hoc '-' 签名）
./bridge/Scripts/sign-bundle.sh
set -a && source .env && set +a
open -n -g \
  --env PICKY_CLOUD_URL="https://picky.dev.hexly.ai" \
  --env PICKY_BRIDGE_KEY="${PICKY_BRIDGE_KEY}" \
  --env PICKY_BRIDGE_PUBLIC_URL="https://picky-bridge.dev.hexly.ai" \
  --env PICKY_BRIDGE_PORT="7073" \
  ./bridge/build/PickyBridge.app

# 2. 启动本地 Web + Worker 开发服务（连接远端 D1/R2，通过 Caddy 暴露在 picky.dev.hexly.ai）
bun run dev
```

常用研发与版本命令：

```bash
bun run check             # 格式检查 + Lint + 前端/Worker/测试三套 TypeScript 类型检查
bun run build             # 构建 Cloudflare Workers 生产产物
bun run version:check     # 核对 package.json 与 BridgeRouter.swift 版本号一致
bun run version:bump      # 手动递增版本（支持 patch / minor / major / X.Y.Z / --dry-run）
bun run push              # 自动递增补丁版本（若本次尚未升版）并推送至远端
```

主要目录：

| 目录 | 内容 |
| --- | --- |
| `src/` | React 19 + `@nocoo/basalt` 前端页面、组件、模型与 viewmodels |
| `worker/` | Cloudflare Worker API 路由、D1 migrations 与 Worker 集成测试 |
| `bridge/` | macOS SwiftPM 工程（`PickyBridge` 服务、PhotoKit 适配、AI 整理与 SQLite 缓存） |
| `scripts/` | 版本同步、推送、Hooks 初始化与本地数据集同步脚本 |
| `docs/` | 编号产品调研、架构设计与认证契约文档 |

## 测试

自动化测试全部与生产 D1/R2 和真实 Apple Photos 图库严格隔离：

| 层次 | 命令 | 说明 |
| --- | --- | --- |
| 静态检查 | `bun run check` | `bun fmt --check`、`bun lint --max-warnings=0` 与三套 `bun check` |
| 前端单测 | `bun run test:unit` | `src/` 下 JSDOM 组件、viewmodels 与日历/灯箱单测 |
| Worker 集成测试 | `bun run test:worker` | Miniflare 隔离 D1/R2 路由、CAS、FTS5 与删除队列测试 |
| API 端到端测试 | `bun run test:api` | 独立 `cf dev --mode test`（端口 `17072`）全链路 HTTP 测试 |
| macOS Swift 桥单测 | `bun run test:bridge` | `PICKY_TEST_MODE=1 swift test`，零真实 PhotoKit/外部网络访问 |
| 版本与钩子测试 | `bun test tests/versioning.test.ts` | 验证版本号同步与 `pre-push` 自动升版流程 |

## 技术栈

| 部分 | 技术与用途 |
| --- | --- |
| 运行时与工具链 | TypeScript、Bun（原生 fmt / lint / check / test）、`cf` CLI |
| 前端界面 | React 19、React Router 8、Tailwind CSS v4、`@nocoo/basalt`、Vite 8 |
| 云端服务 | Cloudflare Workers、D1（SQLite + FTS5）、R2 私有预览存储、Cloudflare Access |
| 本机桥接 | Swift 6（SwiftPM、`arm64`）、PhotoKit、Vision、Network.framework、SQLite |
| AI 管道 | Apple Vision 特征向量、Gemini Decision 2 结构化质检、本机 Magpie 多层叙事模型 |

## 文档

- [文档总索引](docs/README.md)
- [产品定位、竞品分析与混合云架构总览](docs/01-overview-and-architecture.md)
- [Apple Photos 与 PhotoKit 真机调研实录](docs/02-photokit-and-apple-photos-research.md)
- [混合 AI 分类、多层模型基准与每日叙事引擎](docs/03-hybrid-ai-classification-and-storytelling.md)
- [云端相册界面、人生回顾流与整理工作台](docs/04-web-album-and-triage-workflow.md)
- [云端 D1/R2 数据模型与 Day-Memory API 契约](docs/05-cloud-d1-r2-and-memory-api.md)
- [分阶段路线与一期边界](docs/06-roadmap-and-open-questions.md)
- [系统工程架构、Dev 开发流与跨端认证协议](docs/07-system-architecture-and-auth.md)
- [变更日志](CHANGELOG.md)
- [项目执行手册（AGENTS.md）](AGENTS.md)
- [故障复盘（Retrospective.md）](Retrospective.md)

## 许可证

[MIT](LICENSE)
