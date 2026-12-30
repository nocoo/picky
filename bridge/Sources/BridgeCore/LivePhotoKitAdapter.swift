import AppKit
import Foundation
import ImageIO
import Photos
import UniformTypeIdentifiers

private actor TranscodeConcurrencyGate {
    private let limit: Int
    private var active = 0
    private var waiters: [CheckedContinuation<Void, Never>] = []

    init(limit: Int) {
        self.limit = max(1, limit)
    }

    func acquire() async {
        if active < limit {
            active += 1
            return
        }
        await withCheckedContinuation { cont in
            waiters.append(cont)
        }
    }

    func release() {
        if !waiters.isEmpty {
            let next = waiters.removeFirst()
            next.resume()
        } else {
            active = max(0, active - 1)
        }
    }
}

private final class FeedSnapshotCache: @unchecked Sendable {
    private struct Entry {
        let id: String
        let scope: String
        let result: PHFetchResult<PHAsset>
        var lastAccessedAt: Date
    }

    private let lock = NSLock()
    private var entries: [String: Entry] = [:]
    private let ttl: TimeInterval = 900
    private let maxEntries = 4

    func resolve(
        offset: Int,
        snapshotId: String?,
        scope: String,
        makeFetchResult: () -> PHFetchResult<PHAsset>
    ) throws -> (id: String, result: PHFetchResult<PHAsset>) {
        let now = Date()
        return try lock.withLock {
            entries = entries.filter { now.timeIntervalSince($0.value.lastAccessedAt) < ttl }
            if offset > 0, let snapshotId {
                guard var existing = entries[snapshotId], existing.scope == scope else {
                    throw BridgeFeedError.snapshotExpired
                }
                existing.lastAccessedAt = now
                entries[snapshotId] = existing
                return (existing.id, existing.result)
            }
            let fresh = makeFetchResult()
            let id = UUID().uuidString.lowercased()
            if entries.count >= maxEntries,
               let oldestKey = entries.min(by: { $0.value.lastAccessedAt < $1.value.lastAccessedAt })?.key
            {
                entries.removeValue(forKey: oldestKey)
            }
            entries[id] = Entry(id: id, scope: scope, result: fresh, lastAccessedAt: now)
            return (id, fresh)
        }
    }
}

private final class DayCalendarCache: @unchecked Sendable {
    private let lock = NSLock()
    private var cachedDays: [DayCalendarSummary] = []
    private var builtAt: Date?
    private let ttl: TimeInterval = 60

    func resolve(build: () -> [DayCalendarSummary]) -> [DayCalendarSummary] {
        let now = Date()
        return lock.withLock {
            if let builtAt, now.timeIntervalSince(builtAt) < ttl, !cachedDays.isEmpty {
                return cachedDays
            }
            let fresh = build()
            cachedDays = fresh
            builtAt = now
            return fresh
        }
    }
}

public final class LivePhotoKitAdapter: PhotoLibraryPort, @unchecked Sendable {
    private let thumbTranscodeGate = TranscodeConcurrencyGate(limit: 4)
    private let originalTranscodeGate = TranscodeConcurrencyGate(limit: 2)
    private let feedSnapshotCache = FeedSnapshotCache()
    private let dayCalendarCache = DayCalendarCache()

    public init() {}

    public func authorizationStatus() -> PhotoAuthStatus {
        switch PHPhotoLibrary.authorizationStatus(for: .readWrite) {
        case .authorized: return .authorized
        case .limited: return .limited
        case .denied, .restricted: return .denied
        case .notDetermined: return .notDetermined
        @unknown default: return .denied
        }
    }

    public func requestAccessIfNeeded() async -> PhotoAuthStatus {
        let current = authorizationStatus()
        if current == .authorized || current == .limited {
            return current
        }
        let status = await PHPhotoLibrary.requestAuthorization(for: .readWrite)
        switch status {
        case .authorized: return .authorized
        case .limited: return .limited
        default: return .denied
        }
    }

