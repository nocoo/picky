# 02 · Apple Photos、PhotoKit 与本机 Swift 桥真机调研实录

> 状态：`v0.2-verified`（2026-12-28，全部数据与接口边界均在本机 Apple M5 Max / 128 GB / macOS 27.3.1 真实图库上实测验证）

---

## 1. 本机真实图库精确普查（0 未知大小）

通过只读探针全量遍历本机 `~/Pictures/Photos Library.photoslibrary`（全部资产的 `PHAssetResource.dataSize` 精确汇总，扫描耗时 89.8 秒，未知体积资产为 **0**）：

| 资产类别 | 数量 | 精确体积 | 占比 / 备注 |
| --- | --- | --- | --- |
| **主静态照片原图**（`.photo`） | **66,788**（共 66,795 图像资产） | **363.83 GB** | 跨 2002–2026，峰值 2021 年 10,790 张 |
| **照片编辑后成品图**（`.fullSizePhoto`） | 1,464 | **2.81 GB** | 用户手工修图生成的渲染版本 |
| **Live Photo 伴生短视频**（`.pairedVideo`） | 10,977 | **41.23 GB** | 每张 Live Photo 附带约 3.5–5 MB `.mov` |
| **照片体系小计**（原图 + 编辑 + Live） | **66,795 图像资产** | **407.87 GB** | 一期只索引与展示静态帧，**不向云端上传原图** |
| **独立视频文件**（原视频 + 编辑渲染） | **3,288 视频资产** | **245.32 GB** | 原视频 244.36 GB + 编辑渲染 0.96 GB（一期跳过） |
| **主图库总计（个人 + iCloud 共享图库）** | **70,083 资产** | **653.19 GB** | 全部静态照 `canPerform(.delete)` = **66,795 / 66,795 (100%)** |
| **旧版共享相簿**（`.typeCloudShared`） | 8 个相簿 / 1,125 张 | — | `canDelete = 0`，API 硬只读，明确排除 |

### 1.1 原图文件格式分布（66,788 张主静态照）

| 格式 | 张数 | 占比 | 浏览器原生渲染兼容性与处理方式 |
| --- | --- | --- | --- |
| **JPEG** | 50,713 | 75.9% | 全浏览器原生支持 |
| **HEIC** | 13,746 | 20.6% | Chrome / Firefox **不原生支持**；`PickyBridge` 需经 macOS `ImageIO` 实时转码为 WebP / JPEG |
| **RAW（DNG / CR2 / ARW 等）** | 1,965 | 2.9% | 浏览器**不可直接渲染**且单张体积巨大；`PickyBridge` 转码预览流，下载原片时直接流式输出原文件 |
| **PNG** | 364 | 0.5% | 全浏览器原生支持（主要为截屏与保存图片） |

### 1.2 「优化 Mac 储存空间」实测命中率

在本机开启「优化 Mac 储存空间」的前提下，全库均匀抽样 60 张历史照 + 20 张近期照 + 20 个视频实测原图在本地磁盘的留存率：

- **近期照片（2026-12）**：20 / 20（100%）原图留在本地；
- **全库历史照片（2002–2026）**：**50 / 60（约 83%）仅在 iCloud 云端（`inCloud = true`）**，本地只有系统缓存预览图；
- **视频抽样**：**20 / 20（100%）原视频仅在 iCloud 云端**；
- **架构结论**：绝不在后台静默把 653 GB 原始资产从 iCloud 拉回再上传到 R2（不仅触发约 540 GB iCloud 下行限速与百小时级同步，还会违背“Apple Photos 是唯一原图母库”的轻量化定位）。云端 R2 仅存储轻量 WebP 预览图（全库 512px 缩略图仅约 **3 GB**，直接命中免费 10 GB 额度）。

---

## 2. 共享图库 vs 共享相簿（实测权限边界）

Apple Photos 中存在两套容易混淆的“共享”机制，实测差异如下：

1. **iCloud 共享图库（iCloud Shared Photo Library）— 完全纳入范围**
   - PhotoKit 查询 `.typeUserLibrary`（默认行为）时，**个人图库与 iCloud 共享图库自动合并返回**；
   - 真机样本验证：近 30 天 79 张照片中包含多台家庭设备拍出的共享照片，且全库 66,795 张实测 `asset.canPerform(.delete)` **全部为 `true`**；
   - 通过 `PHAssetChangeRequest.deleteAssets` 删除后进入「最近删除」并自动同步至 iCloud。
