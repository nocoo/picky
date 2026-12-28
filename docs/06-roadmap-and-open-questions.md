# 06 · 分阶段演进路线、一期边界锁定与后续备选池

> 状态：`v0.3-locked`（2026-12-28，已按“一期极简聚焦、拒绝范围蔓延”原则锁定边界，所有扩展想法统一下沉至二期备选池）

---

## 1. 分阶段演进路线图

### Phase 0 · 算法稳定与原型校验（已完成主力验证，收尾校准）
- **已完成**：
  - 全库 66,795 张 / 653.19 GB 真机精确普查、共享图库权限验证、83% 优化储存与原图访问边界确认；
  - `gemini-decision-2` v1 → v3（65 次实测）质检聚类规则稳定，静态交互原型 HTML 验证通过；
  - 本机 Magpie 三模型（`gpt-6-luna` / `gpt-6.1-terra` / `gemini-4-neon`）完成批量画面标注与整日分场景故事基准测试。
- **剩余收尾**：
  - 锁定 Stage 2 新增 `redundant_ci` 多张保留提示词与阈值（可用剩余 35 次实验额度验证）；
  - 确认「每日还原故事」最终 JSON 字段结构，确保与个人其他生活数据源字段对齐。

### Phase 1 · L1 混合底座骨架打通（`PickyBridge` + 云端 Workers / D1 / R2 / CF Access）
- **目标**：先跑通最小端到端闭环（以近 30 天真实照片切入），验证线上线下协作体验：
  - **云端（Cloudflare）**：搭建 Bun + Vite + React 19 + `@nocoo/basalt` + Workers + D1 + R2 项目骨架（复用 `wooly` 同源 `cf` CLI、Access JWT 守卫与 Miniflare 测试隔离架构）；配置 Dev 与 Prod 共库链路及 Caddy 本地域名；
  - **本机桥（`PickyBridge.app`）**：纯 SwiftPM + Swift 6（~700 LOC），实现 PhotoKit 增量读取、`VNCalculateImageAestheticsScoresRequest` + `FeaturePrint`、WebP/JPEG 转码流、`Origin` + 配对 Token 安全边界、以及按天策略上传 512px/1600px 预览到 R2；
  - **AI 编排流水线**：把 Vision + Decision 2 + Magpie（Luna/Terra）串成一键增量分析任务，把结果落入云端 D1。

### Phase 2 · L2 云端智能相册、人生回顾与 Day-Memory API（核心 MVP）
- **目标**：交付真正每天都会打开用的个人云相册与人生记忆库：
  - 时光流与日历总览（自带「历史上的今天」首屏模块）；
  - 单日沉浸剧场（时间轴 + GPS 110m 逆地理停留点与足迹地图 + AI 每日还原故事 + 按天云端同步档位切换 + 按需 `Neon` 精写）；
  - `MediaSourceRouter` 完整落地（在家直连本机桥秒看高清/原图，外出自动平滑降级云端 R2 预览或文字占位）；
  - **Day-Memory REST API v1** 上线（`/day/:day`、`/range`、`/on-this-day`、`/search`），供外部多源日常回顾系统接入。

### Phase 3 · L3 Lightroom 级智能筛选工作台与跨端安全删图
- **目标**：在回忆上下文之上交付高爽感的照片整理应用：
  - 做题工作台（单张左滑右滑快捷键、相似连拍组自由多留 `0 / 1 / 2 / 多张 / 全留`、基于人脸框的 1:1 同步放大与 Blink 闪烁对比、`⌘Z` 撤回）；
  - 专题清理桶（菜品打卡、系统截屏、过期文档按月速清）；
  - 跨端待删队列（云端 D1 `delete_jobs` + 本机 `PickyBridge` 单次 `PHAssetChangeRequest.deleteAssets` 安全提交进「最近删除」）。

### Phase 4 · 全库 6.6 万张深度回忆索引、人物相册与受控分享
- **目标**：把近 24 年全部历史影像激活为终身个人档案：
  - 低优先级后台全库冷扫（66,795 张 512px WebP 缩略图约 3 GB 入 R2 免费额度 + `gpt-6-luna` 全库中文描述约 ¥33）；
  - 本地人脸向量聚类（Vision 切脸 + InsightFace/ArcFace 免 FDA）与 Top 人物命名，反哺故事称谓与人物成长轴；
  - 足迹世界地图 + 自动旅行聚类；
  - **精选云端分享相册**：一键把选定回忆（仅压缩高清图）发布为受 Cloudflare Access 邮箱白名单保护的独立相册链接，随时可撤回；按需追加 MCP Server 薄壳。

---

## 2. 进入 Phase 1 前待拍板的 4 个小决策

| # | 议题 | 候选方案 | 当前建议 |
| --- | --- | --- | --- |
| **1** | **域名与端口登记** | 线上生产域名 `picky.hexly.ai`，本地开发 `picky.dev.hexly.ai` + 本机桥 `picky-bridge.dev.hexly.ai`（登记入 `system0-machine-caddy` `7000` 段个人端口） | 沿用个人项目统一规范，开始 Phase 1 时一并登记 |
| **2** | **全库默认云端图片同步基线** | A. 全库默认 `thumb_only`（512px WebP，6.6 万张仅 ~3 GB 免费额度内）+ 最近 1 年/收藏默认 `hd_preview`（1600px），任意单日可随时手动升降档<br>B. 默认 `none`（仅元数据与故事上云），只对用户点选的日期传缩略图/压缩高清 | **推荐 A**：全库 3 GB 零月费即可在手机上随时翻看 24 年「历史上的今天」，隐私敏感日单独一键设 `none` 即可 |
| **3** | **Day-Memory API 的外部消费者契约** | 除基础字段（`story`、`places`、`people`、`scenes`、`highlights`）外，是否预留外部系统反向写回的“当日外部事件摘要”（或保持 Picky 纯只读供数，由上游中台做融合） | **建议 Picky 保持纯粹只读供数**（单向清晰，不做反向耦合），由你的上游多源每日回顾系统统一聚合照片 + 日程 + 消费等数据 |
| **4** | **人物身份识别初始冷启动** | A. 免 FDA 纯本地人脸向量聚类（Vision 切脸 + InsightFace，给 Top 20 填一次名字）<br>B. 授一次 FDA 只读导入 Apple Photos 现有 `ZPERSON` 姓名表 | 默认做 A（免 FDA、零苹果 Schema 变更风险），若 6.6 万张历史人物懒得重命名再补一个一次性导入脚本 B |

---

## 3. 明确延后的二期备选池（一期严格不做）

以下能力已讨论确认**不纳入一期范围**，避免分散主线精力，待一期稳定上线后按实际使用体感挑拣：

- 跨天「旅程 / 事件」自动聚合（Trips）；
- 人工记忆批注（Day Note / Photo Note）与基于批注重写故事；
- 视频轻量封面帧占位与 Live Photo 悬停动态播放；
- 语义向量搜图（本地 SigLIP 2 / Vectorize）；
- 人物成长对比轴、双人同框交集筛选与周/月/年回顾报告（Life Wrapped）；
- 传统自定义相簿与读取 Apple Photos 已有相簿；
- 跨天重复照 pHash 去重、老照片缺失 GPS 时间近邻补齐、批量原图打包导出；
- 细粒度隐私隐藏分层、同步与 AI 费用仪表盘、Markdown 日记一键导出。
