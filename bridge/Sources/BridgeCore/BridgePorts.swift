import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

public enum PhotoAuthStatus: String, Sendable, Codable {
    case authorized
    case limited
    case denied
    case notDetermined
}

public enum BridgeImageSize: String, Sendable, CaseIterable {
    case px512 = "512"
    case px1024 = "1024"
    case px2048 = "2048"
    case original = "original"

    public var maxEdgePixels: CGFloat? {
        switch self {
        case .px512: return 512
        case .px1024: return 1024
        case .px2048: return 2048
        case .original: return nil
        }
    }
}

public struct PhotoAssetRecord: Codable, Sendable, Equatable {
    public let localId: String
    public let filename: String
    public let creationTs: Double
    public let dayKey: String
    public let captureTzOffset: Int
    public let pixelWidth: Int
    public let pixelHeight: Int
    public let isFavorite: Bool
    public let isScreenshot: Bool
    public let isLivePhoto: Bool
    public let isUserAdjusted: Bool
    public let canDelete: Bool
    public let lat: Double?
    public let lng: Double?
    public let burstId: String?

    public init(
        localId: String,
        filename: String,
        creationTs: Double,
        dayKey: String? = nil,
        captureTzOffset: Int? = nil,
        pixelWidth: Int,
        pixelHeight: Int,
        isFavorite: Bool,
        isScreenshot: Bool,
        isLivePhoto: Bool,
        isUserAdjusted: Bool,
        canDelete: Bool,
        lat: Double?,
        lng: Double?,
        burstId: String? = nil
    ) {
        let cal = Calendar.autoupdatingCurrent
        let date = Date(timeIntervalSince1970: creationTs)
        let resolvedDayKey: String
        if let dayKey {
            resolvedDayKey = dayKey
        } else {
            let c = cal.dateComponents([.year, .month, .day], from: date)
            resolvedDayKey = String(format: "%04d-%02d-%02d", c.year ?? 1970, c.month ?? 1, c.day ?? 1)
        }
        let resolvedTzOffset = captureTzOffset ?? cal.timeZone.secondsFromGMT(for: date)
        self.localId = localId
        self.filename = filename
        self.creationTs = creationTs
        self.dayKey = resolvedDayKey
        self.captureTzOffset = resolvedTzOffset
        self.pixelWidth = pixelWidth
        self.pixelHeight = pixelHeight
        self.isFavorite = isFavorite
        self.isScreenshot = isScreenshot
        self.isLivePhoto = isLivePhoto
        self.isUserAdjusted = isUserAdjusted
        self.canDelete = canDelete
        self.lat = lat
        self.lng = lng
        self.burstId = burstId
    }
}

public struct RenderedMedia: Sendable {
    public let data: Data
    public let contentType: String

    public init(data: Data, contentType: String) {
        self.data = data
        self.contentType = contentType
    }
}

public struct DeleteExecutionResult: Sendable, Equatable {
    public let deletedIds: [String]
    public let skippedIds: [String]

    public init(deletedIds: [String], skippedIds: [String]) {
        self.deletedIds = deletedIds
        self.skippedIds = skippedIds
    }
}

public enum BridgeMediaError: Error, Sendable {
    case notFound
    case inCloudRequiresNetwork
    case transcodeFailed
    case permissionDenied
}

public enum BridgeFeedError: Error, Sendable, Equatable {
    case snapshotExpired
}

public struct AssetFeedPage: Sendable, Equatable {
    public let totalCount: Int
    public let snapshotId: String
    public let items: [PhotoAssetRecord]

    public init(totalCount: Int, snapshotId: String, items: [PhotoAssetRecord]) {
        self.totalCount = totalCount
        self.snapshotId = snapshotId
        self.items = items
    }
}

public struct DayCalendarSummary: Codable, Sendable, Equatable {
    public let dayKey: String
    public let photoCount: Int
    public let coverLocalId: String
    public let previewLocalIds: [String]
    public let latestTs: Double

    public init(
        dayKey: String,
        photoCount: Int,
        coverLocalId: String,
        previewLocalIds: [String]? = nil,
        latestTs: Double
    ) {
        self.dayKey = dayKey
        self.photoCount = photoCount
        self.coverLocalId = coverLocalId
        let raw = previewLocalIds?.filter { !$0.isEmpty } ?? []
        self.previewLocalIds = raw.isEmpty ? [coverLocalId] : Array(raw.prefix(4))
        self.latestTs = latestTs
    }
}

public struct DayCalendarPage: Sendable, Equatable {
    public let totalDays: Int
    public let items: [DayCalendarSummary]
    public let aroundIndex: Int?
    public let newerDayKey: String?
    public let olderDayKey: String?
    public let availableYears: [Int]