    public func totalAssetCount() -> Int {
        guard authorizationStatus() == .authorized || authorizationStatus() == .limited else {
            return 0
        }
        let opts = PHFetchOptions()
        opts.includeAllBurstAssets = true
        opts.predicate = NSPredicate(format: "mediaType == %d", PHAssetMediaType.image.rawValue)
        return PHAsset.fetchAssets(with: opts).count
    }

    /// Persistent Apple Photos library identity derived from the system User Library Smart Album
    /// collection UUID — unique per `.photoslibrary` even when the library has zero photos.
    public func libraryIdentifier() -> String? {
        guard authorizationStatus() == .authorized || authorizationStatus() == .limited else {
            return nil
        }
        return PHAssetCollection.fetchAssetCollections(
            with: .smartAlbum,
            subtype: .smartAlbumUserLibrary,
            options: nil
        ).firstObject?.localIdentifier
    }

    public func fetchAssets(byLocalIds ids: [String]) -> [PhotoAssetRecord] {
        guard !ids.isEmpty else { return [] }
        let opts = PHFetchOptions()
        opts.includeAllBurstAssets = true
        let result = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: opts)
        var records: [PhotoAssetRecord] = []
        result.enumerateObjects { asset, _, _ in
            records.append(Self.toRecord(asset))
        }
        return records
    }

    public func fetchRecentAssets(days: Int) -> [PhotoAssetRecord] {
        let cutoff = Date().addingTimeInterval(-Double(days) * 86_400)
        let opts = PHFetchOptions()
        opts.includeAllBurstAssets = true
        opts.predicate = NSPredicate(
            format: "mediaType == %d AND creationDate >= %@",
            PHAssetMediaType.image.rawValue,
            cutoff as NSDate
        )
        opts.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
        let result = PHAsset.fetchAssets(with: opts)
        var records: [PhotoAssetRecord] = []
        result.enumerateObjects { asset, _, _ in
            records.append(Self.toRecord(asset))
        }
        return records
    }

    public func fetchAssetFeed(
        offset: Int,
        limit: Int,
        snapshotId: String?,
        untilDay: String? = nil
    ) throws -> AssetFeedPage {
        guard authorizationStatus() == .authorized || authorizationStatus() == .limited else {
            return AssetFeedPage(totalCount: 0, snapshotId: "", items: [])
        }
        let scope = untilDay ?? ""
        let resolved = try feedSnapshotCache.resolve(offset: offset, snapshotId: snapshotId, scope: scope) {
            let opts = PHFetchOptions()
            opts.includeAllBurstAssets = true
            if let untilDay, LiveDayOrganizer.isValidDayKey(untilDay),
               let nextDayStart = Self.localDayInterval(for: untilDay)?.end
            {
                opts.predicate = NSPredicate(
                    format: "mediaType == %d AND creationDate < %@",
                    PHAssetMediaType.image.rawValue,
                    nextDayStart as NSDate
                )
            } else {
                opts.predicate = NSPredicate(format: "mediaType == %d", PHAssetMediaType.image.rawValue)
            }
            opts.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
            return PHAsset.fetchAssets(with: opts)
        }
        let result = resolved.result
        let total = result.count
        let clampedOffset = min(max(0, offset), total)
        let clampedLimit = max(0, limit)
        let end = min(clampedOffset + clampedLimit, total)
        guard clampedOffset < end else {
            return AssetFeedPage(totalCount: total, snapshotId: resolved.id, items: [])
        }
        var records: [PhotoAssetRecord] = []
        records.reserveCapacity(end - clampedOffset)
        for idx in clampedOffset..<end {
            records.append(Self.toRecord(result.object(at: idx)))
        }
        return AssetFeedPage(totalCount: total, snapshotId: resolved.id, items: records)
    }

    /// Returns the exact `[start, end)` interval for a local `YYYY-MM-DD` calendar day,
    /// anchoring at local noon so DST spring-forward midnights (e.g. America/Sao_Paulo 2018-11-04)
    /// resolve to the exact midnight start of the following day instead of drifting to 01:00.
    public static func localDayInterval(
        for dayKey: String,
        calendar: Calendar = .autoupdatingCurrent
    ) -> DateInterval? {
        guard LiveDayOrganizer.isValidDayKey(dayKey) else { return nil }
        let parts = dayKey.split(separator: "-", omittingEmptySubsequences: false).compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        var comps = DateComponents()
        comps.calendar = calendar
        comps.timeZone = calendar.timeZone
        comps.year = parts[0]
        comps.month = parts[1]
        comps.day = parts[2]
        comps.hour = 12
        guard let noon = calendar.date(from: comps) else { return nil }
        return calendar.dateInterval(of: .day, for: noon)
    }

    public func fetchAssets(forDay dayKey: String) -> [PhotoAssetRecord] {
        guard authorizationStatus() == .authorized || authorizationStatus() == .limited,
              let interval = Self.localDayInterval(for: dayKey)
        else {
            return []
        }

        let opts = PHFetchOptions()
        opts.includeAllBurstAssets = true
        opts.predicate = NSPredicate(
            format: "mediaType == %d AND creationDate >= %@ AND creationDate < %@",
            PHAssetMediaType.image.rawValue,
            interval.start as NSDate,
            interval.end as NSDate
        )
        opts.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: true)]
        let result = PHAsset.fetchAssets(with: opts)
        var records: [PhotoAssetRecord] = []
        records.reserveCapacity(result.count)
        result.enumerateObjects { asset, _, _ in
            records.append(Self.toRecord(asset))
        }
        return records
    }

    public struct CalendarPreviewCandidate: Sendable, Equatable {
        public let localId: String
        public let burstId: String?
        public let isFavorite: Bool

        public init(localId: String, burstId: String?, isFavorite: Bool) {
            self.localId = localId
            self.burstId = burstId
            self.isFavorite = isFavorite
        }
    }

    /// Selects up to `maxCount` (default 4) diverse representative photos for a single calendar day.
    /// Spreads picks across the day's timeline, collapses duplicate bursts, and promotes the first
    /// favorite to index 0 so single-photo views (mobile, year cover) always highlight favorites.
    public static func selectCalendarPreviewIds(
        from chronological: [CalendarPreviewCandidate],
        maxCount: Int = 4
    ) -> [String] {
        guard maxCount > 0, !chronological.isEmpty else { return [] }
        var seen = Set<String>()
        var unique: [CalendarPreviewCandidate] = []
        unique.reserveCapacity(chronological.count)
        for item in chronological where !item.localId.isEmpty {
            if seen.insert(item.localId).inserted {
                unique.append(item)
            }
        }
        guard !unique.isEmpty else { return [] }

        func promoteFirstFavorite(_ list: [CalendarPreviewCandidate]) -> [String] {
            var ordered = list
            if let favIdx = ordered.firstIndex(where: \.isFavorite), favIdx > 0 {
                let fav = ordered.remove(at: favIdx)
                ordered.insert(fav, at: 0)
            }
            return ordered.map(\.localId)
        }

        let targetCount = min(maxCount, unique.count)

        // Collapse photos sharing the same burstIdentifier into one representative (favorite preferred)
        // for all input sizes (including <= maxCount) so distinct moments precede burst backfill.
        var distinct: [CalendarPreviewCandidate] = []
        var burstIndexById: [String: Int] = [:]
        for item in unique {
            if let bid = item.burstId, !bid.isEmpty {
                if let existingIdx = burstIndexById[bid] {
                    if !distinct[existingIdx].isFavorite && item.isFavorite {
                        distinct[existingIdx] = item
                    }
                } else {
                    burstIndexById[bid] = distinct.count
                    distinct.append(item)
                }
            } else {
                distinct.append(item)
            }
        }

        if distinct.count >= targetCount {
            var chosen: [CalendarPreviewCandidate] = []
            chosen.reserveCapacity(targetCount)
            let total = distinct.count
            for slot in 0..<targetCount {
                let start = (slot * total) / targetCount
                let end = max(start + 1, ((slot + 1) * total) / targetCount)
                let slice = distinct[start..<end]
                if let fav = slice.first(where: \.isFavorite) {
                    chosen.append(fav)
                } else if slot == 0 {
                    chosen.append(distinct[start])
                } else if slot == targetCount - 1 {
                    chosen.append(distinct[end - 1])
                } else {
                    chosen.append(distinct[(start + end - 1) / 2])
                }
            }
            return promoteFirstFavorite(chosen)
        }

        // Fewer distinct bursts than targetCount (e.g. a single large burst or mixed <=4 burst+solo):
        // keep distinct representatives first (favorite promoted to index 0), then append evenly-spaced backfill.
        let primary = promoteFirstFavorite(distinct)
        let primarySet = Set(primary)
        let remaining = unique.filter { !primarySet.contains($0.localId) }
        let needed = targetCount - primary.count
        let countToPick = min(needed, remaining.count)
        var backfill: [String] = []
        if countToPick > 0 {
            backfill.reserveCapacity(countToPick)
            for slot in 0..<countToPick {
                let idx = (slot * remaining.count) / countToPick
                backfill.append(remaining[idx].localId)
            }
        }
        return Array((primary + backfill).prefix(targetCount))
    }

    public func fetchDayCalendar(
        offset: Int,
        limit: Int,
        around: String? = nil,
        year: Int? = nil,
        month: String? = nil
    ) -> DayCalendarPage {
        guard authorizationStatus() == .authorized || authorizationStatus() == .limited else {
            return DayCalendarPage(totalDays: 0, items: [])
        }
        let allDays = dayCalendarCache.resolve {
            let opts = PHFetchOptions()
            opts.includeAllBurstAssets = true
            opts.predicate = NSPredicate(format: "mediaType == %d", PHAssetMediaType.image.rawValue)
            opts.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: false)]
            let result = PHAsset.fetchAssets(with: opts)
            let cal = Calendar.autoupdatingCurrent
            var orderedKeys: [String] = []
            var bucketsDesc: [String: [CalendarPreviewCandidate]] = [:]
            var latestTsByDay: [String: Double] = [:]

            result.enumerateObjects { asset, _, _ in
                guard let dt = asset.creationDate else { return }
                let c = cal.dateComponents([.year, .month, .day], from: dt)
                guard let y = c.year, let m = c.month, let d = c.day else { return }
                let key = String(format: "%04d-%02d-%02d", y, m, d)
                let candidate = CalendarPreviewCandidate(
                    localId: asset.localIdentifier,
                    burstId: asset.burstIdentifier,
                    isFavorite: asset.isFavorite
                )
                if bucketsDesc[key] == nil {
                    orderedKeys.append(key)
                    latestTsByDay[key] = dt.timeIntervalSince1970
                    bucketsDesc[key] = [candidate]
                } else {
                    bucketsDesc[key]!.append(candidate)
                }
            }
            return orderedKeys.compactMap { key in
                guard let desc = bucketsDesc[key], !desc.isEmpty, let ts = latestTsByDay[key] else {
                    return nil
                }
                let previews = Self.selectCalendarPreviewIds(from: Array(desc.reversed()), maxCount: 4)
                let cover = previews.first ?? desc[0].localId
                return DayCalendarSummary(
                    dayKey: key,
                    photoCount: desc.count,
                    coverLocalId: cover,
                    previewLocalIds: previews,
                    latestTs: ts
                )
            }
        }
        let availableYears = Array(
            Set(allDays.compactMap { Int($0.dayKey.prefix(4)) }.filter { (1900...2200).contains($0) })
        ).sorted(by: >)

        if let month {
            let prefix = "\(month)-"
            let filtered = allDays.filter { $0.dayKey.hasPrefix(prefix) }
            return DayCalendarPage(
                totalDays: filtered.count,
                items: filtered,
                availableYears: availableYears
            )
        }
        if let year {
            let prefix = String(format: "%04d-", year)
            let filtered = allDays.filter { $0.dayKey.hasPrefix(prefix) }
            return DayCalendarPage(
                totalDays: filtered.count,
                items: filtered,
                availableYears: availableYears
            )
        }

        let total = allDays.count
        let clampedOffset = min(max(0, offset), total)
        let end = min(clampedOffset + max(0, limit), total)
        let slice = clampedOffset < end ? Array(allDays[clampedOffset..<end]) : []

        var aroundIndex: Int? = nil
        var newerDayKey: String? = nil
        var olderDayKey: String? = nil
        if let around, LiveDayOrganizer.isValidDayKey(around) {
            if let idx = allDays.firstIndex(where: { $0.dayKey == around }) {
                aroundIndex = idx
                newerDayKey = idx > 0 ? allDays[idx - 1].dayKey : nil
                olderDayKey = idx + 1 < total ? allDays[idx + 1].dayKey : nil
            } else {
                // Day has no local photos; find nearest newer & older days relative to `around`.
                newerDayKey = allDays.last(where: { $0.dayKey > around })?.dayKey
                olderDayKey = allDays.first(where: { $0.dayKey < around })?.dayKey
            }
        }

        return DayCalendarPage(
            totalDays: total,
            items: slice,
            aroundIndex: aroundIndex,
            newerDayKey: newerDayKey,
            olderDayKey: olderDayKey,
            availableYears: availableYears
        )
    }

    public func renderImage(
        localId: String,
        size: BridgeImageSize,
        allowNetwork: Bool
    ) async throws -> RenderedMedia {
        guard authorizationStatus() == .authorized || authorizationStatus() == .limited else {
            throw BridgeMediaError.permissionDenied
        }
        let opts = PHFetchOptions()
        opts.includeAllBurstAssets = true
        guard let asset = PHAsset.fetchAssets(withLocalIdentifiers: [localId], options: opts).firstObject else {
            throw BridgeMediaError.notFound
        }

        if size == .original {
            return try await fetchOriginalResource(asset: asset, allowNetwork: allowNetwork)
        }

        let maxEdge = Int(size.maxEdgePixels ?? 1024)
        let quality: CGFloat = size == .px512 ? 0.78 : 0.86

        // Bound raw image Data reads, ImageIO downsampling, AND PhotoKit fallback JPEG encoding
        // under the same concurrency gate so burst scrolling never spikes resident memory.
        let gate = (size == .px512 || size == .px1024) ? thumbTranscodeGate : originalTranscodeGate
        await gate.acquire()
        defer {
            Task { await gate.release() }
        }

        // Primary path: request raw image data directly (zero AppKit NSImage/NSApp dependency)
        // and downsample with EXIF orientation applied via ImageIO inside bounded concurrency.
        // Any non-permission error falls through to PhotoKit's local cached preview fallback.
        var sawInCloudError = false
        let rawData: Data?
        do {
            rawData = try await requestLocalImageData(asset: asset, allowNetwork: allowNetwork)
        } catch BridgeMediaError.permissionDenied {
            throw BridgeMediaError.permissionDenied
        } catch BridgeMediaError.inCloudRequiresNetwork {
            sawInCloudError = true
            rawData = nil
        } catch {
            rawData = nil
        }

        if let rawData {
            let jpegData: Data? = autoreleasepool {
                ImageTranscoder.transcodeToUprightJPEG(
                    rawData: rawData,
                    maxEdgePixels: maxEdge,
                    quality: quality
                )
            }
            if let jpegData {
                return RenderedMedia(data: jpegData, contentType: "image/jpeg")
            }
        }

        // Fallback for iCloud-offloaded or un-transcodable raw assets: read local cached preview.
        let targetSize = CGSize(width: maxEdge, height: maxEdge)
        let reqOpts = PHImageRequestOptions()
        reqOpts.isNetworkAccessAllowed = allowNetwork
        reqOpts.deliveryMode = .fastFormat
        reqOpts.resizeMode = .fast
        reqOpts.version = .current
        reqOpts.isSynchronous = false

        let fallbackData: Data? = try await withCheckedThrowingContinuation { cont in
            final class ResumeOnce: @unchecked Sendable {
                private let lock = NSLock()
                private var done = false
                func claim() -> Bool {
                    lock.withLock {
                        if done { return false }
                        done = true
                        return true
                    }
                }
            }
            let once = ResumeOnce()
            PHImageManager.default().requestImage(
                for: asset,
                targetSize: targetSize,
                contentMode: .aspectFit,
                options: reqOpts
            ) { image, info in
                guard once.claim() else { return }
                if let image, let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil),
                   let jpg = ImageTranscoder.encodeJPEG(cgImage: cg, quality: quality)
                {
                    cont.resume(returning: jpg)
                } else if let image, let tiff = image.tiffRepresentation,
                          let jpg = ImageTranscoder.transcodeToUprightJPEG(
                              rawData: tiff,
                              maxEdgePixels: maxEdge,
                              quality: quality
                          )
                {
                    cont.resume(returning: jpg)
                } else if let error = info?[PHImageErrorKey] as? NSError {
                    let classified = Self.classifyResourceError(error, allowNetwork: allowNetwork)
                    if classified == .permissionDenied || classified == .inCloudRequiresNetwork {
                        cont.resume(throwing: classified)
                    } else if (info?[PHImageResultIsInCloudKey] as? Bool) == true && !allowNetwork {
                        cont.resume(throwing: BridgeMediaError.inCloudRequiresNetwork)
                    } else {
                        cont.resume(returning: nil)
                    }
                } else if (info?[PHImageResultIsInCloudKey] as? Bool) == true && !allowNetwork {
                    cont.resume(throwing: BridgeMediaError.inCloudRequiresNetwork)
                } else {
                    cont.resume(returning: nil)
                }
            }
        }

        guard let jpegData = fallbackData else {
            throw sawInCloudError ? BridgeMediaError.inCloudRequiresNetwork : BridgeMediaError.transcodeFailed
        }
        return RenderedMedia(data: jpegData, contentType: "image/jpeg")
    }

    private func requestLocalImageData(asset: PHAsset, allowNetwork: Bool) async throws -> Data? {
        let reqOpts = PHImageRequestOptions()
        reqOpts.isNetworkAccessAllowed = allowNetwork
        reqOpts.deliveryMode = .highQualityFormat
        reqOpts.version = .current
        reqOpts.isSynchronous = false

        return try await withCheckedThrowingContinuation { cont in
            PHImageManager.default().requestImageDataAndOrientation(
                for: asset,
                options: reqOpts
            ) { data, _, _, info in
                if let data, !data.isEmpty {
                    cont.resume(returning: data)
                    return
                }
                if (info?[PHImageResultIsInCloudKey] as? Bool) == true && !allowNetwork {
                    cont.resume(throwing: BridgeMediaError.inCloudRequiresNetwork)
                    return
                }
                if let error = info?[PHImageErrorKey] as? NSError {
                    let classified = Self.classifyResourceError(error, allowNetwork: allowNetwork)
                    cont.resume(throwing: classified)
                    return
                }
                cont.resume(returning: nil)
            }
        }
    }

    public func deleteAssets(localIds: [String], protectedIds: Set<String>) async throws -> DeleteExecutionResult {
        var uniqueRequested: [String] = []
        var seen: Set<String> = []
        for id in localIds where seen.insert(id).inserted {
            uniqueRequested.append(id)
        }
        guard !uniqueRequested.isEmpty else {
            return DeleteExecutionResult(deletedIds: [], skippedIds: [])
        }
        let opts = PHFetchOptions()
        opts.includeAllBurstAssets = true
        let fetched = PHAsset.fetchAssets(withLocalIdentifiers: uniqueRequested, options: opts)

        var records: [PhotoAssetRecord] = []
        var assetsById: [String: PHAsset] = [:]
        fetched.enumerateObjects { asset, _, _ in
            records.append(Self.toRecord(asset))
            if assetsById[asset.localIdentifier] == nil {
                assetsById[asset.localIdentifier] = asset
            }
        }

        let guarded = DeleteSafetyGuard.filterDeletable(
            requestedIds: uniqueRequested,
            fetchedAssets: records,
            protectedIds: protectedIds
        )
        let safeAssets = guarded.deletableIds.compactMap { assetsById[$0] }
        guard !safeAssets.isEmpty else {
            return DeleteExecutionResult(deletedIds: [], skippedIds: guarded.skippedIds)
        }

        try await PHPhotoLibrary.shared().performChanges {
            PHAssetChangeRequest.deleteAssets(safeAssets as NSArray)
        }
        return DeleteExecutionResult(
            deletedIds: safeAssets.map(\.localIdentifier),
            skippedIds: guarded.skippedIds
        )
    }

    public static func classifyResourceError(_ error: NSError, allowNetwork: Bool) -> BridgeMediaError {
        var current: NSError? = error
        while let err = current {
            if err.domain == PHPhotosErrorDomain {
                if !allowNetwork, err.code == PHPhotosError.networkAccessRequired.rawValue {
                    return .inCloudRequiresNetwork
                }
                if err.code == PHPhotosError.accessUserDenied.rawValue || err.code == PHPhotosError.accessRestricted.rawValue {
                    return .permissionDenied
                }
            }
            current = err.userInfo[NSUnderlyingErrorKey] as? NSError
        }
        return .transcodeFailed
    }

    private func fetchOriginalResource(asset: PHAsset, allowNetwork: Bool) async throws -> RenderedMedia {
        await originalTranscodeGate.acquire()
        defer {
            Task { await originalTranscodeGate.release() }
        }

        let resources = PHAssetResource.assetResources(for: asset)
        let preferred = resources.first(where: { $0.type == .fullSizePhoto })
            ?? resources.first(where: { $0.type == .photo })
        guard let resource = preferred else {
            throw BridgeMediaError.notFound
        }
        let reqOpts = PHAssetResourceRequestOptions()
        reqOpts.isNetworkAccessAllowed = allowNetwork

        let rawData: Data = try await withCheckedThrowingContinuation { cont in
            let buffer = NSMutableData()
            PHAssetResourceManager.default().requestData(for: resource, options: reqOpts) { chunk in
                buffer.append(chunk)
            } completionHandler: { error in
                if let error {
                    cont.resume(throwing: Self.classifyResourceError(error as NSError, allowNetwork: allowNetwork))
                    return
                }
                cont.resume(returning: buffer as Data)
            }
        }

        let uti = resource.uniformTypeIdentifier
        if uti == UTType.png.identifier {
            return RenderedMedia(data: rawData, contentType: "image/png")
        }
        let transcoded: Data? = autoreleasepool {
            ImageTranscoder.transcodeToUprightJPEG(rawData: rawData, maxEdgePixels: nil, quality: 0.92)
        }
        guard let jpeg = transcoded else {
            if uti == UTType.jpeg.identifier {
                return RenderedMedia(data: rawData, contentType: "image/jpeg")
            }
            return RenderedMedia(data: rawData, contentType: "application/octet-stream")
        }
        return RenderedMedia(data: jpeg, contentType: "image/jpeg")
    }

    private static func toRecord(_ asset: PHAsset) -> PhotoAssetRecord {
        let resources = PHAssetResource.assetResources(for: asset)
        let filename: String
        if let first = resources.first {
            if #available(macOS 27.0, *) {
                filename = first.filename ?? asset.localIdentifier
            } else {
                filename = first.originalFilename
            }
        } else {
            filename = asset.localIdentifier
        }
        let isUserAdjusted = asset.adjustmentsState == .userAdjusted
        let cal = Calendar.autoupdatingCurrent
        let creationDate = asset.creationDate ?? Date(timeIntervalSince1970: 0)
        let creationTs = creationDate.timeIntervalSince1970
        let c = cal.dateComponents([.year, .month, .day], from: creationDate)
        let dayKey = String(format: "%04d-%02d-%02d", c.year ?? 1970, c.month ?? 1, c.day ?? 1)
        let captureTzOffset = cal.timeZone.secondsFromGMT(for: creationDate)
        return PhotoAssetRecord(
            localId: asset.localIdentifier,
            filename: filename,
            creationTs: creationTs,
            dayKey: dayKey,
            captureTzOffset: captureTzOffset,
            pixelWidth: asset.pixelWidth,
            pixelHeight: asset.pixelHeight,
            isFavorite: asset.isFavorite,
            isScreenshot: asset.mediaSubtypes.contains(.photoScreenshot),
            isLivePhoto: asset.mediaSubtypes.contains(.photoLive),
            isUserAdjusted: isUserAdjusted,
            canDelete: asset.canPerform(.delete),
            lat: asset.location?.coordinate.latitude,
            lng: asset.location?.coordinate.longitude,
            burstId: asset.burstIdentifier
        )
    }
}
