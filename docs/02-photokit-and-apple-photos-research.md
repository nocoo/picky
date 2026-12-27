# 02 · Apple Photos 与 PhotoKit 真机调研实录

> 状态：`v0.1-verified`（2026-12-28，全部结论均在本机 Apple M5 Max / 128 GB / macOS 27.3.1 真实图库上实测验证）

---

## 1. 本机真实图库基线画像

通过只读探针扫描本机 `~/Pictures/Photos Library.photoslibrary`（数据库体积约 `2.58 GB`）：

| 维度 | 全库实测数据 | 近 30 天实测数据（2026-11-28 至 2026-12-27） |
| --- | --- | --- |
| **主图库照片总量**（个人 + iCloud 共享图库） | **66,795 张**（跨 2002–2026，峰值 2021 年 10,790 张） | **79 张**（分布 23 天） |
| **主图库视频总量** | 3,288 个 | 64 个（一期跳过） |
| **Live Photo / 截屏 / 收藏 / 系统连拍** | 截屏 262 · 收藏 149 · 系统连拍 9 组 | Live Photo 52 · 截屏 1 · 收藏 1 · 系统连拍 0 组 |
| **`canPerform(.delete)` 可删比例** | **66,795 / 66,795（100%）** | **79 / 79（100%）** |
| **旧版共享相簿（`.typeCloudShared`）** | 8 个相簿 / **1,125 张**（`canDelete = 0`，只读） | 0 张 |

---

## 2. 共享图库 vs 共享相簿（实测权限边界）

Apple Photos 中存在两套容易混淆的“共享”机制，实测差异如下：

1. **iCloud 共享图库（iCloud Shared Photo Library）— 完全纳入范围**
   - PhotoKit 查询 `.typeUserLibrary`（默认行为）时，**个人图库与 iCloud 共享图库会自动合并返回**。
   - 真机样本验证：近 30 天 79 张照片中包含不同设备编号（如 `IMG_3272.HEIC`、`IMG_1993.JPG`、`IMG_4109.PNG`）的家庭共享照片，且全库 66,795 张实测 `asset.canPerform(.delete)` **全部为 `true`**。
   - 通过 `PHAssetChangeRequest.deleteAssets` 删除后进入「最近删除」并自动同步至 iCloud。
2. **旧版「共享相簿」（Shared Albums / `.typeCloudShared`）— 明确排除**
   - 必须显式在 `PHFetchOptions.includeAssetSourceTypes` 加入 `.typeCloudShared` 才会返回；
   - 实测本机 8 个共享相簿共 1,125 张照片：`asset.canPerform(.delete)` **全部为 `false`**，且 `PHAssetCollection.canPerform(.removeContent)` **全部为 `false`**；
   - 此外，旧版共享相簿的副本本身已被苹果压缩且**不计入 iCloud 存储空间**，无清理价值。

---

## 3. PhotoKit 工程实测踩坑与最佳实践

### 3.1 重大坑点：`deliveryMode = .fastFormat` 在 macOS 上返回 64px 马赛克

原调研方案建议设置 `options.deliveryMode = .fastFormat`，但在 macOS 27.3.1 真机实测 79 张照片中：
- `.fastFormat` 对 **79 / 79 张全部返回了 `64×48` / `48×64` / `37×64` / `32×32` 的极小图**，且 `PHImageResultIsDegradedKey` 竟为 `false`！这种尺寸完全无法用于模糊检测、人脸质量评估或多模态 AI 推理。
- **正确配置**：
  ```swift
  let opts = PHImageRequestOptions()
  opts.isNetworkAccessAllowed = false        // 严禁拉网下载 iCloud 原图
  opts.deliveryMode = .highQualityFormat     // 拿到真实目标尺寸的本地缓存预览
  opts.resizeMode = .fast
  ```
- **实测命中率与速度**：
  - `512×512`（Stage 1 质检与本地 Vision）：**79 / 79（100% 本地命中）**，零 iCloud 拉网，输出标准 `512×384` / `384×512` 清晰缩略图；
  - `1024×1024`（Stage 2 连拍精排与大图审片）：**78 / 79（98.7% 本地命中）**，唯一未命中的 `IMG_4109.PNG` 自动无缝回退至 `512px`；
  - 79 张端到端耗时（PhotoKit 拉图 + 512/1024 导出 + 4 项 Vision + Laplacian）：**3.08 秒（约 39 ms/张）**。

### 3.2 系统连拍隐藏帧：`includeAllBurstAssets`

