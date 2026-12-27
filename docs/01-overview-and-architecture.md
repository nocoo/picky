# 01 · 项目概述、产品愿景与总体架构

> 状态：`v0.1-draft`（2026-12-28，基于真机图库前期调研与初步产品构想沉淀；暂未进入客户端代码实现）

---

## 1. 背景与核心痛点

现代人的 Apple Photos 图库通常沉淀着数万张照片（本机实测即达 **66,795 张照片** + 3,288 个视频，跨越 2002–2026 年），其中混合着个人拍摄与家庭 **iCloud 共享图库** 里的日常记录。长期积累后，照片管理面临三大痛点：

1. **大量高熵冗余占据空间与注意力**：手动连拍的重复构图、闭眼/眨眼废片、严重手抖糊片、工作日随手拍的午餐打卡照、临时截屏等占去一半以上浏览成本。
2. **传统清理工具割裂了“照片背后的记忆”**：把照片当成冷冰冰的文件列表去批量勾删，枯燥且充满误删焦虑（例如把连续翻拍的多页文档或不同动作的可爱瞬间误当冗余删掉）。
3. **跨平台壳应用体验与资源占用失衡**：Electron / Tauri 桥接方案无法高效直连 `PHImageManager` 流式缩略图与 Apple Silicon ANE（Vision），常驻内存臃肿、滚动与对比卡顿，缺乏原生专业影像工具的爽感。

---

## 2. 产品定位与核心理念

### 2.1 产品定位

**Picky** 是一款面向 macOS（Apple Silicon `arm64`）的**原生 Lightroom 级照片回忆整理与智能决策工作台**。

> **核心理念：整理照片的过程，就是按天重温与整理生活记忆的过程。**

它把枯燥的“删图”转化为有沉浸感、低摩擦的日历回顾流：
- **按天 + 日内场景还原**：结合拍摄时间、GPS 地理坐标、视觉特征与 AI 语义，将一天自然拆分为多个场景章节（例如「上午 · 公园」「中午 · 餐厅亲子聚餐」「下午 · 文档翻拍」）；
- **大模型先讲故事，再辅助决策**：在进入某一天或某个场景的筛选前，由 AI 先生成一段简短准确的回忆导览，帮用户快速建立上下文记忆，而不是孤立地面对零散缩略图；
- **高频做题式键盘流交互**：把待筛选内容整理为一道道轻量决策题——单张废片/打卡像左滑右滑一样一键保留或淘汰；相似连拍组同屏对比，支持用户**自由选择保留 1 张、多张、全部保留或全部放弃**；
- **记忆与决策沉淀进本机 SQLite**：GPS 地点、时间轴、场景章节、AI 画面描述、人物标签、当日故事以及每一次清理决策全部持久化在本地 SQLite 中，让图库越整理越清晰、越容易检索。

### 2.2 一期边界与非目标（Scope）

| 维度 | 一期范围（In Scope） | 暂不纳入（Out of Scope） |
| --- | --- | --- |
| **媒体类型** | 静态照片 + Live Photo（含 iPhone 人像/HDR/系统连拍/截屏） | 视频文件（二期单独评估抽帧与压缩） |
| **图库来源** | **个人图库 + iCloud 共享图库**（PhotoKit `.typeUserLibrary` 全量可读写删除） | 旧版「共享相簿」（`.typeCloudShared`，PhotoKit API 硬只读且不占 iCloud 空间） |
| **系统与架构** | **Apple Silicon (`arm64`) 独占**，紧跟最新 macOS（macOS 15+ / 26+ / 27+ 视觉与 Vision 能力） | 彻底丢弃 `x86_64` 与旧版 macOS 兼容包袱 |
| **操作安全性** | 100% 写操作走 PhotoKit；应用内暂存待删集合，最后**单次批量提交**进「最近删除」（保留 30 天） | 严禁直接修改 `Photos.sqlite` 或图库内部文件；不做永久跳过「最近删除」的硬删除 |
| **开发节奏** | 先用静态 HTML 调试并锁定分类/聚类/多留/故事算法，再启动原生 macOS 客户端编码 | 算法未稳定前不急于堆砌 UI 细节 |

---

## 3. 核心工程原则（继承自 `quill`）

Picky 复用同机 sibling 项目 `../quill` 已验证成熟的工程体系与视觉质感：

