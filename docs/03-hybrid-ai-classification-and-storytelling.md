# 03 · 混合 AI 分类、连拍优选与日故事生成引擎

> 状态：`v0.1-verified`（2026-12-28，Stage 1 / Stage 2 已基于近 30 天 79 张真实照片完成 65 次实测消融；语义描述、人物聚类与日故事模块为 v4 目标设计）

---

## 1. 四层混合流水线总览

Picky 将“照片理解与筛选”拆分为成本、延迟和能力严格分层的四段流水线：

```mermaid
flowchart LR
    L0["L0 · 本机零成本层 (ANE ~36ms/张)\nPhotoKit 元数据(时间/GPS/截屏/收藏)\nVision: FeaturePrint Rev2 + Aesthetics\nFaceQuality + OCR + 会话内距离矩阵"]
    L1["L1 · Decision 2 批量初筛 (low 512px)\n按天对齐 ≤22 张/批 · 0 output tokens\n6 大分类 + 模糊 + 人像瑕疵 + 质量 + 相似边"]
    L2["L2 · 混合聚类 + Decision 2 精排 (medium 1024px)\nVision+D2 混合门控 + 糊片桥接 + 文档隔离\n组内排序 + 差异度 + 推荐保留数 K (支持多留)"]
    L3["L3 · 回忆增强层 (可插拔)\n画面中文描述 (本地 MLX / Batch 云端)\n人物身份识别 (本地人脸聚类 / 可选 FDA)\n日与场景故事生成 (Narrative LLM)"]

    L0 --> L1 --> L2 --> L3
```

---

## 2. 真机实测踩出的算法规律（v1 → v3 演进实录）

在近 30 天 79 张真实照片上累计执行 65 次 `gemini-decision-2` 实验（含分辨率消融、单图对照、Prompt 精简、倒序位置偏差检验），验证出以下核心结论：

### 2.1 `gemini-decision-2` 实测特性与计费真相

- **接口协议**：`POST https://generativelanguage.googleapis.com/v1beta/decisions`，`model: "gemini-decision-2"`，复用 `~/.config/magpie/providers.json` 的 Google Key（与 `quill` 一致），**输出 Token 恒为 0**，定价 `$0.10 / 1M input tokens`。
- **分辨率计费避坑**：实测图像 Token 由块级 `resolution` 字段决定，而非像素尺寸自动缩放：
  - `resolution: "low"`：**256 tokens/张**（Stage 1 必选）
  - `resolution: "medium"`：**529 tokens/张**（Stage 2 组内对比必选）
  - 省略 `resolution` 默认 `high`：**~1,120 tokens/张（贵 4.4 倍！）**
- **Decision 2 校准差异**：`noul` 概率覆盖完整 `[0, 1]` 区间；`score.confidence` 表示分布围绕期望分的聚集度，而非最大档概率。

### 2.2 消融实验核心结论

| 实验项 | 实测结果 | 工程决议 |
| --- | --- | --- |
| **Batch-19 `low`(512px) vs Batch-19 `medium`(1024px)** | 19 张 × 7 题 = 133 决策中：**分类 19/19 零翻转、模糊 19/19 零翻转、人像瑕疵 19/19 零翻转** | Stage 1 锁定 `resolution: "low"` + 512px，省 52% 图像 Token 与 69% 负载体积 |
| **Batch-20 `low` vs Single-photo `medium`** | 糊片 `P14` 在批内给 `blur=0.978`，反而优于单图的 `0.796`（同批相邻清晰照提供了相对参照） | 批量推理不仅省请求，还提升了相对质量校准精度 |
| **冗余 `noul` 剪枝（v1 → v2 → v3）** | `cat_k.probabilities` 与独立 `food`/`doc`/`acc` `noul` 在 79 张上 **0 分歧（最大差值 0.014–0.061）** | 移除 3 组冗余 `noul`，Stage 1 总 Token 从 89.8K 降至 **67.9K**（成本降 ~25–37%） |
| **Prompt 措辞防误杀（v2 → v3）** | v2 把 `pflaw` 缩写为“是否闭眼”导致妈妈趴桌休憩照 `P12` 被误判 `0.79`；v3 恢复 *"accidentally closed mid-blink ... making it an unflattering reject"* 后准确降回低值，同时精准抓出真眨眼 `P03 (94%)` 与 `P09 (85%)` | 保留语义完整的判断契约，不为极限省字数牺牲精度 |
| **Stage 2 倒序位置偏差检验** | 对 3 组最大的 4 连拍（`C#07`, `C#09`, `C#13`）分别正序/完全倒序输入：**`choice` 与 `rank` 胜出者 3/3 = 100% 为同一张** | 无需对每组做双遍去偏，单遍 Stage 2 即可信 |