2. **旧版「共享相簿」（Shared Albums / `.typeCloudShared`）— 明确排除**
   - 必须显式在 `PHFetchOptions.includeAssetSourceTypes` 加入 `.typeCloudShared` 才会返回；
   - 实测本机 8 个共享相簿共 1,125 张照片：`asset.canPerform(.delete)` 与 `PHAssetCollection.canPerform(.removeContent)` **全部为 `false`**，且本身被压缩不计入 iCloud 配额。

---

## 3. 原图访问能力与 5 大工程边界（`PickyBridge` 设计依据）

通过 PhotoKit `PHAssetResourceManager` 与 `PHImageManager`，本机 `PickyBridge` **可以完整读取高清渲染图与未压缩原始字节流**，但工程上必须妥善处理以下 5 个真机边界：

1. **格式转码（HEIC / RAW → WebP / JPEG）**：
   - 浏览器内嵌展示（尤其是 Chrome/Edge）无法直接解码 13,746 张 HEIC 与 1,965 张 RAW；
   - `PickyBridge` 统一通过 macOS 系统级 `ImageIO`（`CGImageSource` / `CGImageDestination`）在内存中把任意源格式转为浏览器兼容的 WebP / JPEG（带正确 EXIF 朝向旋转与 Display P3 / sRGB 色彩空间转换）；仅当用户显式点「下载原图」时才原样吐出原始字节流。
2. **iCloud 按需拉原图与防爆盘**：
   - 常规扫描、缩略图生成、Vision 推理与云端轻预览上传，一律强制 `isNetworkAccessAllowed = false`（只读本地缓存，绝不拉网）；
   - 仅当用户在浏览器大图页**显式点击「加载原图 / 1:1 放大 / 下载原片」**且目标原图在 iCloud 时，`PickyBridge` 才按单张开启 `isNetworkAccessAllowed = true` 并通过 SSE/进度回调向前端展示拉取进度。
3. **编辑版本双轨（原图 vs 编辑成品）**：
   - 本机实测有 1,464 张照片同时存在 `.photo`（拍摄原片）与 `.fullSizePhoto`（用户调色/裁剪成品，共 2.81 GB）；
   - 默认浏览与生成云端预览一律展示**当前编辑成品**（`PHImageRequestOptionsVersion.current`），确保网页看到的与 Apple Photos 一致；`PHAsset.adjustmentsState == .userAdjusted` 的照片默认受保护，永不自动标删。
4. **Live Photo 双资源结构**：
   - 10,977 张 Live Photo 同时包含静态主图 + `.pairedVideo`（`.mov`）；一期只导出和展示高画质静态帧，二期可由 `PickyBridge` 按需流式吐出 `.pairedVideo` 实现悬停动态播放。
5. **批量扫描防系统休眠与磁盘抖动**：
   - 若未来执行大规模全库预览转码，需配合 `ProcessInfo.beginActivity` 防睡眠、限制并发度（4–6 路）并采用流式内存转码（避免在磁盘写满临时文件）。

---

## 4. PhotoKit 真机核心踩坑与最佳实践

### 4.1 重大坑点：`deliveryMode = .fastFormat` 在 macOS 上返回 64px 马赛克

实测 macOS 27.3.1 上对 79 张照片设置 `.fastFormat` 时，**79 / 79 张全部返回 `64×48` / `32×32` 的极小图**，且 `PHImageResultIsDegradedKey` 仍为 `false`！

**正确配置**：
```swift
let opts = PHImageRequestOptions()
opts.isNetworkAccessAllowed = false        // 常规扫描严禁拉网下载 iCloud 原图
opts.deliveryMode = .highQualityFormat     // 拿到真实目标尺寸的本地缓存预览
opts.resizeMode = .fast
```

**实测命中率与性能**：
- `512×512`（Stage 1 质检、Vision 推理与 R2 基础缩略图）：**79 / 79（100% 本地命中）**；
- `1024×1024`（Stage 2 精排与高清预览）：**78 / 79（98.7% 本地命中）**，未命中项自动平滑回退至 `512px`；
- 79 张端到端耗时（拉图 + 512/1024 导出 + 4 项 Vision + Laplacian）：**3.08 秒（约 39 ms/张）**。

### 4.2 系统连拍隐藏帧：`includeAllBurstAssets`

- `PHFetchOptions.includeAllBurstAssets` 默认为 `false`，会隐藏系统连拍中的非代表帧（本机全库差值约 122 张）；
- `PickyBridge` 扫描时必须显式置 `true`，才能在连拍做题页呈现全部连拍帧供用户多选保留。

### 4.3 Hardened Runtime 签名与 TCC 权限坑点