1. **纯 SwiftPM + Swift 6（零 Xcode、零重型第三方依赖）**：不维护 `.xcodeproj` / `project.yml`，纯 `Package.swift` + Swift 6 Strict Concurrency；本地持久化直连系统 `libsqlite3`，视觉感知直连系统 `Photos` / `Vision` / `Accelerate` / `CoreLocation`。
2. **复用 Quill 视觉语言与控件库**：沿用 `QuillTheme`（浅色 `#F3F5FA`/`#FFFFFF`/`#364CD1` 与深色 `#14161F`/`#242836`/`#A4B9FF` 双态色板、毛玻璃、macOS 26+ Liquid Glass）与 `QuillControls`（统一圆角按钮、分段控件、平滑弹簧过渡与按压反馈），并针对影像审片扩展 Lightroom 级暗房画布质感。
3. **极致资源占用与按需生命周期**：空闲态零后台空转渲染与定时轮询；大图缓存受控于滑动窗口（`PHCachingImageManager` + 有界内存缓存）；若接入本机开源 VLM，通过独立本地 HTTP 服务按需连接，绝不把数 GB 模型权重塞进 `Picky.app`。
4. **严格 MVVM 与可测试内核**：核心聚类、决策状态机、SQLite 存储与云端协议全部下沉到无 AppKit/SwiftUI 依赖的 `PickyCore` / `PickyPlatform`，保持高单测覆盖率与无头 CLI 调试能力。
5. **稳定签名与合规权限**：采用 `ai.hexly.picky` + 有效 `Apple Development` 证书签名 + Hardened Runtime（显式声明 `com.apple.security.personal-information.photos-library`），避免 Ad-hoc 签名导致 macOS 反复索要照片权限。

---

## 4. 总体分层架构

```mermaid
flowchart TB
    subgraph Presentation["表现与入口层 (2 个独立 Executable Targets)"]
        App["PickyApp (AppKit / SwiftUI · 全屏/大窗 Lightroom 工作台)\n时光日历总览 · 单日场景故事剧场 · 卡片做题决策台 · 安全提交暂存箱"]
        CLI["picky CLI (PickyCLI · 无头调试与批处理)\nscan / cluster / triage / describe / story / export-html / stats"]
    end

    subgraph Core["纯逻辑与状态机层 (PickyCore · Foundation/Observation · 零 UI 依赖)"]
        Pipeline["HybridTriagePipeline\n时间+GPS 场景切分 · Vision+Decision2 混合聚类 · 多张保留推荐"]
        QuizVM["TriageQuizViewModel (@Observable)\n做题队列 · 左滑/右滑决策 · 相似组多选 · 撤回栈"]
        DayVM["DayStoryViewModel (@Observable)\n按天/场景组织 · 故事摘要绑定 · 进度追踪"]
        DecisionClient["Decision2Client & NarrativeClient\nGemini Decision 2 (v1beta) · 画面描述/故事 LLM 抽象"]
    end

    subgraph Platform["共享无头平台层 (PickyPlatform · GUI 与 CLI 共用)"]
        PhotosAdapter["PhotoKitAdapter\n只读元数据/增量 Token · 512/1024px 本地缩略图 · 单次批量 deleteAssets"]
        VisionAdapter["AppleVisionAdapter\nFeaturePrint Rev2 · Aesthetics/isUtility · FaceQuality · OCR · 人脸切框"]
        SQLiteStore["PickySQLiteStore (系统 libsqlite3)\nWAL 持久化 · FTS5 全文回忆检索 · 决策暂存与审计"]
        GeoAdapter["ReverseGeocodingCache\nGPS 坐标聚类 + 本地缓存中文地点标签"]
        CredStore["CredentialStore\n复用 ~/.config/magpie/providers.json 与本机服务配置"]
    end

    App --> QuizVM & DayVM & Platform
    CLI --> Pipeline & Platform
    QuizVM & DayVM --> Pipeline
    Pipeline --> DecisionClient
```

---

## 5. 关键架构决策记录（ADR）

| 维度 | 决策 | 依据 |
| --- | --- | --- |
| **语言与构建** | Swift 6.0+ / 纯 SwiftPM / `arm64` only | 零 Xcode 包袱、极速编译、编译期并发安全、二进制体积可控 |
| **最低系统版本** | 面向最新 macOS（实机 macOS 27.3.1，最低 ≥ macOS 15.0，优先使用 macOS 26/27 Liquid Glass 与 `PHAssetExtendedMetadata`） | 原生 `VNCalculateImageAestheticsScoresRequest`（15+）、`PHAsset.adjustmentsState`（15+）、`Liquid Glass`（26+）与 `extendedMetadata`（27+）全部开箱即用 |
| **照片读写引擎** | 100% 官方 PhotoKit（`Photos.framework`） | 原生支持个人 + iCloud 共享图库读写删与自动 iCloud 同步，零图库损坏风险 |
| **本地数据库** | 系统内置 `libsqlite3`（WAL + FTS5） | 零第三方依赖，轻松支撑 10 万级照片的元数据、AI 标注、场景故事、人脸向量与全文检索 |
| **云端质检主力** | Google `gemini-decision-2`（`POST /v1beta/decisions`） | 0 输出 Token、校准概率、一次前向推理并发回答百级独立问题，月度成本仅数分钱人民币 |
| **重度语义描述** | 解耦为可插拔 Provider（本机 MLX VLM HTTP / 云端 Batch） | 保持主 App 极简轻巧，同时充分发挥本机 M5 Max 128GB 算力或低价云端批处理优势 |