### 2.3 四大本地与混合护栏机制

1. **手动连拍时间窗修正**：真机中 100% 连拍均为手动按快门（0 组系统 Burst），相邻两张间隔经常在 **6–20 秒**（远超原设想的 `≤ 5s`）。Stage 1 将同日相似候选放宽至 `Δt ≤ 30 min`，并叠加 **10 分钟内 Vision FeaturePrint Rev 2 ≤ 0.58 的非相邻跳跃边（Skip-Edge）**——成功将交错拍摄的 `[P00, P03, P04]`（3 张广角合影）与 `[P01, P02]`（2 张特写）拆分为两个纯净连拍组，同时保留全景 `P17` 与特写 `P18` 为独立照片。
2. **糊片跨障桥接（Blur Rescue）**：当连拍中夹杂严重模糊帧（如 `P14`）时，其 Vision 特征距离会飙升至 `0.778` 导致本地断链。混合规则放行 `D2_sim ≥ 0.80 && (blur_a ≥ 0.60 || blur_b ≥ 0.60)`，成功将 `P14` 与 2.8s 后的 `P15` 归组并以 `99% vs 1%` 精准淘汰 `P14`。
3. **人像虚化（Bokeh）防误杀**：实测整图拉普拉斯方差会把大光圈虚化人像误判为低分糊片（`lap=156–232` 但 `aes=+0.53–0.60`）。判糊以 Decision 2 主体模糊信号 + Vision 美学分/人脸清晰度为准，彻底消除 Bokeh 误杀。
4. **文档、医疗影像与截屏硬隔离**：
   - 连续翻拍的 6 张多页文档（`P73–P78`）与 1 张脚部 X 光片（`P45`）全部以 `P(document) = 0.87–0.998` 归入受保护的**文档资料类**，且页间 `D2_sim = 0.005–0.013`，绝不进入连拍去重；
   - 原生 `isScreenshot == true` 强制走 PhotoKit 确定性分类，绝不与相机原片合并；
   - `isFavorite == true` 或 `adjustmentsState == .userAdjusted` 永久受保护，永不自动标删。

---

## 3. 分类体系与「多张自由保留」推荐算法（v4 演进）

### 3.1 扩展后的六大核心分类桶

| 分类桶 | 触发规则 | 默认处置策略 |
| --- | --- | --- |
| **相似连拍组 (`burst`)** | 系统 Burst 或 Vision+D2 混合聚类（≥2 张，排除截屏与文档） | 进入 Stage 2 精排，给出**推荐保留集（支持 1 张或多张）**，由用户在做题页自由增减 |
| **废片与瑕疵 (`flawed`)** | `blur ≥ 0.70` / `P(accidental) ≥ 0.70` / 严重闭眼遮挡（`pflaw ≥ 0.65 && qual < 2.2`） | 高置信糊片/误触预标待删；瑕疵人像标「人工复核」 |
| **菜品打卡 (`food`)** | `P(food) ≥ 0.70`（已精准排除餐厅人像） | 独立聚合，支持按周/月批量回顾清理或留精选 |
| **文档与资料 (`document`)** | `P(document) ≥ 0.65`（含翻拍纸质页、票据、白板、医疗影像、拍屏） | **保护归类**，绝不自动连拍去重；允许用户事后按需归档清理 |
| **系统截屏 (`screenshot`)** | `PHAsset.mediaSubtypes.contains(.photoScreenshot)` 确定性判定 | 独立批量清理桶 |
| **日常保留 (`keep`)** | 其余独立人像、风景与生活照 | 默认保留，参与按天/场景回忆时间线 |

### 3.2 连拍组「自由保留多张」的 Stage 2 信号升级

为支持用户在相似组内自由选择保留 0 / 1 / 2 / 多张，Stage 2 不再输出死板的二元“唯一胜者”，而是输出完整的**多维排序 + 冗余度向量**：

- 保留既有：`best_keeper`（`choice`）、`rank_ci`（0..4）、`sharp_ci`（0..2）、`expr_ci`（0..2）、组级 `distinct_multi`（`noul`）；
- **v4 新增每张候选 `redundant_ci`（`noul`，0 输出成本）**：*"Is Candidate `ci` essentially a redundant near-identical take of a better photo in this group (rather than capturing a distinct pose, angle, or expression worth keeping alongside it)?"*
- **智能默认预选张数 $K$**：
  - 组内所有无明显瑕疵（`rank ≥ 2.5` 且 `blur < 0.45`）且 `redundant_ci < 0.50` 的照片，全部进入默认推荐保留集合；
  - 若仅有第 1 名达标，默认预选留 1 张；若 2–3 张动作/表情各具特色，默认预选留 2–3 张；
  - 最终界面上用户随时可点任意照片或按数字键翻转保留状态，不受算法锁死。

