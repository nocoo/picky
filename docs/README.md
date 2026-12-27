# Picky · 设计与架构文档索引

> 遵循编号文档规范：`NN-title.md` 严格递增排序；本文件为 Picky 所有顶层产品设想、技术调研实录、算法协议与工程架构文档的唯一入口。

**Picky** 是一款面向 macOS（Apple Silicon `arm64`，紧跟最新系统特性）的**原生极简照片整理与回忆回顾工作台**。它不只是一个机械的“连拍去重删图工具”，而是把照片整理重构为**按天、按场景重温生活记忆并顺手做出决策**的沉浸式体验：结合照片的**拍摄时间、GPS 地点、本地 Apple Vision 感知与多模态 AI 语义分析**，先用简短的故事帮你还原这一天发生的事，再以 **Lightroom 级专业质感 + 左滑/右滑式高频键盘流做题体验** 完成筛选——相似照片支持自由保留一张、多张或全部放弃，所有回忆脉络与决策过程均持久化在**本机 SQLite** 中，最终一次性通过官方 PhotoKit 安全移入「最近删除」。

工程上延续 sibling 项目 `quill` 的极简原生基因：**纯 SwiftPM + Swift 6（零 Xcode、零重量级第三方依赖）**、**仅支持 Apple Silicon（`arm64`）**、**复用 Quill 视觉语言与控件库**、严格 **MVVM 分层**，追求极低的常驻资源占用与 120Hz ProMotion 级流畅动效。

---

## 顶层文档

| 编号 | 主题 | 状态 | 核心内容摘要 |
| --- | --- | --- | --- |
| [01](./01-overview-and-architecture.md) | 项目概述、产品愿景与总体架构 | `v0.1-draft` | 核心理念（整理照片即整理每一天的记忆）、一期范围与非目标、Quill 工程基因继承、四层 MVVM 解耦架构与 Apple Silicon 原生技术栈 ADR |
| [02](./02-photokit-and-apple-photos-research.md) | Apple Photos 与 PhotoKit 真机调研实录 | `v0.1-verified` | 基于 66,795 张真实图库的实测结论：共享图库 vs 共享相簿权限边界、`.fastFormat` 64px 缩略图坑点与 100% 本地缓存命中方案、Hardened Runtime 签名与 entitlement、macOS 15–27 新特性与地区限制排坑 |
| [03](./03-hybrid-ai-classification-and-storytelling.md) | 混合 AI 分类、连拍优选与日故事生成引擎 | `v0.1-verified` | 本地 Vision + `gemini-decision-2` v1→v3 实测消融（Token 降本、倒序 100% 稳定、广角/特写非相邻桥接、糊片救援、文档零误删）、多张自由保留算法演进、6.6 万张全库内容描述与人物识别选型、按天/场景故事生成机制 |
| [04](./04-lightroom-ui-and-decision-workflow.md) | Lightroom 级原生界面、按天回忆流与做题交互 | `v0.1-draft` | 复用 Quill 视觉语言与控件库的全屏/大窗暗房设计、时光总览 / 单日场景剧场 / 卡片做题工作台（左滑右滑 + 相似组自由留 0/1/2/多张 + 1:1 放大与闪烁对比）/ 安全提交暂存台、完整键盘流快捷键设计 |
| [05](./05-local-sqlite-schema-and-storage.md) | 本地 SQLite 数据模型、增量同步与持久化设计 | `v0.1-draft` | 零第三方依赖链接系统 `libsqlite3`（WAL + FTS5）、照片/Vision/AI/人物/日与场景故事/连拍组/决策审计完整表结构、GPS 逆地理编码缓存与 `PHPersistentChangeToken` 增量同步 |
| [06](./06-roadmap-and-open-questions.md) | 分阶段演进路线与待拍板议题 | `v0.1-draft` | 先稳算法（HTML 原型校准）再建原生 App 的 Phase 0–Phase 3 路线图，以及当前待拍板的 4 项架构选型议题 |

---

## 目录约定

| 目录 | 用途 |
| --- | --- |
| `docs/*.md` | 顶层编号设计、调研与架构文档 |
| `docs/archive/` | 后续演进中被取代或废弃的历史设计稿（保留原编号归档，不重排现役编号） |