    public init(
        totalDays: Int,
        items: [DayCalendarSummary],
        aroundIndex: Int? = nil,
        newerDayKey: String? = nil,
        olderDayKey: String? = nil,
        availableYears: [Int] = []
    ) {
        self.totalDays = totalDays
        self.items = items
        self.aroundIndex = aroundIndex
        self.newerDayKey = newerDayKey
        self.olderDayKey = olderDayKey
        self.availableYears = availableYears
    }
}

public protocol PhotoLibraryPort: Sendable {
    func authorizationStatus() -> PhotoAuthStatus
    func libraryIdentifier() -> String?
    func totalAssetCount() -> Int
    func fetchAssets(byLocalIds ids: [String]) -> [PhotoAssetRecord]
    func fetchRecentAssets(days: Int) -> [PhotoAssetRecord]
    func fetchAssetFeed(offset: Int, limit: Int, snapshotId: String?, untilDay: String?) throws -> AssetFeedPage
    func fetchAssets(forDay dayKey: String) -> [PhotoAssetRecord]
    func fetchDayCalendar(offset: Int, limit: Int, around: String?, year: Int?, month: String?) -> DayCalendarPage
    func renderImage(localId: String, size: BridgeImageSize, allowNetwork: Bool) async throws -> RenderedMedia
    func deleteAssets(localIds: [String], protectedIds: Set<String>) async throws -> DeleteExecutionResult
}

public struct DeleteGuardResult: Sendable, Equatable {
    public let deletableIds: [String]
    public let skippedIds: [String]
}

public enum DeleteSafetyGuard {
    public static func filterDeletable(
        requestedIds: [String],
        fetchedAssets: [PhotoAssetRecord],
        protectedIds: Set<String>
    ) -> DeleteGuardResult {
        var byId: [String: PhotoAssetRecord] = [:]
        var conflictedIds: Set<String> = []
        for asset in fetchedAssets {
            if let existing = byId[asset.localId], existing != asset {
                conflictedIds.insert(asset.localId)
            } else {
                byId[asset.localId] = asset
            }
        }

        var seenRequested: Set<String> = []
        var deletable: [String] = []
        var skipped: [String] = []

        for id in requestedIds {
            guard seenRequested.insert(id).inserted else { continue }
            if protectedIds.contains(id) || conflictedIds.contains(id) {
                skipped.append(id)
                continue
            }
            guard let asset = byId[id] else {
                skipped.append(id)
                continue
            }
            if !asset.canDelete || asset.isFavorite || asset.isUserAdjusted {
                skipped.append(id)
                continue
            }
            deletable.append(id)
        }
        return DeleteGuardResult(deletableIds: deletable, skippedIds: skipped)
    }
}

public enum ImageTranscoder {
    /// Decodes HEIC/RAW/JPEG/PNG data with EXIF orientation transforms applied into upright sRGB JPEG bytes.
    public static func transcodeToUprightJPEG(
        rawData: Data,
        maxEdgePixels: Int? = nil,
        quality: CGFloat = 0.88
    ) -> Data? {
        guard let source = CGImageSourceCreateWithData(rawData as CFData, nil) else {
            return nil
        }
        let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        let rawW = (props?[kCGImagePropertyPixelWidth] as? Int) ?? 0
        let rawH = (props?[kCGImagePropertyPixelHeight] as? Int) ?? 0
        let naturalMax = max(rawW, rawH)
        let targetMax = maxEdgePixels ?? (naturalMax > 0 ? naturalMax : 4096)

        let thumbOpts: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: targetMax,
            kCGImageSourceShouldCacheImmediately: true,
        ]
        guard let orientedCG = CGImageSourceCreateThumbnailAtIndex(source, 0, thumbOpts as CFDictionary) else {
            return nil
        }
        return encodeJPEG(cgImage: orientedCG, quality: quality)
    }

    public static func encodeJPEG(cgImage: CGImage, quality: CGFloat) -> Data? {
        if let direct = encodeCGImageToJPEG(cgImage: cgImage, quality: quality) {
            return direct
        }
        // Fallback for non-standard pixel formats (e.g. 16-bit / indexed / alpha PNG screenshots):
        // flatten onto an opaque 8-bit sRGB bitmap context before JPEG encoding.
        let width = cgImage.width
        let height = cgImage.height
        guard width > 0, height > 0, let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) else {
            return nil
        }
        let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.noneSkipLast.rawValue
        guard let ctx = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            return nil
        }
        ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))
        guard let flattened = ctx.makeImage() else { return nil }
        return encodeCGImageToJPEG(cgImage: flattened, quality: quality)
    }

    private static func encodeCGImageToJPEG(cgImage: CGImage, quality: CGFloat) -> Data? {
        let out = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else {
            return nil
        }
        let props: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: quality,
            kCGImagePropertyOrientation: 1,
        ]
        CGImageDestinationAddImage(dest, cgImage, props as CFDictionary)
        guard CGImageDestinationFinalize(dest) else { return nil }
        return out as Data
    }
}