---

## 4. 万级照片全库内容标注、人物识别与「每日故事」设计

针对本机实测的 **66,795 张照片** 规模与 **Apple M5 Max（40 核 GPU / 614 GB/s / 128 GB 统一内存）** 硬件条件，规划三项回忆增强能力：

### 4.1 画面内容描述与场景标注（66,795 张真机实测对照）

> **降本核心策略**：对连拍组，优先仅为组内代表照/留存照生成长文本描述（可再削减 30–50% 推理量），其余帧继承组级场景与地点上下文。

以下已在本机 Magpie（`http://127.0.0.1:3425/v1/chat/completions`，`512px` JPEG + `detail: "low"`，6 图一批严格 JSON 输出）上对 6 张代表照（餐厅合影、模糊照、急诊走廊、右脚钢针 X 光片、雪地幼童、午餐餐盘）完成实测：

| 方案 / 模型 | 路由 | 实测速度（6 图批） | 实测 Token（6 图） | 66,795 张全库估算费用 | 中文描述与细节实测评价 |
| --- | --- | --- | --- | --- | --- |
| **`auto/gpt-6-luna`**（`reasoning_effort: "none"`）**★ 性价比之王** | 本机 Magpie (`raven-local`) | **4.7s**（~0.78s/图，8 并发全库 `< 2h`） | `1,539 in` (~200/图) + `520 out` | **\$4.61（约 ¥33）** | **极高性价比**：512px 下准确识别右脚 X 光片两枚金属固定针、急诊室走廊躺地场景与 `P14` 模糊，JSON 100% 合法 |
| **`auto/gpt-6.1-terra`**（`reasoning_effort: "low"`） | 本机 Magpie (`raven-local`) | **6.7s** | `1,539 in` + `393 out` | \$39.01（约 ¥281） | 描述更凝练、克制无幻觉（准确区分“浅蓝色托盘”“小趾两根金属针”），更适合按天精讲故事而非 6.6 万张逐张批扫 |
| **`auto/gemini-4-neon`**（`reasoning_effort: "low"`） | 本机 Magpie (`raven-local`) | **16.9s** | `6,816 in` (~1,120/图) + `1,139 out` | \$417.84（约 ¥3,008） | 细节最丰富（能叫出虾仁/青菜/红薯、第五脚趾交叉钢针），但 Magpie 通道按 1,120 tok/图计费且含思考 Token，**严禁用于全库批量标注** |
| **云端 `gemini-3.5-flash-lite` Batch API** | 直连 Google Batch | 24h 异步交付 | ~320 in + 50 out / 图 | \$7.4（约 ¥53） | 无需挂本机，但实测价格反不如本机 Magpie 的 `auto/gpt-6-luna` 实时直出便宜 |
| **本机 MLX 小 VLM（如 `Qwen3-VL-4B-MLX-4bit` / `Gemma 4 E4B-MLX`）** | 独立本机 HTTP | M5 Max 约 3–6 张/秒（全库 3–6h） | 本地推理 | **¥0**（纯电费） | 100% 离线隐私不出机；通过独立本地服务按需调用，不打包进 `Picky.app` |
| **语义搜图向量（可选增强）** | 本地 SigLIP 2 / 云端 `gemini-embedding-2` Batch | 本地 ~5 分钟 / 云端异步 | — | 本地 **¥0** / 云端 **\$4.0（约 ¥29）** | 配合描述文本，实现混合全文 + 自然语言搜图 |

> **本机 Magpie 排坑实录（2026-12-28 实测）**：
> - `auto/claude-haiku-5-5`（CoreCode）当前返回 HTTP 401（Token 无效）；`cloudflare/deepseek-flash` 返回 HTTP 403（Cloudflare 拦截），暂不可用；
> - `auto/gpt-6-luna-decisions` 与 `auto/microsoft-decision-1.1` 在 `/v1/decisions` 上返回 HTTP 400（`raven-jp6` 不代理 Decisions API），因此**质检分类与连拍选优依然固定直连 Google `gemini-decision-2`（`POST /v1beta/decisions`）**；
> - 近 30 天 79 张跑完 Decision 2 v3 质检仅消耗 **97.5K tokens ≈ \$0.00975（约 7 分钱）**。

### 4.2 人物身份识别（“照片里是谁”）

通用 VLM 只能输出“年轻女性与男童”，无法直接识别家人姓名。提供两条清晰路线（均可在本地持久化到 SQLite `people` / `photo_faces`）：