- `PHFetchOptions.includeAllBurstAssets` 默认值为 `false`，会隐藏系统连拍（Burst Mode）中的非代表帧（本机全库实测差值约 122 张）。
- Picky 扫描时必须显式设置 `opts.includeAllBurstAssets = true`，才能让用户在连拍组里看到所有帧并自由挑选保留张数。

### 3.3 Hardened Runtime 签名与 TCC 权限坑点

- **Entitlement 铁律**：启用 Hardened Runtime（`codesign --options runtime`）打包时，若 `.entitlements` 未声明以下字段，`PHPhotoLibrary.requestAuthorization(for: .readWrite)` 不会弹出系统授权框，而是**毫秒级直接返回 `.denied (2)`**：
  ```xml
  <key>com.apple.security.app-sandbox</key>
  <false/>
  <key>com.apple.security.personal-information.photos-library</key>
  <true/>
  ```
- **签名证书选择坑点**：login keychain 中可能存在多个同名 `Apple Development` 证书（其中旧证书已吊销）。使用已吊销证书签名会导致 `codesign --verify --strict` 报 `CSSMERR_TP_CERT_REVOKED` 且被 macOS 拦截无法启动（POSIX 163）。打包脚本必须按 SHA-1 指纹选定有效证书并强校验 `codesign --verify --deep --strict`。
- **禁止 Ad-hoc 签名**：Ad-hoc 签名（`-`）在每次重编后 CDHash 改变，会导致 macOS 反复弹窗索要照片权限。

### 3.4 批量删除安全流（Fail-Closed）

- 筛选过程中**绝不逐张或逐组调用 `PHAssetChangeRequest.deleteAssets`**；
- 所有待删项先写入本地 SQLite 暂存队列，待用户审阅完毕在提交确认台一次性提交：
  1. 提交前再次过滤 `isFavorite == false`（若开启收藏保护）与 `canPerform(.delete) == true`；
  2. 单次 `PHPhotoLibrary.shared().performChanges` 调用 `deleteAssets`，系统**只弹一次确认框**；
  3. 照片全部安全进入 Apple Photos「最近删除」保留 30 天，并自动同步至 iCloud。

---

## 4. macOS 15–27 系统原生能力实测边界

| 系统能力 | 可用版本 | 本机实测结果 | 在 Picky 中的定位 |
| --- | --- | --- | --- |
| **`VNCalculateImageAestheticsScoresRequest`** | macOS 15+ | **完全可用**，ANE 热态连同特征/人脸总计 **9.1 ms/张**；返回 `overallScore ∈ [-1, 1]` 与 `isUtility`（精准抓出 6 张翻拍文档 + 1 张 X 光片） | **彻底取代直读 `Photos.sqlite` 取美学分的黑客方案**，零 FDA 依赖 |
| **`VNGenerateImageFeaturePrintRequest` Rev 2** | macOS 14+ | **完全可用**，同场景距离 `0.11–0.58`，切场景 `0.68–0.95` | 30 分钟会话内成对距离矩阵与非相邻跳跃边（Skip-Edge） |
| **`VNDetectFaceCaptureQualityRequest` Rev 3** | macOS 14+ | **完全可用**，输出人脸框与综合质量分 | 辅助筛选人像与切出人脸框供人物识别 |
| **`PHAsset.adjustmentsState`** | macOS 15+ | **完全可用**，区分 `.none` / `.userAdjusted` / `.cameraAutoAdjusted` | 精准识别用户手工修过的照片并默认保护 |
| **`PHAsset.extendedMetadata`** | macOS 27+ | **完全可用**（`prefetchAssetExtendedMetadata = true`），提供 `caption`、`keywords`、`originalFilename`、`timeZone` | 替代 macOS 27 已废弃的 `PHAssetResource.originalFilename`，提供精确拍摄时区 |
| **`PHAsset.location`（GPS）** | macOS 10.13+ | 零网络元数据直出经纬度 | 结合时间做「日内场景切分」与地图/地点逆地理编码 |
| **`FoundationModels`（`.vision`）** | macOS 27+ | SDK 已暴露 `Attachment(cgImage)`，但本机实测 `availability` 返回 **`deviceNotEligible`**（受地区限制） | **不依赖**；仅作为未来地区放开后的可选 Provider |
| **PhotoKit `smartFolderFaces`** | macOS 10.13+ | 返回空数组，**不暴露** Apple Photos 内部已命名的人物库 | 人物身份识别需走本地人脸向量聚类（免 FDA）或可选 FDA 只读 `Photos.sqlite` |
| **直读 `Photos.sqlite`** | — | 无 FDA 时报 `authorization denied` | 主链路**完全不依赖**，仅作为未来可选的高级“导入苹果人物姓名”插件开关 |
