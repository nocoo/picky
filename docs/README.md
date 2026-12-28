# Picky · 设计与架构文档索引

> 遵循编号文档规范：`NN-title.md` 严格递增排序；本文件为 Picky 所有顶层产品定位、竞品调研、真机实测、算法基准、混合云架构与 API 契约的唯一入口。

**Picky** 是一个以 **Apple Photos 为原图母库** 的 **个人云端智能相册与人生回忆平台（Apple Photos 智能伴生平替）**。

它不接管 653 GB 原始照片的存储，而是通过「**本机极薄 Swift 桥（`PickyBridge.app`） + 云端 Cloudflare（Workers + D1 + R2 轻预览 + CF Access Gmail 登录） + `@nocoo/basalt` Web 工作台**」的混合架构，把散落在时间与地点里的日常随手拍沉淀为可浏览、可检索、可对外供数的人生记忆宝库：

- **核心使命 · 用照片还原人生每一天**：结合拍摄时间、GPS 轨迹与多层多模态 LLM 视觉理解，自动还原每一天的场景与故事，提供时光流、足迹地图与「历史上的今天」，并通过 **Day-Memory API** 对外输出结构化每日记忆，与消费、日程、运动等其他生活数据融合还原完整的一天；
- **内置应用 · Lightroom 级智能筛选清理**：将连拍去重、废片筛查与自由多留（0 / 1 / 2 / 多张 / 全留）融入“先读当日故事，再做题决策”的沉浸流，云端决策、回 Mac 后经 PhotoKit 一次性安全移入「最近删除」；
- **单一云端真相源 · 零同步焦虑**：全部元数据、AI 标注、故事与整理决策统一落在云端 **Cloudflare D1**（Dev 与 Prod 共享同一份数据，自动化测试严格隔离），云端 R2 仅按用户策略存轻量缩略图或压缩高清预览；在家直连本机 `PickyBridge` 毫秒看高清/原图，出门在外自动平滑降级到云端预览。

---

## 顶层文档

| 编号 | 主题 | 状态 | 核心内容摘要 |
| --- | --- | --- | --- |
| [01](./01-overview-and-architecture.md) | 产品定位、竞品分析、功能层级与混合云架构总览 | `v0.2-locked` | 产品定位演进、GitHub 开源相册/Lifelogging 竞品全景对照、四层功能金字塔与建设次序、混合云 + 本机 Swift 桥总体架构与 ADR |
| [02](./02-photokit-and-apple-photos-research.md) | Apple Photos、PhotoKit 与本机 Swift 桥真机调研实录 | `v0.2-verified` | 66,795 张 / 653.19 GB 全库精确普查、83% 优化储存实测、原图访问 5 大限制与转码机制、共享图库 vs 共享相簿权限边界、`.fastFormat` 64px 坑点、签名与安全删除流 |
| [03](./03-hybrid-ai-classification-and-storytelling.md) | 混合 AI 分类、多层模型基准与每日还原叙事引擎 | `v0.2-verified` | Apple Vision + `gemini-decision-2` v1→v3 65 次实测消融、本机 Magpie（Luna / Terra / Neon）全库标注与整日场景故事基准、四层模型漏斗与面向 Day-Memory API 的结构化事实契约 |
| [04](./04-web-album-and-triage-workflow.md) | 云端相册界面、人生回顾流、做题筛选与本机桥平滑降级 | `v0.2-draft` | `@nocoo/basalt` React 19 Web 工作台、时光总览 / 历史上的今天 / 单日场景剧场与轨迹地图 / Lightroom 级做题工作台、按天云端图同步开关与离线本机桥降级体验 |
| [05](./05-cloud-d1-r2-and-memory-api.md) | 云端 D1/R2 数据模型、分级同步、共库规范与 Day-Memory API | `v0.2-draft` | Cloudflare D1 权威 Schema（含 FTS5、云端同步档位与跨端待删队列）、R2 轻预览成本测算、本机桥安全鉴权协议、Dev/Prod 共库与测试隔离规范、Day-Memory REST API 契约 |
| [06](./06-roadmap-and-open-questions.md) | 分阶段演进路线、一期边界锁定与后续备选池 | `v0.3-locked` | 严控一期范围的 Phase 0–Phase 4 落地路线、待拍板工程开关与明确延后的二期备选功能池 |
| [07](./07-system-architecture-and-auth.md) | 系统工程架构、Dev 开发流与跨端通信认证设计 | `v1.0-ready` | Monorepo 目录树、本机 `PickyBridge` + Caddy（`7072/37072`）、云端 Single Worker/D1/R2、`cf` 1.2 `dev: { remote: true }` 共库与测试隔离、四条跨端通信与认证协议 |

---

## 目录约定

| 目录 | 用途 |
| --- | --- |
| `docs/*.md` | 顶层编号设计、调研与架构文档 |
| `docs/archive/` | 后续演进中被取代或废弃的历史设计稿（保留原编号归档，不重排现役编号） |