1. **路线 A · 免 FDA 纯本地人脸向量聚类（推荐默认）**：
   - Apple Vision `VNDetectFaceRectanglesRequest` 切出人脸框 → 本地超轻量 **InsightFace / ArcFace** 提取 512 维人脸向量（M5 Max 全库 66,795 张约 **3 分钟、¥0**）；
   - 本地密度聚类（HDBSCAN / 余弦连通分量）自动归出高频人物簇；
   - 用户只需在界面上给 Top 10–20 个高频人物填一次名字（如「宝宝」「妈妈」「奶奶」），全库照片瞬间自动获得人物姓名标签，并可反向注入后续的故事生成上下文。
2. **路线 B · 可选 FDA 只读导入苹果人物库**：
   - 若用户不愿重新命名，可在设置中手动开启「从系统照片导入人物姓名」（需授予一次 Full Disk Access），只读查询 `Photos.sqlite` 的 `ZPERSON` + `ZDETECTEDFACE` 并一次性同步进 Picky 自己的 SQLite。

### 4.3 按天 / 场景切分与「每日故事」生成（Storytelling）

整理前先帮用户建立记忆上下文，是 Picky 区别于普通删图工具的核心体验：

1. **日内场景章节切分（Day → Scenes）**：
   - 综合三个信号自动分段：
     - **时间间隔**：相邻照片间隔 `> 45 分钟` 触发候选分段；
     - **GPS 空间位移**：拍摄地点移动 `> 300 米`（结合逆地理编码 POI / 商圈 / 城市）触发新场景；
     - **语义切换**：例如从餐厅人像切到医院拍片或翻拍文档。
   - 示例（基于本机 2026-11-28 真实数据）：
     - 场景 1（`11:58–12:32` · 餐厅）：妈妈与宝宝午餐合影，含 4 组连拍与 1 张糊片；
     - 场景 2（`12:42` · 休息区）：长辈喂宝宝吃水果（全景 + 特写）。
2. **故事导览生成（Narrative Summary）与实测三模型对比**：
   - 在真实整日样本 `2026-11-28`（19 张 512px 照片 + 时间戳 + v3 质检信号）上直接实测了三款 Magpie 多模态模型，三者均精准切出一致的 **4 个自然场景章节**（`[P00–P05]` 餐桌合影 → `[P06–P08]` 餐椅等餐 → `[P09–P16]` 亲密互动 → `[P17–P18]` 休息区喂食全景+特写）：
     - **`auto/gpt-6-luna`（`reasoning_effort: "none"`）**：**4.2s / 天**，单日成本 **¥0.0055（半分钱/天，一年约 ¥2）**；叙事流畅、分场景准确，偶有把表情瑕疵（`P09`）笼统写成“较模糊”的小误差；
     - **`auto/gpt-6.1-terra`（`reasoning_effort: "low"`）★ 推荐默认日故事模型**：**6.7s / 天**，单日成本 **¥0.053（5 分钱/天，一年约 ¥19）**；克制零幻觉（未供人名时不瞎猜称谓）、精准区分 `P14` 模糊 vs `P09` 表情瑕疵 vs `P03` 闭眼、明确建议 `P17/P18` 视角互补双留；
     - **`auto/gemini-4-neon`（`reasoning_effort: "low"`）★ 精品回忆可选**：**29.4s / 天**，单日成本 **¥0.68 / 天**；文采最温暖生动、画面细节抓得最细（浅蓝色羽绒服、翻菜单、嘴角食物），适合重要旅行日/年度相册手动触发精写。
   - **输出契约**：统一输出 `day_title` + `day_story`（2–3 句平实温暖导览，严禁编造画面外事实）+ 分场景 `scenes[]`（含 `time_range`、`photo_ids`、`summary`、`decision_tip`），写入 SQLite `days` / `scenes` 表后永久复用。

### 4.4 黄金多模型分工总表（已验证）

| 任务阶段 | 推荐主力模型 | 接入方式 | 成本量级 |
| --- | --- | --- | --- |
| **连拍聚类 / 废片质检 / 组内多留精排** | `gemini-decision-2` | 直连 Google `/v1beta/decisions` | 月约 ¥0.07（全库 6.6 万张约 ¥59） |
| **全库 6.6 万张画面中文描述 + 场景 + 标签** | `auto/gpt-6-luna`（离线备选：本机 MLX） | 本机 Magpie `/v1/chat/completions` | 6.6 万张全库约 **¥33**（实时流式，~2h） |
| **按天分场景 + 讲故事 + 整理建议** | `auto/gpt-6.1-terra`（省钱选 `luna` / 精品日选 `neon`） | 本机 Magpie `/v1/chat/completions` | **¥0.05/天**（一年约 ¥19） |