- **Entitlement 铁律**：启用 Hardened Runtime（`codesign --options runtime`）打包 `PickyBridge.app` 时，`.entitlements` 必须显式包含：
  ```xml
  <key>com.apple.security.app-sandbox</key>
  <false/>
  <key>com.apple.security.personal-information.photos-library</key>
  <true/>
  ```
  否则 `PHPhotoLibrary.requestAuthorization(for: .readWrite)` 不会弹授权框，直接毫秒级返回 `.denied (2)`。
- **签名证书选择坑点**：login keychain 若并存同名已吊销与有效 `Apple Development` 证书，按 CN 模糊匹配可能签成已吊销证书，导致 `CSSMERR_TP_CERT_REVOKED` 且被 macOS 拦截启动（POSIX 163）。构建脚本必须按有效证书 SHA-1 指纹显式签名，并校验 `codesign --verify --deep --strict`。
- **禁止 Ad-hoc 签名**：Ad-hoc（`-`）每次重编 CDHash 变化会导致 macOS 反复重新请求照片权限；使用个人 Apple ID 免费 `Apple Development` 证书签名的 macOS 本地 App **无 7 天过期限制**，可永久自用。

### 4.4 批量删除安全流（Fail-Closed）

- 浏览器端（包括出门在外的手机端）标记待删后仅写入云端 D1 `triage_decisions` 与 `delete_jobs` 队列，绝不逐张触发系统删除；
- 回到 Mac 后由 `PickyBridge`（或用户点击确认执行）拉取待执行批次：
  1. 执行前强校验 `isFavorite == false`（受保护时）、`adjustmentsState != .userAdjusted`（可选保护）与 `canPerform(.delete) == true`；
  2. 单次 `PHPhotoLibrary.shared().performChanges` 提交整批 `deleteAssets`，系统**只弹一次确认框**；
  3. 照片全部安全进入 Apple Photos「最近删除」（保留 30 天并自动同步至 iCloud），执行回执写回云端 D1。

---

## 5. macOS 15–27 系统原生能力实测边界

| 系统能力 | 可用版本 | 本机实测结果 | 在 `PickyBridge` 中的定位 |
| --- | --- | --- | --- |
| **`VNCalculateImageAestheticsScoresRequest`** | macOS 15+ | **完全可用**，ANE 热态连同特征/人脸总计 **9.1 ms/张**；输出 `overallScore ∈ [-1, 1]` 与 `isUtility`（精准抓出 6 张翻拍文档 + 1 张 X 光片） | **彻底取代直读 `Photos.sqlite` 取美学分**，零 FDA 依赖 |
| **`VNGenerateImageFeaturePrintRequest` Rev 2** | macOS 14+ | **完全可用**，同场景距离 `0.11–0.58`，切场景 `0.68–0.95` | 30 分钟会话内成对距离矩阵与非相邻跳跃边（Skip-Edge） |
| **`VNDetectFaceCaptureQualityRequest` Rev 3** | macOS 14+ | **完全可用**，输出人脸框与综合质量分 | 辅助筛选人像、切出人脸框用于本地人物聚类及网页 1:1 自动对焦眼部 |
| **`PHAsset.adjustmentsState`** | macOS 15+ | **完全可用**，区分 `.none` / `.userAdjusted` / `.cameraAutoAdjusted` | 精准识别用户手工修图并默认保护 |
| **`PHAsset.extendedMetadata`** | macOS 27+ | **完全可用**（`prefetchAssetExtendedMetadata = true`），提供 `caption`、`keywords`、`originalFilename`、`timeZone` | 替代 macOS 27 已废弃的 `PHAssetResource.originalFilename`，提供精确拍摄时区 |
| **`PHAssetResource.dataSize`** | macOS 27+ | **完全可用**，0 未知项秒算全库体积 | 精准统计释放空间与原图尺寸 |
| **`PHAsset.location`（GPS）** | macOS 10.13+ | 零网络元数据直出经纬度 | 日内轨迹还原、场景分段与逆地理编码 |
| **`FoundationModels`（`.vision`）** | macOS 27+ | 本机实测返回 **`deviceNotEligible`**（地区限制） | **不依赖**，完全走多层云端/本机 Magpie 模型 |
| **PhotoKit `smartFolderFaces`** | macOS 10.13+ | 返回空数组，**不暴露** Apple Photos 内部人物姓名 | 人物身份走本地人脸向量聚类（免 FDA）或可选一次性 FDA 导入 |
| **直读 `Photos.sqlite`** | — | 无 FDA 报 `authorization denied` | 主链路**零依赖** |
