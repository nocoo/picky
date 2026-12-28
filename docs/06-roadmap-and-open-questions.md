# 06 · 分阶段演进路线与待拍板议题

> 状态：`v0.1-draft`（2026-12-28，遵循“先稳算法与回忆体验，再做原生 macOS 客户端”的节奏）

---

## 1. 分阶段演进路线图

### Phase 0 · 算法稳定与原型校准（当前阶段）
- **目标**：在动手写原生 macOS 界面之前，把核心分类、聚类、多张保留推荐、画面描述、人物聚类以及「按天/场景切分 + 每日故事」的准确率调到满意。
- **验证方式**：基于本机近 30 天真实数据集 + 静态交互 HTML 工作台（当前 `debug/picky-v3-report.html`），按人工标注反馈迭代至 `v4` 并锁定 Prompt 与阈值。
- **剩余实测项**：
  1. 接入 Stage 2 `redundant_ci` 信号 + HTML 界面的「相似组自由勾选保留多张」交互验证；
  2. 在近 30 天 79 张真实照片上对比测试 **画面描述**（本地 MLX 小 VLM vs 云端 `gemini-3.5-flash-lite`）与 **每日/场景故事生成** 效果；
  3. 验证 **时间 + GPS 逆地理编码** 的日内场景自动分段效果。

### Phase 1 · 原生工程底座与数据引擎（无 GUI 阶段）
- **目标**：搭建纯 SwiftPM（Swift 6 / `arm64` / 零 Xcode）工程结构（`PickyCore` / `PickyPlatform` / `PickyCLI`），打通完整数据闭环与单元测试：
  - `PhotoKitAdapter`（个人 + iCloud 共享图库、512/1024px 本地缩略图、`PHPersistentChangeToken` 增量同步、单次批量 `deleteAssets`）；
  - `AppleVisionAdapter`（FeaturePrint Rev 2 / Aesthetics / FaceCaptureQuality / OCR / 人脸切框）；
  - `PickySQLiteStore`（系统 `libsqlite3` + WAL + FTS5 + `geo_cache`）；
  - `Decision2Client` + 可插拔 `CaptionProvider` / `NarrativeProvider`；
  - `picky` 伴生 CLI（支持命令行扫描、增量分析、导出 HTML 与回归评测）。

### Phase 2 · Lightroom 级原生 macOS 界面与做题工作台（MVP 发布）
- **目标**：复用 `quill` 视觉语言与控件库（`PickyTheme` / `PickyControls` / 120Hz 弹簧动效 / macOS 26+ Liquid Glass），交付完整可用的 `Picky.app`：
  - 时光回忆总览（按天日历流 + 故事卡片 + 整理进度）；
  - 单日沉浸剧场（时间 + GPS 场景章节 + 地图锚点 + AI 故事导览）；
  - 做题式决策工作台（单张左滑右滑快捷键、相似组自由留 0/1/2/多张、1:1 人脸同步放大与 Blink 闪烁对比、`⌘Z` 撤回）；
  - 待删暂存箱与单次 PhotoKit 安全提交台。

### Phase 3 · 6.6 万张全库深度回忆索引与智能检索
- **目标**：把 Picky 从“日常增量整理器”扩展为“个人终身影像回忆库”：
  - 低优先级后台全库冷扫与断点续跑（插电/空闲自动推进）；
  - 人物身份识别（本地人脸聚类命名或可选导入苹果人物姓名）；
  - 混合全文 + 语义自然语言搜图（“宝宝去年冬天穿蓝黄外套在雪地里”）；
  - 年度/月度回忆摘要与空间释放统计面板。

---

## 2. 当前待拍板议题（在进入 Phase 1 前逐步确认）

| # | 议题 | 候选方案 | 当前倾向 |
| --- | --- | --- | --- |
| **1** | **6.6 万张全库「画面中文描述」与「日故事」引擎** | A. **Magpie 黄金分工（已实测）**：全库批量描述用 `auto/gpt-6-luna`（6.6 万张约 **¥33**，4.7s/6 图），按天分场景讲故事用 `auto/gpt-6.1-terra`（**¥0.05/天**，6.7s/天，零幻觉），精品日可选 `auto/gemini-4-neon`<br>B. 本机 MLX 小 VLM（`Qwen3-VL-4B` / `Gemma 4 E4B`，¥0，全库挂机 3–6h，100% 离线） | **实测强推 A**（比 Batch 更便宜且实时，质检继续直连 `gemini-decision-2`），保留 B 作为纯离线开关 |
| **2** | **人物身份识别路线** | A. 免 FDA 本地人脸向量聚类（Vision 切脸 + InsightFace/ArcFace，填一次 Top 20 姓名）<br>B. 授一次 FDA 只读导入 Apple Photos 已认好的 `ZPERSON` 人物姓名表 | 默认做 A（零 FDA、Schema 稳健），B 作为可选一键导入工具 |
| **3** | **GPS 逆地理编码来源** | A. Apple 原生 `CLGeocoder` / `MKReverseGeocodingRequest` + SQLite 110m 网格永久缓存<br>B. 离线城市/区县数据包兜底 + Apple 逆地理补全 POI | 选 A（零额外数据体积，配合 `geo_cache` 限流无压力） |
| **4** | **「每日故事」生成风格与触发时机** | 仅在用户点击进入某天或后台扫完当天后按需生成；风格可选「平实纪实（客观时间/地点/人物）」或「温暖手账」 | 默认「平实纪实、绝不脑补照片外事实」，支持设置页切换口吻 |
