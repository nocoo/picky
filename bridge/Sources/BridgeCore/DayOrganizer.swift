import CryptoKit
import Darwin
import Foundation
import Vision

public enum DayOrganizeError: Error, Sendable, Equatable {
    case invalidDayKey
    case badRequest(String)
    case noPhotosForDay
    case missingCredentials(String)
    case aiServiceFailed(String)
    case cloudSyncFailed(String)
    case libraryUnavailable
    case libraryMismatch(String)
    case snapshotDrift(String)
}

private actor AnalyzeConcurrencyGate {
    private let limit: Int
    private var active = 0
    private var waiters: [CheckedContinuation<Void, Error>] = []

    init(limit: Int = 1) {
        self.limit = max(1, limit)
    }

    func acquire() async throws {
        try Task.checkCancellation()
        if active < limit {
            active += 1
            return
        }
        try await withCheckedThrowingContinuation { cont in
            waiters.append(cont)
        }
    }

    func release() {
        while !waiters.isEmpty {
            let next = waiters.removeFirst()
            next.resume(returning: ())
            return
        }
        active = max(0, active - 1)
    }
}

public struct DayOrganizePhotoVerdict: Codable, Sendable, Equatable {
    public let localId: String
    public let analyzed: Bool
    public let recommendedAction: String // "keep" | "delete" | "protected"
    public let bucket: String // "keep" | "burst" | "flawed" | "food" | "document" | "screenshot"
    public let effectiveCategory: String
    public let reason: String
    public let clusterId: String?
    public let clusterRole: String?
    public let blurProb: Double
    public let pflawProb: Double?
    public let qualScore: Double
    public let categoryProbs: [String: Double]
    public let stage2Rank: Double?
    public let stage2ChoiceProb: Double?
    public let stage2Sharp: Double?
    public let stage2Expr: Double?
    public let stage2RedundantProb: Double?

    public init(
        localId: String,
        analyzed: Bool = true,
        recommendedAction: String,
        bucket: String,
        effectiveCategory: String,
        reason: String,
        clusterId: String?,
        clusterRole: String?,
        blurProb: Double,
        pflawProb: Double?,
        qualScore: Double,
        categoryProbs: [String: Double],
        stage2Rank: Double? = nil,
        stage2ChoiceProb: Double? = nil,
        stage2Sharp: Double? = nil,
        stage2Expr: Double? = nil,
        stage2RedundantProb: Double? = nil
    ) {
        self.localId = localId
        self.analyzed = analyzed
        self.recommendedAction = recommendedAction
        self.bucket = bucket
        self.effectiveCategory = effectiveCategory
        self.reason = reason
        self.clusterId = clusterId
        self.clusterRole = clusterRole
        self.blurProb = blurProb
        self.pflawProb = pflawProb
        self.qualScore = qualScore
        self.categoryProbs = categoryProbs
        self.stage2Rank = stage2Rank
        self.stage2ChoiceProb = stage2ChoiceProb
        self.stage2Sharp = stage2Sharp
        self.stage2Expr = stage2Expr
        self.stage2RedundantProb = stage2RedundantProb
    }

    private enum CodingKeys: String, CodingKey {
        case localId, analyzed, recommendedAction, bucket, effectiveCategory, reason
        case clusterId, clusterRole, blurProb, pflawProb, qualScore, categoryProbs
        case stage2Rank, stage2ChoiceProb, stage2Sharp, stage2Expr, stage2RedundantProb
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.localId = try c.decode(String.self, forKey: .localId)
        self.analyzed = try c.decodeIfPresent(Bool.self, forKey: .analyzed) ?? false
        self.recommendedAction = try c.decode(String.self, forKey: .recommendedAction)
        self.bucket = try c.decode(String.self, forKey: .bucket)
        self.effectiveCategory = try c.decode(String.self, forKey: .effectiveCategory)
        self.reason = try c.decode(String.self, forKey: .reason)
        self.clusterId = try c.decodeIfPresent(String.self, forKey: .clusterId)
        self.clusterRole = try c.decodeIfPresent(String.self, forKey: .clusterRole)
        self.blurProb = try c.decode(Double.self, forKey: .blurProb)
        self.pflawProb = try c.decodeIfPresent(Double.self, forKey: .pflawProb)
        self.qualScore = try c.decode(Double.self, forKey: .qualScore)
        self.categoryProbs = try c.decode([String: Double].self, forKey: .categoryProbs)
        self.stage2Rank = try c.decodeIfPresent(Double.self, forKey: .stage2Rank)
        self.stage2ChoiceProb = try c.decodeIfPresent(Double.self, forKey: .stage2ChoiceProb)
        self.stage2Sharp = try c.decodeIfPresent(Double.self, forKey: .stage2Sharp)
        self.stage2Expr = try c.decodeIfPresent(Double.self, forKey: .stage2Expr)
        self.stage2RedundantProb = try c.decodeIfPresent(Double.self, forKey: .stage2RedundantProb)
    }
}

public struct DayOrganizeClusterDraft: Codable, Sendable, Equatable {
    public let id: String
    public let kind: String
    public let startTs: Double
    public let spanSec: Double
    public let photoIds: [String]
    public let winnerPhotoId: String?
    public let winnerConfidence: Double?
    public let distinctMulti: Double?
    public let recommendedKeepCount: Int
    public let stage2Model: String?

    public init(
        id: String,
        kind: String,
        startTs: Double,
        spanSec: Double,
        photoIds: [String],
        winnerPhotoId: String?,
        winnerConfidence: Double?,
        distinctMulti: Double?,
        recommendedKeepCount: Int,
        stage2Model: String?
    ) {
        self.id = id
        self.kind = kind
        self.startTs = startTs
        self.spanSec = spanSec
        self.photoIds = photoIds
        self.winnerPhotoId = winnerPhotoId
        self.winnerConfidence = winnerConfidence
        self.distinctMulti = distinctMulti
        self.recommendedKeepCount = recommendedKeepCount
        self.stage2Model = stage2Model
    }
}

public struct DayOrganizeSceneDraft: Codable, Sendable, Equatable {
    public let id: String
    public let seqIndex: Int
    public let title: String
    public let timeRange: String
    public let placeLabel: String?
    public let photoIds: [String]
    public let summary: String
    public let decisionTip: String?
    public let startTs: Double
    public let endTs: Double
    public let centerLat: Double?
    public let centerLng: Double?
    public let coverPhotoId: String?

    public init(
        id: String,
        seqIndex: Int,
        title: String,
        timeRange: String,
        placeLabel: String?,
        photoIds: [String],
        summary: String,
        decisionTip: String?,
        startTs: Double,
        endTs: Double,
        centerLat: Double?,
        centerLng: Double?,
        coverPhotoId: String?
    ) {
        self.id = id
        self.seqIndex = seqIndex
        self.title = title
        self.timeRange = timeRange
        self.placeLabel = placeLabel
        self.photoIds = photoIds
        self.summary = summary
        self.decisionTip = decisionTip
        self.startTs = startTs
        self.endTs = endTs
        self.centerLat = centerLat
        self.centerLng = centerLng
        self.coverPhotoId = coverPhotoId
    }
}

public struct DayOrganizeStoryDraft: Codable, Sendable, Equatable {
    public let title: String
    public let body: String
    public let placeSummary: String?
    public let keyActivities: [String]
    public let moodTags: [String]
    public let highlightIds: [String]
    public let model: String
    public let tier: String

    public init(
        title: String,
        body: String,
        placeSummary: String?,
        keyActivities: [String],
        moodTags: [String],
        highlightIds: [String],
        model: String,
        tier: String
    ) {
        self.title = title
        self.body = body
        self.placeSummary = placeSummary
        self.keyActivities = keyActivities
        self.moodTags = moodTags
        self.highlightIds = highlightIds
        self.model = model
        self.tier = tier
    }
}

public enum StagedPrepareLedgerError: Error, Sendable, Equatable, LocalizedError {
    case corruptedLedger(String)
    case persistFailed(String)

    public var errorDescription: String? {
        switch self {
        case .corruptedLedger(let msg), .persistFailed(let msg):
            return msg
        }
    }
}

public enum StagedPrepareEntryState: String, Codable, Sendable, Equatable {
    case uploading
    case prepared
    case abandoning
}

public struct StagedPrepareLedgerEntry: Codable, Sendable, Equatable {
    public let prepareId: String
    public var keys: [String]
    public let createdAt: Int64
    public var lastActivityAt: Int64
    public var proofExp: Int64?
    public var state: StagedPrepareEntryState

    public init(
        prepareId: String,
        keys: [String],
        createdAt: Int64,
        lastActivityAt: Int64? = nil,
        proofExp: Int64? = nil,
        state: StagedPrepareEntryState = .uploading
    ) {
        self.prepareId = prepareId
        self.keys = keys
        self.createdAt = createdAt
        self.lastActivityAt = lastActivityAt ?? createdAt
        self.proofExp = proofExp
        self.state = state
    }
}

/// Fail-closed disk-backed prepare orphan ledger (P1-1 + P1-2):
/// - Records each generated R2 key atomically with 0600 permissions BEFORE executing PUT;
///   rolls back in-memory state and throws on disk write/permission error so no untracked PUT runs.
/// - Separates `uploading`, `prepared` (storing real `proofExp`), and `abandoning` states, and
///   excludes active in-process prepares so slow >360s uploads can never be swept mid-flight.
public actor StagedPrepareLedger {
    private struct LegacyV0Entry: Decodable {
        let prepareId: String
        let keys: [String]
        let createdAt: Int64
        let immediateAbandon: Bool
    }

    private let fileURL: URL?
    private var entries: [String: StagedPrepareLedgerEntry] = [:]
    private var activeInProcessPrepareIds: Set<String> = []

    public init(fileURL: URL? = nil, now: Int64 = Int64(Date().timeIntervalSince1970)) throws {
        self.fileURL = fileURL
        if let fileURL, FileManager.default.fileExists(atPath: fileURL.path) {
            let data: Data
            do {
                data = try Data(contentsOf: fileURL)
            } catch {
                throw StagedPrepareLedgerError.corruptedLedger(
                    "Failed to read staged prepare ledger at \(fileURL.path): \(error.localizedDescription)"
                )
            }
            if data.isEmpty {
                throw StagedPrepareLedgerError.corruptedLedger(
                    "Staged prepare ledger at \(fileURL.path) is empty (0 bytes) and was preserved without overwriting"
                )
            }
            let decoder = JSONDecoder()
            if let decoded = try? decoder.decode([StagedPrepareLedgerEntry].self, from: data) {
                for item in decoded where !item.prepareId.isEmpty && !item.keys.isEmpty {
                    entries[item.prepareId] = item
                }
            } else if let legacyEntries = try? decoder.decode([LegacyV0Entry].self, from: data) {
                // One-shot upgrade migration from legacy v0 ledger format to current schema,
                // assigning a conservative post-migration proof window so live prepares are
                // never prematurely purged, then persisting strictly in the current format.
                for item in legacyEntries where !item.prepareId.isEmpty && !item.keys.isEmpty {
                    let migrated = StagedPrepareLedgerEntry(
                        prepareId: item.prepareId,
                        keys: item.keys,
                        createdAt: item.createdAt,
                        lastActivityAt: item.createdAt,
                        proofExp: item.immediateAbandon ? nil : max(item.createdAt + 300, now + 300),
                        state: item.immediateAbandon ? .abandoning : .prepared
                    )
                    entries[migrated.prepareId] = migrated
                }
                let sorted = entries.values.sorted {
                    $0.createdAt < $1.createdAt || ($0.createdAt == $1.createdAt && $0.prepareId < $1.prepareId)
                }
                try Self.writeEntries(sorted, to: fileURL)
            } else {
                throw StagedPrepareLedgerError.corruptedLedger(
                    "Staged prepare ledger at \(fileURL.path) is corrupted and was preserved without overwriting"
                )
            }
        }
    }

    public func beginInProcess(prepareId: String) {
        guard !prepareId.isEmpty else { return }
        activeInProcessPrepareIds.insert(prepareId)
    }

    public func endInProcess(prepareId: String) {
        activeInProcessPrepareIds.remove(prepareId)
    }

    public func recordKey(prepareId: String, key: String, now: Int64) throws {
        guard !prepareId.isEmpty, !key.isEmpty else { return }
        let previous = entries[prepareId]
        if var existing = previous {
            if !existing.keys.contains(key) {
                existing.keys.append(key)
            }
            existing.lastActivityAt = max(existing.lastActivityAt, now)
            entries[prepareId] = existing
        } else {
            entries[prepareId] = StagedPrepareLedgerEntry(
                prepareId: prepareId,
                keys: [key],
                createdAt: now,
                lastActivityAt: now,
                proofExp: nil,
                state: .uploading
            )
        }
        do {
            try persist()
        } catch {
            // Roll back in-memory ledger state on persistence failure (fail-closed!)
            if let previous {
                entries[prepareId] = previous
            } else {
                entries.removeValue(forKey: prepareId)
            }
            throw error
        }
    }

    public func markPrepared(prepareId: String, proofExp: Int64, now: Int64) throws {
        guard var existing = entries[prepareId] else { return }
        let previous = existing
        existing.state = .prepared
        existing.proofExp = proofExp
        existing.lastActivityAt = max(existing.lastActivityAt, now)
        entries[prepareId] = existing
        do {
            try persist()
        } catch {
            entries[prepareId] = previous
            throw error
        }
    }

    public func markImmediateAbandon(prepareId: String, now: Int64) {
        guard var existing = entries[prepareId] else { return }
        existing.state = .abandoning
        existing.lastActivityAt = max(existing.lastActivityAt, now)
        entries[prepareId] = existing
        try? persist()
    }

    public func eligibleForSweep(
        now: Int64,
        graceSec: Int64 = 60,
        includeCrashedUploads: Bool = false,
        staleUploadTTLSec: Int64 = 600
    ) -> [StagedPrepareLedgerEntry] {
        entries.values
            .filter { entry in
                if activeInProcessPrepareIds.contains(entry.prepareId) {
                    return false
                }
                switch entry.state {
                case .abandoning:
                    return true
                case .prepared:
                    let exp = entry.proofExp ?? (entry.createdAt + 300)
                    return now >= exp + graceSec
                case .uploading:
                    return includeCrashedUploads || (now - entry.lastActivityAt >= staleUploadTTLSec)
                }
            }
            .sorted { $0.createdAt < $1.createdAt || ($0.createdAt == $1.createdAt && $0.prepareId < $1.prepareId) }
    }

    public func remove(prepareId: String) {
        let previous = entries.removeValue(forKey: prepareId)
        guard previous != nil else { return }
        do {
            try persist()
        } catch {
            if let previous {
                entries[prepareId] = previous
            }
        }
    }

    public func snapshot() -> [StagedPrepareLedgerEntry] {
        Array(entries.values).sorted { $0.createdAt < $1.createdAt || $0.prepareId < $1.prepareId }
    }

    /// Atomic POSIX temp-file write created strictly with 0600 permissions + fsync + atomic rename.
    private func persist() throws {
        guard let fileURL else { return }
        try Self.writeEntries(snapshot(), to: fileURL)
    }

    private static func writeEntries(_ items: [StagedPrepareLedgerEntry], to fileURL: URL) throws {
        let dir = fileURL.deletingLastPathComponent()
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        } catch {
            throw StagedPrepareLedgerError.persistFailed(
                "Failed to create ledger directory \(dir.path): \(error.localizedDescription)"
            )
        }

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let data: Data
        do {
            data = try encoder.encode(items)
        } catch {
            throw StagedPrepareLedgerError.persistFailed(
                "Failed to encode staged prepare ledger: \(error.localizedDescription)"
            )
        }

        let tmpURL = dir.appendingPathComponent(".\(fileURL.lastPathComponent).tmp.\(UUID().uuidString)")
        let fd = Darwin.open(tmpURL.path, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, mode_t(0o600))
        guard fd >= 0 else {
            throw StagedPrepareLedgerError.persistFailed(
                "Failed to open temp ledger file \(tmpURL.path) (errno=\(errno))"
            )
        }

        var writeFailedErrno: Int32? = nil
        data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return }
            var remaining = rawBuf.count
            var offset = 0
            while remaining > 0 {
                let written = Darwin.write(fd, base.advanced(by: offset), remaining)
                if written < 0 {
                    if errno == EINTR { continue }
                    writeFailedErrno = errno
                    break
                }
                remaining -= written
                offset += written
            }
        }
        if writeFailedErrno == nil && Darwin.fchmod(fd, mode_t(0o600)) != 0 {
            writeFailedErrno = errno
        }
        if writeFailedErrno == nil && Darwin.fsync(fd) != 0 {
            writeFailedErrno = errno
        }
        let closeResult = Darwin.close(fd)
        if writeFailedErrno == nil && closeResult != 0 {
            writeFailedErrno = errno
        }
        if let errCode = writeFailedErrno {
            try? FileManager.default.removeItem(at: tmpURL)
            throw StagedPrepareLedgerError.persistFailed(
                "Failed to write/sync staged prepare ledger (errno=\(errCode))"
            )
        }
        if Darwin.rename(tmpURL.path, fileURL.path) != 0 {
            let errCode = errno
            try? FileManager.default.removeItem(at: tmpURL)
            throw StagedPrepareLedgerError.persistFailed(
                "Failed to atomically replace staged prepare ledger (errno=\(errCode))"
            )
        }
    }
}

public struct DayOrganizeAnalysis: Codable, Sendable, Equatable {
    public let dayKey: String
    public let libraryId: String?
    public let totalPhotos: Int
    public let analyzedAt: Int64
    public let triageModel: String
    public let storyModel: String
    public let durationMs: Int
    public let scenesComplete: Bool
    public let clustersComplete: Bool
    public let warnings: [String]
    public let verdicts: [DayOrganizePhotoVerdict]
    public let clusters: [DayOrganizeClusterDraft]
    public let scenes: [DayOrganizeSceneDraft]
    public let story: DayOrganizeStoryDraft
    public let dayContext: DayContextInfo?

    public init(
        dayKey: String,
        libraryId: String? = nil,
        totalPhotos: Int,
        analyzedAt: Int64,
        triageModel: String,
        storyModel: String,
        durationMs: Int,
        scenesComplete: Bool = true,
        clustersComplete: Bool = true,
        warnings: [String],
        verdicts: [DayOrganizePhotoVerdict],
        clusters: [DayOrganizeClusterDraft],
        scenes: [DayOrganizeSceneDraft],
        story: DayOrganizeStoryDraft,
        dayContext: DayContextInfo? = nil
    ) {
        self.dayKey = dayKey
        self.libraryId = libraryId
        self.totalPhotos = totalPhotos
        self.analyzedAt = analyzedAt
        self.triageModel = triageModel
        self.storyModel = storyModel
        self.durationMs = durationMs
        self.scenesComplete = scenesComplete
        self.clustersComplete = clustersComplete
        self.warnings = warnings
        self.verdicts = verdicts
        self.clusters = clusters
        self.scenes = scenes
        self.story = story
        self.dayContext = dayContext
    }
}

public struct DayOrganizeCommitRequest: Codable, Sendable, Equatable {
    public let dayKey: String
    public let expectedLibraryId: String?
    public let keepIds: [String]
    public let deleteIds: [String]
    public let syncPolicy: String
    public let story: DayOrganizeStoryDraft
    public let scenes: [DayOrganizeSceneDraft]
    public let verdicts: [DayOrganizePhotoVerdict]
    public let clusters: [DayOrganizeClusterDraft]
    public let reconcileScenes: Bool
    public let reconcileClusters: Bool
    public let triageModel: String?
    public let analyzedAt: Int64?

    public init(
        dayKey: String,
        expectedLibraryId: String? = nil,
        keepIds: [String],
        deleteIds: [String],
        syncPolicy: String,
        story: DayOrganizeStoryDraft,
        scenes: [DayOrganizeSceneDraft],
        verdicts: [DayOrganizePhotoVerdict],
        clusters: [DayOrganizeClusterDraft],
        reconcileScenes: Bool = false,
        reconcileClusters: Bool = false,
        triageModel: String? = nil,
        analyzedAt: Int64? = nil
    ) {
        self.dayKey = dayKey
        self.expectedLibraryId = expectedLibraryId
        self.keepIds = keepIds
        self.deleteIds = deleteIds
        self.syncPolicy = syncPolicy
        self.story = story
        self.scenes = scenes
        self.verdicts = verdicts
        self.clusters = clusters
        self.reconcileScenes = reconcileScenes
        self.reconcileClusters = reconcileClusters
        self.triageModel = triageModel
        self.analyzedAt = analyzedAt
    }

    private enum CodingKeys: String, CodingKey {
        case dayKey, expectedLibraryId, keepIds, deleteIds, syncPolicy
        case story, scenes, verdicts, clusters, reconcileScenes, reconcileClusters, triageModel, analyzedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.dayKey = try c.decode(String.self, forKey: .dayKey)
        self.expectedLibraryId = try c.decodeIfPresent(String.self, forKey: .expectedLibraryId)
        self.keepIds = try c.decode([String].self, forKey: .keepIds)
        self.deleteIds = try c.decode([String].self, forKey: .deleteIds)
        self.syncPolicy = try c.decode(String.self, forKey: .syncPolicy)
        self.story = try c.decode(DayOrganizeStoryDraft.self, forKey: .story)
        self.scenes = try c.decodeIfPresent([DayOrganizeSceneDraft].self, forKey: .scenes) ?? []
        self.verdicts = try c.decodeIfPresent([DayOrganizePhotoVerdict].self, forKey: .verdicts) ?? []
        self.clusters = try c.decodeIfPresent([DayOrganizeClusterDraft].self, forKey: .clusters) ?? []
        self.reconcileScenes = try c.decodeIfPresent(Bool.self, forKey: .reconcileScenes) ?? false
        self.reconcileClusters = try c.decodeIfPresent(Bool.self, forKey: .reconcileClusters) ?? false
        self.triageModel = try c.decodeIfPresent(String.self, forKey: .triageModel)
        self.analyzedAt = try c.decodeIfPresent(Int64.self, forKey: .analyzedAt)
    }
}

public struct DayOrganizePrepareProof: Codable, Sendable, Equatable {
    public let prepareId: String
    public let deviceId: String
    public let libraryId: String
    public let exp: Int64
    public let sig: String

    public init(prepareId: String, deviceId: String, libraryId: String, exp: Int64, sig: String) {
        self.prepareId = prepareId
        self.deviceId = deviceId
        self.libraryId = libraryId
        self.exp = exp
        self.sig = sig
    }
}

public struct DayOrganizeSeedPhoto: Codable, Sendable, Equatable {
    public let localId: String
    public let assetHash: String
    public let filename: String
    public let uti: String?
    public let origBytes: Int64?
    public let creationTs: Double
    public let captureTzOffset: Int
    public let dayKey: String
    public let monthDay: String
    public let pixelWidth: Int
    public let pixelHeight: Int
    public let isLivePhoto: Int
    public let isScreenshot: Int
    public let isFavorite: Int
    public let adjustmentsState: Int
    public let burstId: String?
    public let canDelete: Int
    public let lat: Double?
    public let lng: Double?
    public let syncedAt: Int64

    public init(
        localId: String,
        assetHash: String,
        filename: String,
        uti: String?,
        origBytes: Int64?,
        creationTs: Double,
        captureTzOffset: Int,
        dayKey: String,
        monthDay: String,
        pixelWidth: Int,
        pixelHeight: Int,
        isLivePhoto: Int,
        isScreenshot: Int,
        isFavorite: Int,
        adjustmentsState: Int,
        burstId: String?,
        canDelete: Int,
        lat: Double?,
        lng: Double?,
        syncedAt: Int64
    ) {
        self.localId = localId
        self.assetHash = assetHash
        self.filename = filename
        self.uti = uti
        self.origBytes = origBytes
        self.creationTs = creationTs
        self.captureTzOffset = captureTzOffset
        self.dayKey = dayKey
        self.monthDay = monthDay
        self.pixelWidth = pixelWidth
        self.pixelHeight = pixelHeight
        self.isLivePhoto = isLivePhoto
        self.isScreenshot = isScreenshot
        self.isFavorite = isFavorite
        self.adjustmentsState = adjustmentsState
        self.burstId = burstId
        self.canDelete = canDelete
        self.lat = lat
        self.lng = lng
        self.syncedAt = syncedAt
    }
}

public struct DayOrganizeAiAnalysisRecord: Codable, Sendable, Equatable {
    public let photoId: String
    public let triageModel: String
    public let triagePromptVer: String
    public let effectiveCategory: String
    public let categoryProbsJson: String
    public let blurProb: Double
    public let pflawProb: Double?
    public let qualScore: Double
    public let triageAt: Int64

    public init(
        photoId: String,
        triageModel: String,
        triagePromptVer: String,
        effectiveCategory: String,
        categoryProbsJson: String,
        blurProb: Double,
        pflawProb: Double?,
        qualScore: Double,
        triageAt: Int64
    ) {
        self.photoId = photoId
        self.triageModel = triageModel
        self.triagePromptVer = triagePromptVer
        self.effectiveCategory = effectiveCategory
        self.categoryProbsJson = categoryProbsJson
        self.blurProb = blurProb
        self.pflawProb = pflawProb
        self.qualScore = qualScore
        self.triageAt = triageAt
    }
}

public struct DayOrganizeStagedMedia: Codable, Sendable, Equatable {
    public let photoId: String
    public let thumbKey: String?
    public let previewKey: String?
    public let preserveThumb: Bool
    public let preservePreview: Bool

    public init(
        photoId: String,
        thumbKey: String?,
        previewKey: String?,
        preserveThumb: Bool,
        preservePreview: Bool
    ) {
        self.photoId = photoId
        self.thumbKey = thumbKey
        self.previewKey = previewKey
        self.preserveThumb = preserveThumb
        self.preservePreview = preservePreview
    }
}

public struct DayOrganizeCommitResult: Codable, Sendable, Equatable {
    public let dayKey: String
    public let libraryId: String
    public let uploadedMedia: Int
    public let batchesIngested: Int
    public let keepCount: Int
    public let stagedDeleteCount: Int
    public let preservedExistingMediaCount: Int
    public let skippedProtectedIds: [String]
    public let stagedMedia: [DayOrganizeStagedMedia]
    public let seedPhotos: [DayOrganizeSeedPhoto]
    public let aiAnalysis: [DayOrganizeAiAnalysisRecord]
    public let prepareProof: DayOrganizePrepareProof?

    public init(
        dayKey: String,
        libraryId: String,
        uploadedMedia: Int,
        batchesIngested: Int = 0,
        keepCount: Int,
        stagedDeleteCount: Int,
        preservedExistingMediaCount: Int = 0,
        skippedProtectedIds: [String] = [],
        stagedMedia: [DayOrganizeStagedMedia] = [],
        seedPhotos: [DayOrganizeSeedPhoto] = [],
        aiAnalysis: [DayOrganizeAiAnalysisRecord] = [],
        prepareProof: DayOrganizePrepareProof? = nil
    ) {
        self.dayKey = dayKey
        self.libraryId = libraryId
        self.uploadedMedia = uploadedMedia
        self.batchesIngested = batchesIngested
        self.keepCount = keepCount
        self.stagedDeleteCount = stagedDeleteCount
        self.preservedExistingMediaCount = preservedExistingMediaCount
        self.skippedProtectedIds = skippedProtectedIds
        self.stagedMedia = stagedMedia
        self.seedPhotos = seedPhotos
        self.aiAnalysis = aiAnalysis
        self.prepareProof = prepareProof
    }
}

public protocol DayOrganizerService: Sendable {
    func analyzeDay(
        dayKey: String,
        storyModel: String?,
        photoLibrary: PhotoLibraryPort
    ) async throws -> DayOrganizeAnalysis

    func commitDay(
        request: DayOrganizeCommitRequest,
        photoLibrary: PhotoLibraryPort,
        deviceId: String,
        bridgeSecret: String
    ) async throws -> DayOrganizeCommitResult
}

public struct VisionPhotoSignal: Sendable {
    public let faceCount: Int
    public let pairwiseDistances: [Int: Float]

    public init(faceCount: Int, pairwiseDistances: [Int: Float]) {
        self.faceCount = faceCount
        self.pairwiseDistances = pairwiseDistances
    }
}

public protocol Decision2Transport: Sendable {
    func evaluate(requestBody: Data) async throws -> Data
}

public protocol MagpieChatTransport: Sendable {
    func complete(requestBody: Data) async throws -> Data
}

public protocol CloudIngestTransport: Sendable {
    func uploadMedia(key: String, data: Data, contentType: String) async throws -> Int
    func ingestBatch(payload: Data) async throws -> Int
    func abandonMedia(keys: [String]) async -> Bool
}

public protocol VisionSignalExtractor: Sendable {
    func extractSignals(
        assets: [PhotoAssetRecord],
        jpegByIndex: [Int: Data]
    ) -> [Int: VisionPhotoSignal]
}

/// Sliding-window O(n * W) Vision extractor: retains only feature prints within the active 600s
/// time window (capped at 30 neighbors) so large 500+ photo days keep RAM and CPU strictly bounded.
public struct LiveVisionSignalExtractor: VisionSignalExtractor, Sendable {
    private static let maxWindowSeconds: Double = 600
    private static let maxWindowNeighbors = 30

    public init() {}

    public func extractSignals(
        assets: [PhotoAssetRecord],
        jpegByIndex: [Int: Data]
    ) -> [Int: VisionPhotoSignal] {
        var window: [(idx: Int, ts: Double, obs: VNFeaturePrintObservation)] = []
        var result: [Int: VisionPhotoSignal] = [:]

        for i in 0..<assets.count {
            guard let data = jpegByIndex[i] else { continue }
            let ts = assets[i].creationTs

            // Evict expired observations outside the 600s sliding window before allocating new work.
            window.removeAll { ts - $0.ts > Self.maxWindowSeconds }
            if window.count > Self.maxWindowNeighbors {
                window.removeFirst(window.count - Self.maxWindowNeighbors)
            }

            var faceCount = 0
            var currentObs: VNFeaturePrintObservation? = nil
            autoreleasepool {
                let handler = VNImageRequestHandler(data: data, options: [:])
                let fpReq = VNGenerateImageFeaturePrintRequest()
                let faceReq = VNDetectFaceRectanglesRequest()
                do {
                    try handler.perform([fpReq, faceReq])
                    currentObs = fpReq.results?.first
                    faceCount = faceReq.results?.count ?? 0
                } catch {
                    faceCount = 0
                }
            }

            var dists: [Int: Float] = [:]
            if let obsI = currentObs {
                for prev in window {
                    var distance: Float = 9.0
                    if (try? obsI.computeDistance(&distance, to: prev.obs)) != nil {
                        dists[prev.idx] = distance
                    }
                }
                window.append((idx: i, ts: ts, obs: obsI))
            }
            result[i] = VisionPhotoSignal(faceCount: faceCount, pairwiseDistances: dists)
        }
        return result
    }
}

public struct GoogleDecision2Credentials: Sendable {
    public let baseUrl: String
    public let apiKey: String

    public init(baseUrl: String, apiKey: String) {
        self.baseUrl = baseUrl
        self.apiKey = apiKey
    }

    public static func loadDefault(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        magpieProvidersURL: URL = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".config/magpie/providers.json")
    ) -> GoogleDecision2Credentials? {
        if let envKey = environment["GEMINI_API_KEY"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !envKey.isEmpty
        {
            return GoogleDecision2Credentials(
                baseUrl: "https://generativelanguage.googleapis.com/v1beta",
                apiKey: envKey
            )
        }
        guard let data = try? Data(contentsOf: magpieProvidersURL),
              let root = try? JSONSerialization.jsonObject(with: data)
        else {
            return nil
        }
        let providers: [[String: Any]]
        if let arr = root as? [[String: Any]] {
            providers = arr
        } else if let dict = root as? [String: Any], let arr = dict["providers"] as? [[String: Any]] {
            providers = arr
        } else {
            return nil
        }
        for prov in providers {
            let id = (prov["id"] as? String ?? "").lowercased()
            let preset = (prov["preset"] as? String ?? "").lowercased()
            let name = (prov["name"] as? String ?? "").lowercased()
            guard id == "google" || preset == "google" || name.contains("google gemini") else {
                continue
            }
            let key = (prov["key"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !key.isEmpty else { continue }
            let rawBase = (prov["decide"] as? String)
                ?? (prov["gemini"] as? String)
                ?? "https://generativelanguage.googleapis.com/v1beta"
            let base = rawBase.trimmingCharacters(in: .whitespacesAndNewlines)
                .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            return GoogleDecision2Credentials(
                baseUrl: base.isEmpty ? "https://generativelanguage.googleapis.com/v1beta" : base,
                apiKey: key
            )
        }
        return nil
    }
}

public final class LiveDecision2Transport: Decision2Transport, @unchecked Sendable {
    private let session: URLSession
    private let credsLoader: @Sendable () -> GoogleDecision2Credentials?

    public init(credsLoader: @escaping @Sendable () -> GoogleDecision2Credentials? = { GoogleDecision2Credentials.loadDefault() }) {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 60
        cfg.timeoutIntervalForResource = 90
        self.session = URLSession(configuration: cfg)
        self.credsLoader = credsLoader
    }

    public func evaluate(requestBody: Data) async throws -> Data {
        guard let creds = credsLoader() else {
            throw DayOrganizeError.missingCredentials(
                "未找到 Google Gemini API Key（需配置 GEMINI_API_KEY 或 ~/.config/magpie/providers.json）"
            )
        }
        guard let url = URL(string: "\(creds.baseUrl)/decisions") else {
            throw DayOrganizeError.aiServiceFailed("无效的 Decision 2 接口地址")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 75
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(creds.apiKey, forHTTPHeaderField: "x-goog-api-key")
        req.httpBody = requestBody
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else {
            throw DayOrganizeError.aiServiceFailed("Decision 2 返回非 HTTP 响应")
        }
        guard (200..<300).contains(http.statusCode) else {
            let preview = String(data: data.prefix(280), encoding: .utf8) ?? ""
            throw DayOrganizeError.aiServiceFailed("Decision 2 返回 HTTP \(http.statusCode): \(preview)")
        }
        return data
    }
}

public final class LiveMagpieChatTransport: MagpieChatTransport, @unchecked Sendable {
    private let baseUrl: String
    private let session: URLSession

    public init(baseUrl: String = "http://127.0.0.1:3425/v1") {
        self.baseUrl = baseUrl.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 90
        cfg.timeoutIntervalForResource = 120
        self.session = URLSession(configuration: cfg)
    }

    public func complete(requestBody: Data) async throws -> Data {
        guard let url = URL(string: "\(baseUrl)/chat/completions") else {
            throw DayOrganizeError.aiServiceFailed("无效的本机 Magpie 地址")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 100
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = requestBody
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else {
            throw DayOrganizeError.aiServiceFailed("Magpie 返回非 HTTP 响应")
        }
        guard (200..<300).contains(http.statusCode) else {
            let preview = String(data: data.prefix(280), encoding: .utf8) ?? ""
            throw DayOrganizeError.aiServiceFailed("Magpie 返回 HTTP \(http.statusCode): \(preview)")
        }
        return data
    }
}

private final class CloudSyncNoRedirectDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}

public final class LiveCloudIngestTransport: CloudIngestTransport, @unchecked Sendable {
    private let config: CloudRegistrationConfig
    private let delegate = CloudSyncNoRedirectDelegate()
    private let session: URLSession

    public init(config: CloudRegistrationConfig) {
        self.config = config
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 30
        cfg.timeoutIntervalForResource = 60
        self.session = URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
    }

    private func applyAuthHeaders(_ req: inout URLRequest) {
        req.setValue(config.bridgeKey, forHTTPHeaderField: "X-Picky-Bridge-Key")
        if let cid = config.cfAccessClientId, !cid.isEmpty,
           let csec = config.cfAccessClientSecret, !csec.isEmpty
        {
            req.setValue(cid, forHTTPHeaderField: "CF-Access-Client-Id")
            req.setValue(csec, forHTTPHeaderField: "CF-Access-Client-Secret")
        }
    }

    private var cleanBase: String {
        config.cloudBaseUrl
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    public func uploadMedia(key: String, data: Data, contentType: String) async throws -> Int {
        guard let url = URL(string: "\(cleanBase)/api/bridge/media/\(key)") else {
            throw DayOrganizeError.cloudSyncFailed("Invalid media upload URL for key \(key)")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "PUT"
        req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        applyAuthHeaders(&req)
        req.httpBody = data
        let (_, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else {
            throw DayOrganizeError.cloudSyncFailed("Non-HTTP response uploading media \(key)")
        }
        return http.statusCode
    }

    public func ingestBatch(payload: Data) async throws -> Int {
        guard let url = URL(string: "\(cleanBase)/api/bridge/ingest") else {
            throw DayOrganizeError.cloudSyncFailed("Invalid cloud ingest URL")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        applyAuthHeaders(&req)
        req.httpBody = payload
        let (data, resp) = try await session.data(for: req)
        guard let http = resp as? HTTPURLResponse else {
            throw DayOrganizeError.cloudSyncFailed("Non-HTTP response from /api/bridge/ingest")
        }
        guard (200..<300).contains(http.statusCode) else {
            let preview = String(data: data.prefix(320), encoding: .utf8) ?? ""
            throw DayOrganizeError.cloudSyncFailed("Cloud ingest HTTP \(http.statusCode): \(preview)")
        }
        return http.statusCode
    }

    public func abandonMedia(keys: [String]) async -> Bool {
        guard !keys.isEmpty else { return true }
        guard let url = URL(string: "\(cleanBase)/api/bridge/media/abandon") else {
            return false
        }
        var allOk = true
        var start = 0
        while start < keys.count {
            let end = min(start + 200, keys.count)
            let slice = Array(keys[start..<end])
            start = end
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            applyAuthHeaders(&req)
            req.httpBody = try? JSONSerialization.data(withJSONObject: ["keys": slice])
            guard let (_, resp) = try? await session.data(for: req),
                  let http = resp as? HTTPURLResponse,
                  (200..<300).contains(http.statusCode)
            else {
                allOk = false
                continue
            }
        }
        return allOk
    }
}

public final class LiveDayOrganizer: DayOrganizerService, Sendable {
    public static let defaultStoryModel = "auto/gpt-6.1-terra"
    public static let allowedStoryModels: Set<String> = [
        "auto/gpt-6.1-terra",
        "auto/gpt-6-luna",
        "auto/gemini-4-neon",
    ]
    public static let allowedSyncPolicies: Set<String> = [
        "inherit",
        "none",
        "thumb_only",
        "hd_preview",
    ]
    private static let triageModelName = "gemini-decision-2"
    private static let triagePromptVer = "v3-live"
    private static let validCategories: Set<String> = [
        "people", "food", "document", "screenshot", "scenery_life", "accidental",
    ]

    private let decision2: Decision2Transport
    private let magpie: MagpieChatTransport
    private let cloudSync: CloudIngestTransport?
    private let vision: VisionSignalExtractor
    private let contextEnricher: DayContextEnricher
    private let analyzeGate = AnalyzeConcurrencyGate(limit: 1)
    private let prepareLedger: StagedPrepareLedger
    private let clock: @Sendable () -> Int64
    private static let prepareProofTTLSec: Int64 = 300
    private static let prepareOrphanGraceSec: Int64 = 60

    public init(
        decision2: Decision2Transport = LiveDecision2Transport(),
        magpie: MagpieChatTransport = LiveMagpieChatTransport(),
        cloudSync: CloudIngestTransport? = nil,
        vision: VisionSignalExtractor = LiveVisionSignalExtractor(),
        contextEnricher: DayContextEnricher = DayContextEnricher(),
        prepareLedger: StagedPrepareLedger? = nil,
        clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970) }
    ) {
        self.decision2 = decision2
        self.magpie = magpie
        self.cloudSync = cloudSync
        self.vision = vision
        self.contextEnricher = contextEnricher
        self.prepareLedger = prepareLedger ?? (try! StagedPrepareLedger(fileURL: nil))
        self.clock = clock
    }

    public static func libraryNamespaceTag(_ libraryId: String?) -> String {
        let raw = (libraryId?.isEmpty == false ? libraryId! : "local")
        return String(sha256Hex(Data(raw.utf8)).prefix(8))
    }

    /// Sweeps immediately-abandoned, crashed prior-process uploads (on startup), or expired
    /// (`now >= proofExp + 60s`) prepared entries via `/api/bridge/media/abandon`. Active in-process
    /// uploads are strictly excluded so slow prepares can never be swept mid-flight (P1-1).
    public func sweepExpiredPreparedMedia(includeCrashedUploads: Bool = false) async {
        guard let cloudSync else { return }
        let eligible = await prepareLedger.eligibleForSweep(
            now: clock(),
            graceSec: Self.prepareOrphanGraceSec,
            includeCrashedUploads: includeCrashedUploads
        )
        for entry in eligible {
            let ok = await cloudSync.abandonMedia(keys: entry.keys)
            if ok {
                await prepareLedger.remove(prepareId: entry.prepareId)
            }
        }
    }

    public static func isValidDayKey(_ dayKey: String) -> Bool {
        guard dayKey.count == 10 else { return false }
        let parts = dayKey.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 3,
              parts[0].count == 4, parts[1].count == 2, parts[2].count == 2,
              parts.allSatisfy({ $0.allSatisfy({ ch in ch.isASCII && ch.isNumber }) }),
              let y = Int(parts[0]), let m = Int(parts[1]), let d = Int(parts[2]),
              (1900...2200).contains(y)
        else {
            return false
        }
        var comps = DateComponents()
        comps.calendar = Calendar(identifier: .gregorian)
        comps.timeZone = TimeZone(secondsFromGMT: 0)
        comps.year = y
        comps.month = m
        comps.day = d
        guard let date = comps.date else { return false }
        let check = comps.calendar!.dateComponents([.year, .month, .day], from: date)
        return check.year == y && check.month == m && check.day == d
    }

    public static func localDayKey(for ts: Double) -> String {
        let cal = Calendar.autoupdatingCurrent
        let c = cal.dateComponents([.year, .month, .day], from: Date(timeIntervalSince1970: ts))
        guard let y = c.year, let m = c.month, let d = c.day else { return "" }
        return String(format: "%04d-%02d-%02d", y, m, d)
    }

    public func analyzeDay(
        dayKey: String,
        storyModel requestedModel: String?,
        photoLibrary: PhotoLibraryPort
    ) async throws -> DayOrganizeAnalysis {
        guard Self.isValidDayKey(dayKey) else {
            throw DayOrganizeError.invalidDayKey
        }
        try await analyzeGate.acquire()
        defer {
            Task { await analyzeGate.release() }
        }
        try Task.checkCancellation()

        let startedAt = Date()
        let storyModel = requestedModel.flatMap { Self.allowedStoryModels.contains($0) ? $0 : nil }
            ?? Self.defaultStoryModel

        let libraryId = photoLibrary.libraryIdentifier()
        let assets = photoLibrary.fetchAssets(forDay: dayKey)
            .sorted { $0.creationTs < $1.creationTs }
        guard !assets.isEmpty else {
            throw DayOrganizeError.noPhotosForDay
        }

        // Kick off GPS reverse geocoding, solar/lunar context, and historical weather concurrently with Stage 1.
        // Use an unstructured child handle cancelled in defer so early errors/cancellation never block release of analyzeGate!
        let contextTask = Task { [contextEnricher] in
            await contextEnricher.enrich(dayKey: dayKey, assets: assets)
        }
        defer { contextTask.cancel() }

        var warnings: [String] = []

        // 1. Render 512px JPEGs in bounded chunks (<= 22 at a time), extract sliding-window Vision
        // signals & run Stage 1 per chunk, retaining ONLY <= 24 sampled JPEGs in RAM for Magpie.
        let batchSize = 22
        var chunks: [[Int]] = []
        var cursor = 0
        while cursor < assets.count {
            let end = min(cursor + batchSize, assets.count)
            chunks.append(Array(cursor..<end))
            if end == assets.count { break }
            cursor = end - 1 // 1-photo overlap for adjacent burst continuity
        }

        let storySampleSet = Set(Self.evenlySample(Array(0..<assets.count), maxCount: 24))
        var storyJpeg512ByIdx: [Int: Data] = [:]
        var unreadableIndices: Set<Int> = []
        var analyzableIndices: [Int] = []
        var seenAnalyzable: Set<Int> = []
        var allVisionSignals: [Int: VisionPhotoSignal] = [:]
        var stage1Answers = Stage1Results()
        var stage1IncompleteCount = 0
        var stage1SimIncompleteCount = 0

        for chunk in chunks {
            try Task.checkCancellation()
            let chunkAssets = chunk.map { assets[$0] }
            let rendered = await renderBatch(assets: chunkAssets, size: .px512, maxConcurrency: 4, photoLibrary: photoLibrary)

            var chunkJpegByGlobalIdx: [Int: Data] = [:]
            var chunkAnalyzable: [Int] = []
            for (localPos, data) in rendered {
                let globalIdx = chunk[localPos]
                if let data {
                    chunkJpegByGlobalIdx[globalIdx] = data
                    chunkAnalyzable.append(globalIdx)
                    if seenAnalyzable.insert(globalIdx).inserted {
                        analyzableIndices.append(globalIdx)
                    }
                    if storySampleSet.contains(globalIdx) {
                        storyJpeg512ByIdx[globalIdx] = data
                    }
                } else {
                    unreadableIndices.insert(globalIdx)
                }
            }
            chunkAnalyzable.sort()
            guard !chunkAnalyzable.isEmpty else { continue }

            // Extract Vision signals for this chunk (bounded <=22 photos per Vision pass)
            let localSliceAssets = chunkAnalyzable.map { assets[$0] }
            var localJpegMap: [Int: Data] = [:]
            for (pos, gIdx) in chunkAnalyzable.enumerated() {
                if let d = chunkJpegByGlobalIdx[gIdx] { localJpegMap[pos] = d }
            }
            let localSignals = vision.extractSignals(assets: localSliceAssets, jpegByIndex: localJpegMap)
            for (pos, sig) in localSignals {
                let gIdx = chunkAnalyzable[pos]
                var mappedDists: [Int: Float] = [:]
                for (otherPos, dist) in sig.pairwiseDistances {
                    mappedDists[chunkAnalyzable[otherPos]] = dist
                }
                allVisionSignals[gIdx] = VisionPhotoSignal(faceCount: sig.faceCount, pairwiseDistances: mappedDists)
            }

            let (incomplete, simIncomplete) = try await runStage1Chunk(
                assets: assets,
                slice: chunkAnalyzable,
                jpeg512ByIdx: chunkJpegByGlobalIdx,
                visionSignals: allVisionSignals,
                into: &stage1Answers
            )
            stage1IncompleteCount += incomplete
            stage1SimIncompleteCount += simIncomplete
            // chunkJpegByGlobalIdx is released here before the next chunk renders!
        }

        analyzableIndices.sort()
        if !unreadableIndices.isEmpty {
            warnings.append("有 \(unreadableIndices.count) 张照片仅存 iCloud 尚无本地缓存，已默认保留并跳过视觉质检。")
        }
        if stage1IncompleteCount > 0 {
            warnings.append("有 \(stage1IncompleteCount) 张照片的模型初筛返回不完整，已默认保留待人工复核。")
        }
        if stage1SimIncompleteCount > 0 {
            warnings.append("有 \(stage1SimIncompleteCount) 对照片的相似度返回不完整，已暂停自动覆写连拍分组。")
        }
        guard !analyzableIndices.isEmpty else {
            throw DayOrganizeError.aiServiceFailed("当天照片均无本地缓存缩略图，请先在 Apple Photos 中浏览加载后再分析")
        }

        try Task.checkCancellation()

        // 2. Hybrid Vision + Decision 2 clustering
        let clustersIndices = buildHybridClusters(
            assets: assets,
            analyzableIndices: analyzableIndices,
            stage1Answers: stage1Answers,
            visionSignals: allVisionSignals
        )

        // 3. Stage 2 per burst cluster (bounded medium resolution 1024px with 512px fallback)
        let libTag = Self.libraryNamespaceTag(libraryId)
        let (clusterDrafts, clusterRolesByIndex, stage2AllComplete, stage2Warnings) = try await runStage2(
            dayKey: dayKey,
            libTag: libTag,
            assets: assets,
            clustersIndices: clustersIndices,
            stage1Answers: stage1Answers,
            photoLibrary: photoLibrary
        )
        warnings.append(contentsOf: stage2Warnings)

        // 4. Build per-photo verdicts (strictly setting analyzed = false on unreadable/incomplete!)
        let verdicts = buildVerdicts(
            assets: assets,
            stage1Answers: stage1Answers,
            clusterRolesByIndex: clusterRolesByIndex,
            unreadableIndices: unreadableIndices
        )

        try Task.checkCancellation()

        let dayContext = await withTaskCancellationHandler {
            await contextTask.value
        } onCancel: {
            contextTask.cancel()
        }
        try Task.checkCancellation()

        // 5. Story & scene generation via local Magpie (using the <=24 retained sampled 512px frames + verified day context)
        let (storyDraft, sceneDrafts, scenesComplete, storyWarning) = await generateStoryAndScenes(
            dayKey: dayKey,
            libTag: libTag,
            storyModel: storyModel,
            assets: assets,
            verdicts: verdicts,
            jpeg512ByIdx: storyJpeg512ByIdx,
            dayContext: dayContext
        )
        if let storyWarning {
            warnings.append(storyWarning)
        }

        let clustersComplete = unreadableIndices.isEmpty
            && stage1IncompleteCount == 0
            && stage1SimIncompleteCount == 0
            && stage2AllComplete
        let durationMs = Int(Date().timeIntervalSince(startedAt) * 1000.0)
        return DayOrganizeAnalysis(
            dayKey: dayKey,
            libraryId: libraryId,
            totalPhotos: assets.count,
            analyzedAt: clock(),
            triageModel: Self.triageModelName,
            storyModel: storyModel,
            durationMs: max(1, durationMs),
            scenesComplete: scenesComplete,
            clustersComplete: clustersComplete,
            warnings: warnings,
            verdicts: verdicts,
            clusters: clusterDrafts,
            scenes: sceneDrafts,
            story: storyDraft,
            dayContext: dayContext
        )
    }

    public func commitDay(
        request: DayOrganizeCommitRequest,
        photoLibrary: PhotoLibraryPort,
        deviceId: String,
        bridgeSecret: String
    ) async throws -> DayOrganizeCommitResult {
        guard Self.isValidDayKey(request.dayKey) else {
            throw DayOrganizeError.invalidDayKey
        }
        guard Self.allowedSyncPolicies.contains(request.syncPolicy) else {
            throw DayOrganizeError.badRequest("Unsupported syncPolicy: \(request.syncPolicy)")
        }
        guard let cloudSync else {
            throw DayOrganizeError.cloudSyncFailed("Bridge 未配置云端同步凭据（PICKY_CLOUD_URL / PICKY_BRIDGE_KEY）")
        }
        guard let libraryId = photoLibrary.libraryIdentifier(), !libraryId.isEmpty else {
            throw DayOrganizeError.libraryUnavailable
        }
        if let expectedLib = request.expectedLibraryId, !expectedLib.isEmpty, expectedLib != libraryId {
            throw DayOrganizeError.libraryMismatch(
                "本机 Apple Photos 图库已切换（预期 \(expectedLib)，当前 \(libraryId)），请刷新页面后重试"
            )
        }

        // P1-10: Safely validate uniqueness & disjointness BEFORE constructing any dictionaries!
        var keepSet: Set<String> = []
        for id in request.keepIds {
            guard !id.isEmpty, keepSet.insert(id).inserted else {
                throw DayOrganizeError.badRequest("Duplicate or empty localId in keepIds: \(id)")
            }
        }
        var deleteSet: Set<String> = []
        for id in request.deleteIds {
            guard !id.isEmpty, deleteSet.insert(id).inserted else {
                throw DayOrganizeError.badRequest("Duplicate or empty localId in deleteIds: \(id)")
            }
            guard !keepSet.contains(id) else {
                throw DayOrganizeError.badRequest("localId appears in both keepIds and deleteIds: \(id)")
            }
        }
        let allRequestedIds = request.keepIds + request.deleteIds
        guard !allRequestedIds.isEmpty else {
            throw DayOrganizeError.badRequest("keepIds and deleteIds cannot both be empty")
        }

        var verdictsById: [String: DayOrganizePhotoVerdict] = [:]
        verdictsById.reserveCapacity(request.verdicts.count)
        for v in request.verdicts {
            guard !v.localId.isEmpty, verdictsById[v.localId] == nil else {
                throw DayOrganizeError.badRequest("Duplicate or empty localId in verdicts: \(v.localId)")
            }
            verdictsById[v.localId] = v
        }

        // P2-1, P2-2 & P2-7: Full UTF-16 pre-flight validation matching Worker Valibot limits 1-to-1
        // BEFORE uploading a single byte to R2!
        if allRequestedIds.count > 2000 {
            throw DayOrganizeError.badRequest("Too many photos for single day organize commit (\(allRequestedIds.count) > 2000)")
        }
        let trimmedStoryTitle = request.story.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedStoryBody = request.story.body.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedStoryTitle.isEmpty || trimmedStoryTitle.utf16.count > 512 {
            throw DayOrganizeError.badRequest("story.title must be 1..512 UTF-16 code units")
        }
        if trimmedStoryBody.isEmpty || trimmedStoryBody.utf16.count > 65536 {
            throw DayOrganizeError.badRequest("story.body must be 1..65536 UTF-16 code units")
        }
        if let place = request.story.placeSummary?.trimmingCharacters(in: .whitespacesAndNewlines), place.utf16.count > 512 {
            throw DayOrganizeError.badRequest("story.placeSummary exceeds 512 UTF-16 code units")
        }
        if request.story.keyActivities.count > 20 || request.story.keyActivities.contains(where: {
            let t = $0.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty || t.utf16.count > 128
        }) {
            throw DayOrganizeError.badRequest("story.keyActivities must have <= 20 non-empty items (each <= 128 UTF-16 code units)")
        }
        if request.story.moodTags.count > 12 || request.story.moodTags.contains(where: {
            let t = $0.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty || t.utf16.count > 64
        }) {
            throw DayOrganizeError.badRequest("story.moodTags must have <= 12 non-empty items (each <= 64 UTF-16 code units)")
        }
        if request.story.highlightIds.count > 12 {
            throw DayOrganizeError.badRequest("story.highlightIds exceeds limit of 12")
        }
        if request.reconcileClusters {
            if request.clusters.count > 200 {
                throw DayOrganizeError.badRequest("Too many burst clusters (\(request.clusters.count) > 200)")
            }
            for cluster in request.clusters {
                if cluster.photoIds.count < 2 || cluster.photoIds.count > 200 {
                    throw DayOrganizeError.badRequest("Cluster \(cluster.id) member count must be 2..200")
                }
            }
        }
        if request.reconcileScenes {
            if request.scenes.count > 200 {
                throw DayOrganizeError.badRequest("Too many scenes (\(request.scenes.count) > 200)")
            }
            for scene in request.scenes {
                if scene.title.utf16.count > 512 {
                    throw DayOrganizeError.badRequest("Scene \(scene.id) title exceeds 512 UTF-16 code units")
                }
                if let pl = scene.placeLabel, pl.utf16.count > 512 {
                    throw DayOrganizeError.badRequest("Scene \(scene.id) placeLabel exceeds 512 UTF-16 code units")
                }
                if scene.summary.utf16.count > 16384 {
                    throw DayOrganizeError.badRequest("Scene \(scene.id) summary exceeds 16384 UTF-16 code units")
                }
                if let tip = scene.decisionTip, tip.utf16.count > 4096 {
                    throw DayOrganizeError.badRequest("Scene \(scene.id) decisionTip exceeds 4096 UTF-16 code units")
                }
                if scene.photoIds.isEmpty || scene.photoIds.count > 5000 {
                    throw DayOrganizeError.badRequest("Scene \(scene.id) photoIds count must be 1..5000")
                }
            }
        }

        // Opportunistically sweep expired (`now >= proofExp + 60s`) or previously aborted entries
        // in a detached task; active in-process uploads are strictly excluded (P1-1).
        let sweepNow = clock()
        let eligibleOrphans = await prepareLedger.eligibleForSweep(
            now: sweepNow,
            graceSec: Self.prepareOrphanGraceSec,
            includeCrashedUploads: false
        )
        if !eligibleOrphans.isEmpty {
            Task.detached(priority: .utility) { [cloudSync, prepareLedger] in
                for entry in eligibleOrphans {
                    let ok = await cloudSync.abandonMedia(keys: entry.keys)
                    if ok {
                        await prepareLedger.remove(prepareId: entry.prepareId)
                    }
                }
            }
        }

        // P1-3 & P1-2: Capture exact metadata snapshot timestamp right BEFORE reading PhotoKit,
        // fetching ONLY explicitly reviewed photos by ID — NEVER rescan the whole day!
        let initialMetadataSyncedAt = clock()
        let fetched = photoLibrary.fetchAssets(byLocalIds: allRequestedIds)
        var assetById: [String: PhotoAssetRecord] = [:]
        for a in fetched {
            assetById[a.localId] = a
        }

        var reviewedAssets: [PhotoAssetRecord] = []
        reviewedAssets.reserveCapacity(allRequestedIds.count)
        for id in allRequestedIds {
            guard let asset = assetById[id] else {
                throw DayOrganizeError.snapshotDrift(
                    "已审阅的照片 \(id) 在本机相册中已不存在，请刷新当天照片后重试"
                )
            }
            let actualDay = Self.localDayKey(for: asset.creationTs)
            guard actualDay == request.dayKey else {
                throw DayOrganizeError.badRequest(
                    "Photo \(id) belongs to \(actualDay), not \(request.dayKey)"
                )
            }
            reviewedAssets.append(asset)
        }
        reviewedAssets.sort { $0.creationTs < $1.creationTs }

        // P2-5: Enforce strict local protection WITHOUT silently uploading newly-protected photos
        // that the user originally placed in deleteIds (never confirmed for cloud upload)!
        var finalDeleteSet: Set<String> = []
        var explicitKeepIds: Set<String> = []
        var initialSkippedProtectedSet: Set<String> = []
        for asset in reviewedAssets {
            let verdict = verdictsById[asset.localId]
            let isAnalyzedDoc = verdict?.analyzed == true
                && (verdict?.effectiveCategory == "document" || verdict?.bucket == "document")
            let isProtected = asset.isFavorite
                || asset.isUserAdjusted
                || !asset.canDelete
                || isAnalyzedDoc
            if deleteSet.contains(asset.localId) {
                if isProtected {
                    initialSkippedProtectedSet.insert(asset.localId)
                } else {
                    finalDeleteSet.insert(asset.localId)
                }
            } else {
                explicitKeepIds.insert(asset.localId)
            }
        }

        let policy = request.syncPolicy
        let shouldUploadThumbs = policy == "thumb_only" || policy == "hd_preview" || policy == "inherit"
        let shouldUploadPreviews = policy == "hd_preview" || policy == "inherit"

        let prepareId = UUID().uuidString.lowercased()
        await prepareLedger.beginInProcess(prepareId: prepareId)
        defer {
            Task { await prepareLedger.endInProcess(prepareId: prepareId) }
        }
        var thumbKeyById: [String: String] = [:]
        var previewKeyById: [String: String] = [:]
        var preserveExistingThumbIds: Set<String> = []
        var preserveExistingPreviewIds: Set<String> = []
        var uploadedMedia = 0

        do {
            // Upload R2 previews ONLY for explicitly confirmed keepIds under unique per-attempt nonce keys!
            // Each candidate key MUST persist to `prepareLedger` (fail-closed!) BEFORE calling PUT (P1-2).
            if shouldUploadThumbs {
                let keepAssets = reviewedAssets.filter { explicitKeepIds.contains($0.localId) }
                var idxStart = 0
                while idxStart < keepAssets.count {
                    try Task.checkCancellation()
                    let idxEnd = min(idxStart + 16, keepAssets.count)
                    let slice = Array(keepAssets[idxStart..<idxEnd])
                    idxStart = idxEnd

                    let thumbDataMap = await renderBatch(assets: slice, size: .px512, maxConcurrency: 4, photoLibrary: photoLibrary)
                    for (localPos, data) in thumbDataMap {
                        let asset = slice[localPos]
                        if let data {
                            let key = try await uploadWithUniqueKey(
                                prefix: "thumbs/\(request.dayKey)",
                                data: data,
                                cloudSync: cloudSync,
                                recordAttempt: { candidate in
                                    try await self.prepareLedger.recordKey(
                                        prepareId: prepareId,
                                        key: candidate,
                                        now: self.clock()
                                    )
                                }
                            )
                            thumbKeyById[asset.localId] = key
                            uploadedMedia += 1
                        } else {
                            preserveExistingThumbIds.insert(asset.localId)
                        }
                    }

                    if shouldUploadPreviews {
                        // Render 1024px independently; failure preserves existing HD preview!
                        let previewDataMap = await renderBatch(assets: slice, size: .px1024, maxConcurrency: 4, photoLibrary: photoLibrary)
                        for (localPos, data) in previewDataMap {
                            let asset = slice[localPos]
                            if let data {
                                let key = try await uploadWithUniqueKey(
                                    prefix: "previews/\(request.dayKey)",
                                    data: data,
                                    cloudSync: cloudSync,
                                    recordAttempt: { candidate in
                                        try await self.prepareLedger.recordKey(
                                            prepareId: prepareId,
                                            key: candidate,
                                            now: self.clock()
                                        )
                                    }
                                )
                                previewKeyById[asset.localId] = key
                                uploadedMedia += 1
                            } else {
                                preserveExistingPreviewIds.insert(asset.localId)
                            }
                        }
                    }
                }
            }

            // P1-2: After uploads complete, re-read reviewed assets from PhotoKit so long uploads
            // NEVER stamp stale pre-upload protection metadata with a post-upload `syncedAt`!
            let finalReviewedAssets: [PhotoAssetRecord]
            let metadataSyncedAt: Int64
            if shouldUploadThumbs {
                guard let postLibraryId = photoLibrary.libraryIdentifier(), postLibraryId == libraryId else {
                    throw DayOrganizeError.libraryMismatch(
                        "上传期间本机 Apple Photos 图库发生切换，已中止本次提交并清理临时媒体"
                    )
                }
                metadataSyncedAt = clock()
                let freshFetched = photoLibrary.fetchAssets(byLocalIds: allRequestedIds)
                var freshById: [String: PhotoAssetRecord] = [:]
                for a in freshFetched {
                    freshById[a.localId] = a
                }
                var freshReviewed: [PhotoAssetRecord] = []
                freshReviewed.reserveCapacity(allRequestedIds.count)
                for id in allRequestedIds {
                    guard let asset = freshById[id] else {
                        throw DayOrganizeError.snapshotDrift(
                            "上传期间已审阅的照片 \(id) 在本机相册中已不存在，请刷新当天照片后重试"
                        )
                    }
                    let actualDay = Self.localDayKey(for: asset.creationTs)
                    guard actualDay == request.dayKey else {
                        throw DayOrganizeError.snapshotDrift(
                            "上传期间照片 \(id) 的拍摄日期已变更为 \(actualDay)，请刷新后重试"
                        )
                    }
                    freshReviewed.append(asset)
                }
                freshReviewed.sort { $0.creationTs < $1.creationTs }
                finalReviewedAssets = freshReviewed
            } else {
                finalReviewedAssets = reviewedAssets
                metadataSyncedAt = initialMetadataSyncedAt
            }

            // Recompute final delete & skipped-protected sets using the fresh post-upload snapshot
            // (conservatively keeping anything protected at T+0 OR newly protected by upload end).
            finalDeleteSet = []
            var skippedProtectedIds: [String] = []
            for asset in finalReviewedAssets {
                let verdict = verdictsById[asset.localId]
                let isAnalyzedDoc = verdict?.analyzed == true
                    && (verdict?.effectiveCategory == "document" || verdict?.bucket == "document")
                let isFreshProtected = asset.isFavorite
                    || asset.isUserAdjusted
                    || !asset.canDelete
                    || isAnalyzedDoc
                if deleteSet.contains(asset.localId) {
                    if isFreshProtected || initialSkippedProtectedSet.contains(asset.localId) {
                        skippedProtectedIds.append(asset.localId)
                    } else {
                        finalDeleteSet.insert(asset.localId)
                    }
                }
            }

            let proofIssuedAt = clock()
            let aiTriageAt = request.analyzedAt ?? metadataSyncedAt
            let monthDay = String(request.dayKey.dropFirst(5))

            // ZERO D1 writes during Bridge prepare!
            // Return fresh local seedPhotos stamped with actual metadata capture time (`metadataSyncedAt`),
            // analyzed aiAnalysis, stagedMedia, and a cryptographically signed prepareProof stamped with
            // upload-completion `proofExp` so Worker `/organize-commit` executes ALL D1 writes atomically.
            let seedPhotos: [DayOrganizeSeedPhoto] = finalReviewedAssets.map { asset in
                let photoTzOffset = TimeZone.autoupdatingCurrent.secondsFromGMT(
                    for: Date(timeIntervalSince1970: asset.creationTs)
                )
                return DayOrganizeSeedPhoto(
                    localId: asset.localId,
                    assetHash: Self.sha256Hex(Data(asset.localId.utf8)),
                    filename: asset.filename,
                    uti: nil,
                    origBytes: nil,
                    creationTs: asset.creationTs,
                    captureTzOffset: photoTzOffset,
                    dayKey: request.dayKey,
                    monthDay: monthDay,
                    pixelWidth: max(1, asset.pixelWidth),
                    pixelHeight: max(1, asset.pixelHeight),
                    isLivePhoto: asset.isLivePhoto ? 1 : 0,
                    isScreenshot: asset.isScreenshot ? 1 : 0,
                    isFavorite: asset.isFavorite ? 1 : 0,
                    adjustmentsState: asset.isUserAdjusted ? 1 : 0,
                    burstId: asset.burstId,
                    canDelete: asset.canDelete ? 1 : 0,
                    lat: asset.lat,
                    lng: asset.lng,
                    syncedAt: metadataSyncedAt
                )
            }

            let aiAnalysis: [DayOrganizeAiAnalysisRecord] = finalReviewedAssets.compactMap { asset in
                guard let v = verdictsById[asset.localId], v.analyzed else { return nil }
                let probsData = (try? JSONSerialization.data(withJSONObject: v.categoryProbs, options: [.sortedKeys])) ?? Data("{}".utf8)
                let probsStr = String(data: probsData, encoding: .utf8) ?? "{}"
                return DayOrganizeAiAnalysisRecord(
                    photoId: asset.localId,
                    triageModel: request.triageModel ?? Self.triageModelName,
                    triagePromptVer: Self.triagePromptVer,
                    effectiveCategory: v.effectiveCategory,
                    categoryProbsJson: probsStr,
                    blurProb: v.blurProb,
                    pflawProb: v.pflawProb,
                    qualScore: v.qualScore,
                    triageAt: aiTriageAt
                )
            }

            let stagedMedia: [DayOrganizeStagedMedia] = finalReviewedAssets.compactMap { asset in
                guard explicitKeepIds.contains(asset.localId) else { return nil }
                let preserveThumb = !shouldUploadThumbs || preserveExistingThumbIds.contains(asset.localId)
                let preservePreview = !shouldUploadPreviews || preserveExistingPreviewIds.contains(asset.localId)
                let thumbKey = preserveThumb ? nil : thumbKeyById[asset.localId]
                let previewKey = preservePreview ? nil : previewKeyById[asset.localId]
                return DayOrganizeStagedMedia(
                    photoId: asset.localId,
                    thumbKey: thumbKey,
                    previewKey: previewKey,
                    preserveThumb: preserveThumb,
                    preservePreview: preservePreview
                )
            }

            let proofExp = proofIssuedAt + Self.prepareProofTTLSec
            let proofSig = BridgeAuth.signOrganizePrepareProof(
                prepareId: prepareId,
                deviceId: deviceId,
                libraryId: libraryId,
                dayKey: request.dayKey,
                exp: proofExp,
                stagedMedia: stagedMedia.map {
                    BridgeAuth.OrganizePrepareStagedClaim(
                        photoId: $0.photoId,
                        thumbKey: $0.thumbKey,
                        previewKey: $0.previewKey,
                        preserveThumb: $0.preserveThumb,
                        preservePreview: $0.preservePreview
                    )
                },
                seedPhotos: seedPhotos.map {
                    BridgeAuth.OrganizePrepareSeedPhotoClaim(
                        localId: $0.localId,
                        assetHash: $0.assetHash,
                        dayKey: $0.dayKey,
                        isFavorite: $0.isFavorite,
                        adjustmentsState: $0.adjustmentsState,
                        canDelete: $0.canDelete,
                        syncedAt: $0.syncedAt
                    )
                },
                secret: bridgeSecret
            )
            let prepareProof = DayOrganizePrepareProof(
                prepareId: prepareId,
                deviceId: deviceId,
                libraryId: libraryId,
                exp: proofExp,
                sig: proofSig
            )

            // P1-1 & P1-2: Persist the REAL `proofExp` and transition entry to `.prepared` BEFORE
            // returning to the browser so orphan sweeps strictly respect `proofExp + 60s` even after
            // long uploads!
            try await prepareLedger.markPrepared(prepareId: prepareId, proofExp: proofExp, now: proofIssuedAt)

            let preservedMediaCount = preserveExistingThumbIds.union(preserveExistingPreviewIds).count
            return DayOrganizeCommitResult(
                dayKey: request.dayKey,
                libraryId: libraryId,
                uploadedMedia: uploadedMedia,
                batchesIngested: 0,
                keepCount: explicitKeepIds.count + skippedProtectedIds.count,
                stagedDeleteCount: finalDeleteSet.count,
                preservedExistingMediaCount: preservedMediaCount,
                skippedProtectedIds: skippedProtectedIds,
                stagedMedia: stagedMedia,
                seedPhotos: seedPhotos,
                aiAnalysis: aiAnalysis,
                prepareProof: prepareProof
            )
        } catch {
            // Mark failed prepare for immediate abandon (after releasing in-process guard) and
            // flush on a detached non-cancelled task!
            let cleanupNow = clock()
            let cleanupTask = Task.detached(priority: .utility) { [cloudSync, prepareLedger] in
                await prepareLedger.endInProcess(prepareId: prepareId)
                await prepareLedger.markImmediateAbandon(prepareId: prepareId, now: cleanupNow)
                let entries = await prepareLedger.eligibleForSweep(now: Int64.max, graceSec: 0)
                    .filter { $0.prepareId == prepareId }
                for entry in entries {
                    for attempt in 0..<2 {
                        let ok = await cloudSync.abandonMedia(keys: entry.keys)
                        if ok {
                            await prepareLedger.remove(prepareId: entry.prepareId)
                            return
                        }
                        if attempt == 0 {
                            try? await Task.sleep(nanoseconds: 250_000_000)
                        }
                    }
                }
            }
            await cleanupTask.value
            if let ledgerErr = error as? StagedPrepareLedgerError {
                throw DayOrganizeError.cloudSyncFailed(ledgerErr.localizedDescription)
            }
            throw error
        }
    }

    // MARK: - Private Pipeline Steps

    /// P2-1 & P2-3 & P1-2: Mints a unique per-photo, per-attempt nonce key and persists it to the
    /// fail-closed disk ledger BEFORE executing PUT!
    private func uploadWithUniqueKey(
        prefix: String,
        data: Data,
        cloudSync: CloudIngestTransport,
        recordAttempt: (String) async throws -> Void
    ) async throws -> String {
        let baseHash = String(Self.sha256Hex(data).prefix(12))
        for attempt in 0..<3 {
            let nonce = String(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(12))
            let candidateKey = "\(prefix)/\(baseHash)-\(nonce).jpg"
            // Persist candidate key to disk-backed ledger BEFORE PUT (fail-closed on write error!)
            try await recordAttempt(candidateKey)
            let status = try await cloudSync.uploadMedia(key: candidateKey, data: data, contentType: "image/jpeg")
            if (200..<300).contains(status) {
                return candidateKey
            }
            if status == 409 && attempt < 2 {
                continue
            }
            throw DayOrganizeError.cloudSyncFailed("Media upload failed with HTTP \(status) for \(candidateKey)")
        }
        throw DayOrganizeError.cloudSyncFailed("Exhausted rekey retries for \(prefix)")
    }

    private func renderBatch(
        assets: [PhotoAssetRecord],
        size: BridgeImageSize,
        maxConcurrency: Int,
        photoLibrary: PhotoLibraryPort
    ) async -> [(Int, Data?)] {
        guard !assets.isEmpty else { return [] }
        let limit = max(1, min(maxConcurrency, assets.count))
        return await withTaskGroup(of: (Int, Data?).self) { group in
            var nextIdx = 0
            var results: [(Int, Data?)] = []
            results.reserveCapacity(assets.count)

            func enqueue(_ idx: Int) {
                let localId = assets[idx].localId
                group.addTask {
                    guard !Task.isCancelled else { return (idx, nil) }
                    do {
                        let rendered = try await photoLibrary.renderImage(localId: localId, size: size, allowNetwork: false)
                        return (idx, rendered.data)
                    } catch {
                        return (idx, nil)
                    }
                }
            }

            while nextIdx < limit {
                enqueue(nextIdx)
                nextIdx += 1
            }

            while let item = await group.next() {
                results.append(item)
                if nextIdx < assets.count && !Task.isCancelled {
                    enqueue(nextIdx)
                    nextIdx += 1
                }
            }
            return results
        }
    }

    private struct Stage1PhotoAnswer {
        let category: String
        let categoryProbs: [String: Double]
        let blur: Double
        let pflaw: Double?
        let qual: Double
    }

    private struct Stage1Results {
        var perPhoto: [Int: Stage1PhotoAnswer] = [:]
        var simEdges: [String: Double] = [:]
    }

    private static func isValidUnitProb(_ value: Double?) -> Double? {
        guard let v = value, v.isFinite, v >= 0.0, v <= 1.0 else { return nil }
        return v
    }

    private static func isValidScore(_ value: Double?, maxVal: Double) -> Double? {
        guard let v = value, v.isFinite, v >= 0.0, v <= maxVal else { return nil }
        return v
    }

    private func runStage1Chunk(
        assets: [PhotoAssetRecord],
        slice: [Int],
        jpeg512ByIdx: [Int: Data],
        visionSignals: [Int: VisionPhotoSignal],
        into merged: inout Stage1Results
    ) async throws -> (Int, Int) {
        let catCriteria: [String: String] = [
            "people": "People, family, children, selfies, or portraits (including people at a restaurant/table).",
            "food": "Casual food, dish, meal, or drink check-in where food/drink is the main subject (no person as main subject).",
            "document": "Document, book/printed page, receipt, whiteboard, QR code, medical scan/X-ray, or photo of a screen taken for reference.",
            "screenshot": "Native phone/computer UI screenshot, app screen, or chat/web capture.",
            "scenery_life": "Scenery, architecture, street, travel, pets, objects, or general everyday life scenes.",
            "accidental": "Accidental shutter press, pocket shot, blurry floor/ceiling/wall, blocked lens, or wasted frame with no subject.",
        ]
        let qualCriteria: [String] = [
            "Unusable: severely blurry, accidental shot, or ruined capture.",
            "Poor: noticeably flawed, awkward framing/lighting, or low-value snap.",
            "Acceptable: decent ordinary everyday photo.",
            "Good: clear, well-framed, pleasant photo worth keeping.",
            "Great: sharp, expressive, well-composed highlight keeper.",
        ]

        var inputs: [[String: Any]] = [[
            "type": "text",
            "text": "You are triaging \(slice.count) chronological photos from Apple Photos. Evaluate each question strictly for the referenced Photo ID(s).",
        ]]
        var questions: [String: Any] = [:]
        var pflawAsked: Set<Int> = []
        var simAsked: Set<String> = []
        let sliceSet = Set(slice)

        for (pos, idx) in slice.enumerated() {
            guard let jpeg = jpeg512ByIdx[idx] else { continue }
            let asset = assets[idx]
            let timeLabel = Self.formatTimeHMS(asset.creationTs)
            let flagSuffix = asset.isScreenshot ? " [screenshot_metadata]" : ""
            inputs.append(["type": "text", "text": "\nP\(idx) (\(timeLabel)\(flagSuffix)):"])
            inputs.append([
                "type": "image",
                "data": jpeg.base64EncodedString(),
                "mime_type": "image/jpeg",
                "resolution": "low",
            ])

            questions["cat_\(idx)"] = [
                "type": "choice",
                "instructions": "Primary category of P\(idx)?",
                "criteria": catCriteria,
            ]
            questions["blur_\(idx)"] = [
                "type": "noul",
                "instructions": "Is the main subject of P\(idx) severely blurry, motion-shaken, or badly out of focus (unusable)? Answer No if the subject is sharp and only the background has portrait bokeh.",
            ]
            if (visionSignals[idx]?.faceCount ?? 0) > 0 {
                pflawAsked.insert(idx)
                questions["pflaw_\(idx)"] = [
                    "type": "noul",
                    "instructions": "Does P\(idx) show a main person with an accidental capture flaw—such as eyes accidentally closed mid-blink, noticeable facial motion blur, or face awkwardly blocked/cut off—making it an unflattering reject?",
                ]
            }
            questions["qual_\(idx)"] = [
                "type": "score",
                "instructions": "Standalone photographic quality and keep-worthiness of P\(idx)?",
                "criteria": qualCriteria,
            ]

            if pos > 0 {
                let prevIdx = slice[pos - 1]
                let prevAsset = assets[prevIdx]
                let dt = asset.creationTs - prevAsset.creationTs
                if dt <= 1800 && asset.isScreenshot == prevAsset.isScreenshot {
                    let qkey = "sim_\(prevIdx)_\(idx)"
                    simAsked.insert(qkey)
                    questions[qkey] = [
                        "type": "noul",
                        "instructions": "Are P\(prevIdx) and P\(idx) repeated/near-duplicate shots of the same subject and similar framing where a user would keep only the best one? Answer No for different pages of a document/book, a wide shot vs tight close-up, or clearly distinct actions/moments.",
                    ]
                }

                if let dists = visionSignals[idx]?.pairwiseDistances {
                    let skips = dists
                        .filter { j, dist in
                            sliceSet.contains(j)
                                && j < prevIdx
                                && dist <= 0.58
                                && assets[j].isScreenshot == asset.isScreenshot
                                && (asset.creationTs - assets[j].creationTs) <= 600
                        }
                        .sorted { $0.value < $1.value }
                        .prefix(2)
                    for (j, _) in skips {
                        let qkey = "sim_\(j)_\(idx)"
                        if questions[qkey] == nil {
                            simAsked.insert(qkey)
                            questions[qkey] = [
                                "type": "noul",
                                "instructions": "Are P\(j) and P\(idx) repeated/near-duplicate shots of the same subject and similar framing where a user would keep only the best one? Answer No for different pages of a document/book, a wide shot vs tight close-up, or clearly distinct actions/moments.",
                            ]
                        }
                    }
                }
            }
        }

        let payload: [String: Any] = [
            "model": Self.triageModelName,
            "input": inputs,
            "questions": questions,
        ]
        let body = try JSONSerialization.data(withJSONObject: payload, options: [])
        let respData = try await decision2.evaluate(requestBody: body)
        guard let root = try? JSONSerialization.jsonObject(with: respData) as? [String: Any],
              let answers = root["answers"] as? [String: [String: Any]]
        else {
            throw DayOrganizeError.aiServiceFailed("Decision 2 Stage 1 响应缺少 answers 字段")
        }

        // P2-4 & P2-6: Strictly validate EVERY sent Stage 1 question (including pflaw when asked!);
        // missing/invalid answers leave `merged.perPhoto[idx]` unset (`analyzed = false`, safe keep).
        var incompleteCount = 0
        for idx in slice where merged.perPhoto[idx] == nil {
            guard let catObj = answers["cat_\(idx)"],
                  let cat = catObj["choice"] as? String,
                  Self.validCategories.contains(cat),
                  let rawProbs = catObj["probabilities"] as? [String: Double],
                  !rawProbs.isEmpty,
                  rawProbs.values.allSatisfy({ $0.isFinite && $0 >= 0.0 && $0 <= 1.0 }),
                  let blur = Self.isValidUnitProb(answers["blur_\(idx)"]?["noul"] as? Double),
                  let qual = Self.isValidScore(answers["qual_\(idx)"]?["score"] as? Double, maxVal: 4.0)
            else {
                incompleteCount += 1
                continue
            }
            let pflaw = Self.isValidUnitProb(answers["pflaw_\(idx)"]?["noul"] as? Double)
            if pflawAsked.contains(idx) && pflaw == nil {
                incompleteCount += 1
                continue
            }
            merged.perPhoto[idx] = Stage1PhotoAnswer(
                category: cat,
                categoryProbs: rawProbs,
                blur: blur,
                pflaw: pflaw,
                qual: qual
            )
        }

        // P1-4: Verify EVERY asked `sim_*` question returned a valid probability in [0, 1];
        // missing or invalid similarity edges MUST set clustersComplete = false!
        var simIncompleteCount = 0
        for qkey in simAsked {
            if let prob = Self.isValidUnitProb(answers[qkey]?["noul"] as? Double) {
                merged.simEdges[qkey] = max(merged.simEdges[qkey] ?? 0.0, prob)
            } else {
                simIncompleteCount += 1
            }
        }

        return (incompleteCount, simIncompleteCount)
    }

    private func buildHybridClusters(
        assets: [PhotoAssetRecord],
        analyzableIndices: [Int],
        stage1Answers: Stage1Results,
        visionSignals: [Int: VisionPhotoSignal]
    ) -> [[Int]] {
        let validAnalyzed = analyzableIndices.filter { stage1Answers.perPhoto[$0] != nil }
        var parent = Array(0..<assets.count)
        func find(_ x: Int) -> Int {
            var cur = x
            while parent[cur] != cur {
                parent[cur] = parent[parent[cur]]
                cur = parent[cur]
            }
            return cur
        }
        func union(_ a: Int, _ b: Int) {
            let ra = find(a)
            let rb = find(b)
            if ra != rb { parent[rb] = ra }
        }

        var byBurst: [String: [Int]] = [:]
        for idx in validAnalyzed {
            if let bid = assets[idx].burstId, !bid.isEmpty {
                byBurst[bid, default: []].append(idx)
            }
        }
        for idxs in byBurst.values where idxs.count >= 2 {
            for j in idxs.dropFirst() {
                union(idxs[0], j)
            }
        }

        for (key, d2Sim) in stage1Answers.simEdges {
            let parts = key.split(separator: "_")
            guard parts.count == 3, let a = Int(parts[1]), let b = Int(parts[2]),
                  a >= 0, b >= 0, a < assets.count, b < assets.count,
                  stage1Answers.perPhoto[a] != nil, stage1Answers.perPhoto[b] != nil
            else {
                continue
            }
            if assets[a].isScreenshot || assets[b].isScreenshot { continue }
            let docA = stage1Answers.perPhoto[a]?.categoryProbs["document"] ?? 0.0
            let docB = stage1Answers.perPhoto[b]?.categoryProbs["document"] ?? 0.0
            if docA >= 0.50 || docB >= 0.50 { continue }

            let blurA = stage1Answers.perPhoto[a]?.blur ?? 0.0
            let blurB = stage1Answers.perPhoto[b]?.blur ?? 0.0
            let lo = min(a, b)
            let hi = max(a, b)
            let fpDist = visionSignals[hi]?.pairwiseDistances[lo]

            let linked: Bool
            if d2Sim >= 0.80 && (blurA >= 0.60 || blurB >= 0.60) {
                linked = true
            } else if let fpDist {
                linked = d2Sim >= 0.55 && fpDist <= 0.65
            } else {
                linked = d2Sim >= 0.80
            }
            if linked { union(a, b) }
        }

        var groups: [Int: [Int]] = [:]
        for idx in validAnalyzed {
            groups[find(idx), default: []].append(idx)
        }
        var result: [[Int]] = []
        for members in groups.values.map({ $0.sorted() }).sorted(by: { $0[0] < $1[0] }) where members.count >= 2 {
            var start = 0
            while start < members.count {
                let end = min(start + 10, members.count)
                let slice = Array(members[start..<end])
                if slice.count >= 2 {
                    result.append(slice)
                }
                start = end
            }
        }
        return result
    }

    private struct ClusterMemberDecision {
        let clusterId: String
        let role: String
        let recommendedAction: String
        let reason: String
        let isIncomplete: Bool
        let rankScore: Double?
        let choiceProb: Double?
        let sharpScore: Double?
        let exprScore: Double?
        let redundantProb: Double?
    }

    private func runStage2(
        dayKey: String,
        libTag: String,
        assets: [PhotoAssetRecord],
        clustersIndices: [[Int]],
        stage1Answers: Stage1Results,
        photoLibrary: PhotoLibraryPort
    ) async throws -> ([DayOrganizeClusterDraft], [Int: ClusterMemberDecision], Bool, [String]) {
        var clusterDrafts: [DayOrganizeClusterDraft] = []
        var rolesByIdx: [Int: ClusterMemberDecision] = [:]
        var warnings: [String] = []
        var allClustersComplete = true

        for (ci, idxs) in clustersIndices.enumerated() {
            try Task.checkCancellation()
            let clusterId = "\(dayKey)-\(libTag)-c\(ci + 1)"
            let groupAssets = idxs.map { assets[$0] }
            let isPeopleGroup = idxs.contains {
                (stage1Answers.perPhoto[$0]?.category == "people")
                    || ((stage1Answers.perPhoto[$0]?.pflaw ?? 0) > 0)
            }

            let rendered1024 = await renderBatch(assets: groupAssets, size: .px1024, maxConcurrency: 4, photoLibrary: photoLibrary)
            var mediumByPos: [Int: Data] = [:]
            for (pos, data) in rendered1024 {
                if let data {
                    mediumByPos[pos] = data
                } else if let fb = try? await photoLibrary.renderImage(localId: groupAssets[pos].localId, size: .px512, allowNetwork: false) {
                    mediumByPos[pos] = fb.data
                }
            }

            // P1-2: If ANY member in this cluster cannot be rendered (or <2 readable), mark
            // `allClustersComplete = false` so existing cloud clusters are NOT reconciled away!
            if mediumByPos.count < idxs.count || mediumByPos.count < 2 {
                allClustersComplete = false
                warnings.append("连拍组 #\(ci + 1) 有照片缺少本地缓存，已全部默认保留待人工复核。")
                for idx in idxs {
                    let asset = assets[idx]
                    let isProtected = asset.isFavorite || asset.isUserAdjusted || !asset.canDelete
                    rolesByIdx[idx] = ClusterMemberDecision(
                        clusterId: clusterId,
                        role: isProtected ? "protected" : "burst_incomplete_review",
                        recommendedAction: isProtected ? "protected" : "keep",
                        reason: isProtected ? "已收藏或已编辑，自动受保护" : "连拍组部分照片暂缺本地缓存，默认保留待人工复核",
                        isIncomplete: true,
                        rankScore: nil,
                        choiceProb: nil,
                        sharpScore: nil,
                        exprScore: nil,
                        redundantProb: nil
                    )
                }
                continue
            }

            var inputs: [[String: Any]] = [[
                "type": "text",
                "text": "Compare these \(idxs.count) similar/burst photos from the same shooting moment to pick the best keeper(s). Evaluate eye openness, facial expression naturalness, subject sharpness, framing, and lighting.",
            ]]
            var questions: [String: Any] = [:]
            var choiceCriteria: [String: String] = [:]
            var validCandidateCids: Set<String> = []

            for (pos, idx) in idxs.enumerated() {
                guard let imgData = mediumByPos[pos] else { continue }
                let cid = "c\(pos)"
                validCandidateCids.insert(cid)
                let timeLabel = Self.formatTimeHMS(assets[idx].creationTs)
                inputs.append(["type": "text", "text": "\nCandidate \(cid) (taken \(timeLabel)):"])
                inputs.append([
                    "type": "image",
                    "data": imgData.base64EncodedString(),
                    "mime_type": "image/jpeg",
                    "resolution": "medium",
                ])
                choiceCriteria[cid] = "Candidate \(cid) is the single best overall keeper in this group."
                questions["rank_\(cid)"] = [
                    "type": "score",
                    "instructions": "Rate Candidate \(cid) relative to the other candidates in this group.",
                    "criteria": [
                        "Clearly worst / reject (blurry, accidental blink, or awkward).",
                        "Inferior duplicate compared to peers.",
                        "Decent backup, slightly weaker than the best.",
                        "Strong keeper candidate.",
                        "Clearly the standout best shot in the group.",
                    ],
                ]
                questions["sharp_\(cid)"] = [
                    "type": "score",
                    "instructions": "Main subject sharpness and focus of Candidate \(cid)?",
                    "criteria": [
                        "Blurry or out of focus.",
                        "Slightly soft.",
                        "Crisp and in sharp focus.",
                    ],
                ]
                questions["redundant_\(cid)"] = [
                    "type": "noul",
                    "instructions": "Is Candidate \(cid) essentially a redundant near-identical take of a better photo in this group (rather than capturing a distinct pose, angle, or expression worth keeping alongside it)?",
                ]
                if isPeopleGroup {
                    questions["expr_\(cid)"] = [
                        "type": "score",
                        "instructions": "Facial expression and eyes of main subject(s) in Candidate \(cid)?",
                        "criteria": [
                            "Flawed: eyes accidentally closed mid-blink, motion blur, or face obscured.",
                            "Neutral or okay expression.",
                            "Natural, clear, engaging expression with open eyes.",
                        ],
                    ]
                }
            }

            questions["best_keeper"] = [
                "type": "choice",
                "instructions": "Which single candidate is the best overall photo to keep?",
                "criteria": choiceCriteria,
            ]
            questions["distinct_multi"] = [
                "type": "noul",
                "instructions": "Do these candidates include at least two meaningfully distinct poses, framing, or moments worth keeping more than one photo?",
            ]

            let payload: [String: Any] = [
                "model": Self.triageModelName,
                "input": inputs,
                "questions": questions,
            ]
            let body = try JSONSerialization.data(withJSONObject: payload, options: [])
            let respData = try await decision2.evaluate(requestBody: body)
            guard let root = try? JSONSerialization.jsonObject(with: respData) as? [String: Any],
                  let ans = root["answers"] as? [String: [String: Any]]
            else {
                throw DayOrganizeError.aiServiceFailed("Decision 2 Stage 2 响应缺少 answers 字段")
            }

            // P1-2 & P2-6: Strictly validate best_keeper, full candidate probability coverage,
            // distinct_multi, and EVERY sent per-member question (including expr_* for people)!
            let bk = ans["best_keeper"]
            let bestCid = bk?["choice"] as? String
            let winnerConf = Self.isValidUnitProb(bk?["confidence"] as? Double)
            let choiceProbs = bk?["probabilities"] as? [String: Double]
            let distinctMulti = Self.isValidUnitProb(ans["distinct_multi"]?["noul"] as? Double)
            let allChoiceProbsValid = choiceProbs.map { probs in
                validCandidateCids.allSatisfy { Self.isValidUnitProb(probs[$0]) != nil }
            } ?? false

            let validBestPos: Int? = bestCid.flatMap { cid -> Int? in
                guard validCandidateCids.contains(cid), let pos = Int(cid.dropFirst()), pos >= 0, pos < idxs.count else {
                    return nil
                }
                return pos
            }

            guard let winnerPos = validBestPos,
                  let winnerConf,
                  let choiceProbs,
                  allChoiceProbsValid,
                  let distinctMulti
            else {
                allClustersComplete = false
                warnings.append("连拍组 #\(ci + 1) 的模型对比返回不完整，已全部默认保留待人工审阅。")
                for idx in idxs {
                    let asset = assets[idx]
                    let isProtected = asset.isFavorite || asset.isUserAdjusted || !asset.canDelete
                    rolesByIdx[idx] = ClusterMemberDecision(
                        clusterId: clusterId,
                        role: isProtected ? "protected" : "burst_incomplete_review",
                        recommendedAction: isProtected ? "protected" : "keep",
                        reason: isProtected ? "已收藏或已编辑，自动受保护" : "连拍模型返回不完整，默认保留待人工复核",
                        isIncomplete: true,
                        rankScore: nil,
                        choiceProb: nil,
                        sharpScore: nil,
                        exprScore: nil,
                        redundantProb: nil
                    )
                }
                continue
            }

            let winnerIdx = idxs[winnerPos]

            struct MemberMetric {
                let idx: Int
                let complete: Bool
                let choiceProb: Double?
                let rankScore: Double?
                let sharpScore: Double?
                let exprScore: Double?
                let redundantProb: Double?
            }
            var metrics: [MemberMetric] = []
            for (pos, idx) in idxs.enumerated() {
                let cid = "c\(pos)"
                let cProb = Self.isValidUnitProb(choiceProbs[cid])
                let rScore = Self.isValidScore(ans["rank_\(cid)"]?["score"] as? Double, maxVal: 4.0)
                let sScore = Self.isValidScore(ans["sharp_\(cid)"]?["score"] as? Double, maxVal: 2.0)
                let eScore = Self.isValidScore(ans["expr_\(cid)"]?["score"] as? Double, maxVal: 2.0)
                let redProb = Self.isValidUnitProb(ans["redundant_\(cid)"]?["noul"] as? Double)
                let exprOk = !isPeopleGroup || eScore != nil
                let complete = cProb != nil && rScore != nil && sScore != nil && redProb != nil && exprOk
                metrics.append(MemberMetric(
                    idx: idx,
                    complete: complete,
                    choiceProb: cProb,
                    rankScore: rScore,
                    sharpScore: sScore,
                    exprScore: eScore,
                    redundantProb: redProb
                ))
            }
            if metrics.contains(where: { !$0.complete }) {
                allClustersComplete = false
                warnings.append("连拍组 #\(ci + 1) 有成员缺少关键模型评分（如表情/清晰度），对应照片已默认保留待人工复核。")
            }
            let topRank = metrics.compactMap(\.rankScore).max() ?? 3.0
            var recommendedKeepCount = 0

            for m in metrics {
                let asset = assets[m.idx]
                let s1 = stage1Answers.perPhoto[m.idx]
                let blurP = s1?.blur ?? 0.0
                let pflawP = s1?.pflaw ?? 0.0
                let isProtected = asset.isFavorite || asset.isUserAdjusted || !asset.canDelete

                let role: String
                let action: String
                let reason: String

                if !m.complete {
                    role = isProtected ? "protected" : "burst_incomplete_review"
                    action = isProtected ? "protected" : "keep"
                    reason = isProtected ? "已收藏或已编辑，自动受保护" : "该张连拍关键评分返回不完整，默认保留待人工复核"
                } else if m.idx == winnerIdx {
                    role = "burst_best"
                    action = isProtected ? "protected" : "keep"
                    reason = String(format: "连拍组最佳（置信度 %.0f%% · 评分 %.1f/4）", (m.choiceProb ?? 0) * 100, m.rankScore ?? 0)
                } else if isProtected {
                    role = "protected"
                    action = "protected"
                    reason = "已收藏或已编辑，自动受保护"
                } else if blurP >= 0.70 || (m.rankScore ?? 4.0) <= 0.90 {
                    role = "burst_reject_high"
                    action = "delete"
                    if blurP >= 0.65 {
                        reason = String(format: "连拍组内明显模糊（模糊度 %.0f%%）", blurP * 100)
                    } else if pflawP >= 0.65 {
                        reason = String(format: "连拍人像闭眼/表情瑕疵（%.0f%%）", pflawP * 100)
                    } else {
                        reason = String(format: "连拍组内明显劣片（评分 %.1f/4）", m.rankScore ?? 0)
                    }
                } else if (m.rankScore ?? 0) >= 2.50 && blurP < 0.45 && (m.redundantProb ?? 1.0) < 0.50 {
                    role = "burst_distinct_alt"
                    action = "keep"
                    reason = String(format: "与最佳视角/表情互补（差异显著 · 评分 %.1f/4），建议一并保留", m.rankScore ?? 0)
                } else if (m.redundantProb ?? 0) >= 0.65 || (topRank - (m.rankScore ?? topRank)) >= 0.70 || winnerConf >= 0.75 {
                    role = "burst_dup_high"
                    action = "delete"
                    reason = String(format: "连拍高度重复（冗余度 %.0f%%），已有更佳版本", (m.redundantProb ?? 0) * 100)
                } else {
                    role = "burst_dup_review"
                    action = "delete"
                    reason = String(format: "与组内最佳接近（评分 %.1f vs %.1f），建议清理冗余（可点选勾回）", m.rankScore ?? 0, topRank)
                }

                if action != "delete" {
                    recommendedKeepCount += 1
                }
                rolesByIdx[m.idx] = ClusterMemberDecision(
                    clusterId: clusterId,
                    role: role,
                    recommendedAction: action,
                    reason: reason,
                    isIncomplete: !m.complete,
                    rankScore: m.rankScore,
                    choiceProb: m.choiceProb,
                    sharpScore: m.sharpScore,
                    exprScore: m.exprScore,
                    redundantProb: m.redundantProb
                )
            }

            let isSystemBurst = groupAssets.allSatisfy { $0.burstId != nil && $0.burstId == groupAssets.first?.burstId }
            let startTs = groupAssets.map(\.creationTs).min() ?? 0
            let endTs = groupAssets.map(\.creationTs).max() ?? startTs
            clusterDrafts.append(DayOrganizeClusterDraft(
                id: clusterId,
                kind: isSystemBurst ? "system_burst" : "manual_burst",
                startTs: startTs,
                spanSec: max(0, endTs - startTs),
                photoIds: groupAssets.map(\.localId),
                winnerPhotoId: assets[winnerIdx].localId,
                winnerConfidence: winnerConf,
                distinctMulti: distinctMulti,
                recommendedKeepCount: max(1, recommendedKeepCount),
                stage2Model: Self.triageModelName
            ))
        }

        return (clusterDrafts, rolesByIdx, allClustersComplete, warnings)
    }

    private func buildVerdicts(
        assets: [PhotoAssetRecord],
        stage1Answers: Stage1Results,
        clusterRolesByIndex: [Int: ClusterMemberDecision],
        unreadableIndices: Set<Int>
    ) -> [DayOrganizePhotoVerdict] {
        return assets.enumerated().map { idx, asset in
            let isHardProtected = asset.isFavorite || asset.isUserAdjusted || !asset.canDelete
            guard !unreadableIndices.contains(idx), let s1 = stage1Answers.perPhoto[idx] else {
                let isUnreadable = unreadableIndices.contains(idx)
                return DayOrganizePhotoVerdict(
                    localId: asset.localId,
                    analyzed: false,
                    recommendedAction: isHardProtected ? "protected" : "keep",
                    bucket: asset.isScreenshot ? "screenshot" : "keep",
                    effectiveCategory: asset.isScreenshot ? "screenshot" : "scenery_life",
                    reason: isHardProtected
                        ? "受保护照片（未执行视觉质检）"
                        : (isUnreadable ? "仅存 iCloud 暂跳过质检，默认保留" : "模型返回不完整，默认保留待人工复核"),
                    clusterId: nil,
                    clusterRole: nil,
                    blurProb: 0,
                    pflawProb: nil,
                    qualScore: 2.5,
                    categoryProbs: [:]
                )
            }

            let effectiveCat = asset.isScreenshot ? "screenshot" : s1.category
            let docProb = s1.categoryProbs["document"] ?? 0.0
            let foodProb = s1.categoryProbs["food"] ?? 0.0
            let accProb = s1.categoryProbs["accidental"] ?? 0.0
            let pflaw = s1.pflaw

            if let c = clusterRolesByIndex[idx] {
                return DayOrganizePhotoVerdict(
                    localId: asset.localId,
                    analyzed: !c.isIncomplete,
                    recommendedAction: c.recommendedAction,
                    bucket: "burst",
                    effectiveCategory: effectiveCat,
                    reason: c.reason,
                    clusterId: c.clusterId,
                    clusterRole: c.role,
                    blurProb: s1.blur,
                    pflawProb: pflaw,
                    qualScore: s1.qual,
                    categoryProbs: s1.categoryProbs,
                    stage2Rank: c.rankScore,
                    stage2ChoiceProb: c.choiceProb,
                    stage2Sharp: c.sharpScore,
                    stage2Expr: c.exprScore,
                    stage2RedundantProb: c.redundantProb
                )
            }

            if effectiveCat == "document" || docProb >= 0.65 {
                return DayOrganizePhotoVerdict(
                    localId: asset.localId,
                    analyzed: true,
                    recommendedAction: "protected",
                    bucket: "document",
                    effectiveCategory: "document",
                    reason: String(format: "文档/票据/资料（置信度 %.0f%%），默认保护防误删", max(docProb, 0.65) * 100),
                    clusterId: nil,
                    clusterRole: nil,
                    blurProb: s1.blur,
                    pflawProb: pflaw,
                    qualScore: s1.qual,
                    categoryProbs: s1.categoryProbs
                )
            }

            if isHardProtected {
                let protectLabel = asset.isFavorite ? "已收藏照片，受保护" : (asset.isUserAdjusted ? "已手动编辑，受保护" : "系统受保护资源")
                return DayOrganizePhotoVerdict(
                    localId: asset.localId,
                    analyzed: true,
                    recommendedAction: "protected",
                    bucket: effectiveCat == "screenshot" ? "screenshot" : (foodProb >= 0.70 ? "food" : "keep"),
                    effectiveCategory: effectiveCat,
                    reason: protectLabel,
                    clusterId: nil,
                    clusterRole: nil,
                    blurProb: s1.blur,
                    pflawProb: pflaw,
                    qualScore: s1.qual,
                    categoryProbs: s1.categoryProbs
                )
            }

            if s1.blur >= 0.70 {
                return DayOrganizePhotoVerdict(
                    localId: asset.localId,
                    analyzed: true,
                    recommendedAction: "delete",
                    bucket: "flawed",
                    effectiveCategory: effectiveCat,
                    reason: String(format: "主体严重模糊或手抖拖影（模糊度 %.0f%%）", s1.blur * 100),
                    clusterId: nil,
                    clusterRole: nil,
                    blurProb: s1.blur,
                    pflawProb: pflaw,
                    qualScore: s1.qual,
                    categoryProbs: s1.categoryProbs
                )
            }

            if effectiveCat == "accidental" || accProb >= 0.70 {
                return DayOrganizePhotoVerdict(
                    localId: asset.localId,
                    analyzed: true,
                    recommendedAction: "delete",
                    bucket: "flawed",
                    effectiveCategory: "accidental",
                    reason: String(format: "疑似误触快门或无明确主体（%.0f%%）", max(accProb, 0.70) * 100),
                    clusterId: nil,
                    clusterRole: nil,
                    blurProb: s1.blur,
                    pflawProb: pflaw,
                    qualScore: s1.qual,
                    categoryProbs: s1.categoryProbs
                )
            }

            if let pf = pflaw, pf >= 0.70 && s1.qual < 2.2 {
                return DayOrganizePhotoVerdict(
                    localId: asset.localId,
                    analyzed: true,
                    recommendedAction: "delete",
                    bucket: "flawed",
                    effectiveCategory: effectiveCat,
                    reason: String(format: "人像明显闭眼或面部遮挡瑕疵（%.0f%%）", pf * 100),
                    clusterId: nil,
                    clusterRole: nil,
                    blurProb: s1.blur,
                    pflawProb: pflaw,
                    qualScore: s1.qual,
                    categoryProbs: s1.categoryProbs
                )
            }

            if effectiveCat == "screenshot" {
                return DayOrganizePhotoVerdict(
                    localId: asset.localId,
                    analyzed: true,
                    recommendedAction: "keep",
                    bucket: "screenshot",
                    effectiveCategory: "screenshot",
                    reason: "系统截屏，已归类保留（可按需单点标删）",
                    clusterId: nil,
                    clusterRole: nil,
                    blurProb: s1.blur,
                    pflawProb: pflaw,
                    qualScore: s1.qual,
                    categoryProbs: s1.categoryProbs
                )
            }

            if effectiveCat == "food" || foodProb >= 0.70 {
                return DayOrganizePhotoVerdict(
                    localId: asset.localId,
                    analyzed: true,
                    recommendedAction: "keep",
                    bucket: "food",
                    effectiveCategory: "food",
                    reason: "菜品打卡记录，默认保留",
                    clusterId: nil,
                    clusterRole: nil,
                    blurProb: s1.blur,
                    pflawProb: pflaw,
                    qualScore: s1.qual,
                    categoryProbs: s1.categoryProbs
                )
            }

            return DayOrganizePhotoVerdict(
                localId: asset.localId,
                analyzed: true,
                recommendedAction: "keep",
                bucket: "keep",
                effectiveCategory: effectiveCat,
                reason: String(format: "清晰度与构图良好（质量 %.1f/4），建议保留", s1.qual),
                clusterId: nil,
                clusterRole: nil,
                blurProb: s1.blur,
                pflawProb: pflaw,
                qualScore: s1.qual,
                categoryProbs: s1.categoryProbs
            )
        }
    }

    private func generateStoryAndScenes(
        dayKey: String,
        libTag: String,
        storyModel: String,
        assets: [PhotoAssetRecord],
        verdicts: [DayOrganizePhotoVerdict],
        jpeg512ByIdx: [Int: Data],
        dayContext: DayContextInfo
    ) async -> (DayOrganizeStoryDraft, [DayOrganizeSceneDraft], Bool, String?) {
        let candidateIndices = (0..<assets.count).filter { jpeg512ByIdx[$0] != nil }
        let preferredIndices = candidateIndices.filter { verdicts[$0].recommendedAction != "delete" }
        let pool = preferredIndices.isEmpty ? candidateIndices : preferredIndices
        let sampledIndices = Self.evenlySample(pool, maxCount: 24)

        let sysPrompt = """
        你是 macOS 相册回忆整理助手。用户将给你同一天按时间排序的代表照片缩略图、初步质检信号，以及经过核验的当天背景事实（GPS 逆地理地点、天气、日出日落、农历/节气/节日）。
        请完成以下任务，严格忠于画面与已提供的背景事实，绝不编造未提供的人物关系或地名：
        1) 写一个简短自然的中文当日标题 day_title（6-18字）；
        2) 用平实温暖的中文写一段 2-4 句的当日故事 day_story，可自然融入已提供的地点、天气、节气或节日背景；
        3) 概括活动关键词 key_activities（2-4个词）与氛围标签 mood_tags（1-3个词），以及简短地点概括 place_summary（优先使用已提供的 GPS 解析地点，无 GPS 且画面无法明确判断时填 null）；
        4) 挑出最值得作为当日精选的 1-6 张照片编号 highlight_indices（如 ["P0","P4"]）；
        5) 按时间与场景把这一天分成 1-5 个自然章节 scenes，每章给出 title、time_range（HH:MM-HH:MM）、photo_indices（覆盖当日照片编号）、summary（1-2句）和 decision_tip（1句整理提示）。
        严格输出合法 JSON 对象（不要 markdown 代码块，不要多余解释），格式：
        {"day_title":"...","day_story":"...","place_summary":null,"key_activities":["..."],"mood_tags":["..."],"highlight_indices":["P0"],"scenes":[{"title":"...","time_range":"10:00-11:30","photo_indices":["P0"],"summary":"...","decision_tip":"..."}]}
        """

        let contextBrief = dayContext.promptSummary()
        var userParts: [[String: Any]] = [[
            "type": "text",
            "text": "已核验的当天背景：\n\(contextBrief)\n\n以下是 \(dayKey) 共 \(assets.count) 张照片中的 \(sampledIndices.count) 张按时间升序代表帧（其余帧已做质检汇总）：",
        ]]
        for idx in sampledIndices {
            guard let jpeg = jpeg512ByIdx[idx] else { continue }
            let asset = assets[idx]
            let v = verdicts[idx]
            let tzOffset = dayContext.photoTimeZones[asset.localId] ?? asset.captureTzOffset
            let timeStr = DayContextMath.formatTimeHMS(unixTs: asset.creationTs, tzOffsetSec: tzOffset)
            var hint = "cat=\(v.effectiveCategory), rec=\(v.recommendedAction)"
            if let cid = v.clusterId { hint += ", burst=\(cid)" }
            if v.blurProb >= 0.5 { hint += String(format: ", blur=%.0f%%", v.blurProb * 100) }
            if let resolvedPlace = dayContext.photoPlaces[asset.localId] {
                hint += ", place=\(resolvedPlace)"
            } else if let lat = asset.lat, let lng = asset.lng {
                hint += String(format: ", gps=%.3f,%.3f", lat, lng)
            }
            userParts.append(["type": "text", "text": "\n[P\(idx) | \(timeStr) | \(hint)]"])
            userParts.append([
                "type": "image_url",
                "image_url": [
                    "url": "data:image/jpeg;base64,\(jpeg.base64EncodedString())",
                    "detail": "low",
                ],
            ])
        }

        let reasoningEffort = storyModel == "auto/gpt-6-luna" ? "none" : "low"
        var payload: [String: Any] = [
            "model": storyModel,
            "temperature": 0,
            "reasoning_effort": reasoningEffort,
            "messages": [
                ["role": "system", "content": sysPrompt],
                ["role": "user", "content": userParts],
            ],
        ]

        do {
            var rawResp: Data
            do {
                rawResp = try await magpie.complete(requestBody: try JSONSerialization.data(withJSONObject: payload))
            } catch {
                payload.removeValue(forKey: "reasoning_effort")
                rawResp = try await magpie.complete(requestBody: try JSONSerialization.data(withJSONObject: payload))
            }
            guard let root = try? JSONSerialization.jsonObject(with: rawResp) as? [String: Any],
                  let choices = root["choices"] as? [[String: Any]],
                  let message = choices.first?["message"] as? [String: Any],
                  let content = message["content"] as? String
            else {
                throw DayOrganizeError.aiServiceFailed("Magpie 响应缺少 choices.message.content")
            }

            let cleaned = Self.stripCodeFences(content)
            guard let jsonData = cleaned.data(using: .utf8),
                  let parsed = try? JSONSerialization.jsonObject(with: jsonData) as? [String: Any]
            else {
                throw DayOrganizeError.aiServiceFailed("Magpie 故事输出非合法 JSON")
            }

            let title = (parsed["day_title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let body = (parsed["day_story"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let place = (parsed["place_summary"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let activities = (parsed["key_activities"] as? [String])?.filter { !$0.isEmpty } ?? []
            let moods = (parsed["mood_tags"] as? [String])?.filter { !$0.isEmpty } ?? []
            let rawHighlights = parsed["highlight_indices"] as? [String] ?? []
            let highlightIds = Self.resolvePhotoTokens(rawHighlights, assets: assets)
            let fallbackHighlights = verdicts.filter { $0.recommendedAction != "delete" }.prefix(6).map(\.localId)

            let rawScenes = parsed["scenes"] as? [[String: Any]] ?? []
            let expectedSampledIds = Set(sampledIndices.map { assets[$0].localId })
            let (mappedScenes, scenesFullyComplete) = buildSceneDrafts(
                dayKey: dayKey,
                libTag: libTag,
                rawScenes: rawScenes,
                assets: assets,
                verdicts: verdicts,
                expectedSampledIds: expectedSampledIds,
                photoPlaces: dayContext.photoPlaces,
                photoTimeZones: dayContext.photoTimeZones
            )

            let resolvedPlaceSummary = (place?.isEmpty == false ? place : nil) ?? dayContext.placeSummary
            let story = DayOrganizeStoryDraft(
                title: (title?.isEmpty == false ? title! : "\(dayKey) 的生活记录"),
                body: (body?.isEmpty == false ? body! : Self.fallbackStoryBody(dayKey: dayKey, count: assets.count)),
                placeSummary: resolvedPlaceSummary,
                keyActivities: Array(activities.prefix(6)),
                moodTags: Array(moods.prefix(4)),
                highlightIds: highlightIds.isEmpty ? Array(fallbackHighlights) : highlightIds,
                model: storyModel,
                tier: storyModel == "auto/gemini-4-neon" ? "deep" : "standard"
            )
            return (story, mappedScenes, scenesFullyComplete, nil)
        } catch {
            let fallbackHighlights = verdicts.filter { $0.recommendedAction != "delete" }.prefix(6).map(\.localId)
            let fallbackStory = DayOrganizeStoryDraft(
                title: "\(dayKey) 的照片记录",
                body: Self.fallbackStoryBody(dayKey: dayKey, count: assets.count),
                placeSummary: dayContext.placeSummary,
                keyActivities: [],
                moodTags: [],
                highlightIds: Array(fallbackHighlights),
                model: storyModel,
                tier: "standard"
            )
            let fallbackScenes = buildDefaultSingleScene(
                dayKey: dayKey,
                libTag: libTag,
                assets: assets,
                photoPlaces: dayContext.photoPlaces,
                photoTimeZones: dayContext.photoTimeZones
            )
            return (fallbackStory, fallbackScenes, false, "本机故事模型暂时不可用（\(error.localizedDescription)），已保留 Decision 2 精准筛选结果并提供可编辑默认文案。")
        }
    }

    private func buildSceneDrafts(
        dayKey: String,
        libTag: String,
        rawScenes: [[String: Any]],
        assets: [PhotoAssetRecord],
        verdicts: [DayOrganizePhotoVerdict],
        expectedSampledIds: Set<String>,
        photoPlaces: [String: String],
        photoTimeZones: [String: Int]
    ) -> ([DayOrganizeSceneDraft], Bool) {
        struct MutableScene {
            let id: String
            let seqIndex: Int
            let title: String
            let summary: String
            let decisionTip: String?
            var photoIds: [String]
            let anchorStartTs: Double
            let anchorEndTs: Double
        }

        let assetById = Dictionary(uniqueKeysWithValues: assets.map { ($0.localId, $0) })
        let verdictById = Dictionary(uniqueKeysWithValues: verdicts.map { ($0.localId, $0) })
        var working: [MutableScene] = []
        var assigned: Set<String> = []
        var hadInvalidOrDropped = false

        for (seq, raw) in rawScenes.enumerated() {
            let tokens = raw["photo_indices"] as? [String] ?? raw["photo_ids"] as? [String] ?? []
            let (resolvedAll, invalidTokenCount) = Self.resolvePhotoTokensChecked(tokens, assets: assets)
            if invalidTokenCount > 0 {
                hadInvalidOrDropped = true
            }
            let resolvedIds = resolvedAll.filter { assigned.insert($0).inserted }
            guard !resolvedIds.isEmpty else {
                hadInvalidOrDropped = true
                continue
            }
            let memberAssets = resolvedIds.compactMap { assetById[$0] }
            let startTs = memberAssets.map(\.creationTs).min() ?? assets.first?.creationTs ?? 0
            let endTs = memberAssets.map(\.creationTs).max() ?? startTs

            let rawTitle = (raw["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "场景 \(seq + 1)"
            let title = Self.truncateUTF16(rawTitle.isEmpty ? "场景 \(seq + 1)" : rawTitle, limit: 512)
            let rawSummary = (raw["summary"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let summary = Self.truncateUTF16(rawSummary, limit: 16384)
            let rawTip = (raw["decision_tip"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let tip = rawTip.flatMap { $0.isEmpty ? nil : Self.truncateUTF16($0, limit: 4096) }

            working.append(MutableScene(
                id: "\(dayKey)-\(libTag)-s\(working.count + 1)",
                seqIndex: working.count,
                title: title,
                summary: summary,
                decisionTip: tip,
                photoIds: resolvedIds,
                anchorStartTs: startTs,
                anchorEndTs: endTs
            ))
        }

        if working.isEmpty {
            return (buildDefaultSingleScene(dayKey: dayKey, libTag: libTag, assets: assets, photoPlaces: photoPlaces, photoTimeZones: photoTimeZones), false)
        }

        // P2-4: On days with >24 photos (where Magpie only sees <=24 representative frames),
        // deterministically assign every unsampled photo to its temporally enclosing or nearest
        // chapter ONLY when Magpie cleanly covered all sampled frames with zero invalid tokens!
        let coversAllSampled = expectedSampledIds.isSubset(of: assigned)
        if !hadInvalidOrDropped && coversAllSampled && assigned.count < assets.count {
            for asset in assets where !assigned.contains(asset.localId) {
                var bestIdx = 0
                var bestDist = Double.greatestFiniteMagnitude
                for (i, sc) in working.enumerated() {
                    let dist: Double
                    if asset.creationTs >= sc.anchorStartTs && asset.creationTs <= sc.anchorEndTs {
                        dist = 0
                    } else if asset.creationTs < sc.anchorStartTs {
                        dist = sc.anchorStartTs - asset.creationTs
                    } else {
                        dist = asset.creationTs - sc.anchorEndTs
                    }
                    if dist < bestDist {
                        bestDist = dist
                        bestIdx = i
                    }
                }
                working[bestIdx].photoIds.append(asset.localId)
                assigned.insert(asset.localId)
            }
        }

        let scenes: [DayOrganizeSceneDraft] = working.map { sc in
            let sortedIds = sc.photoIds.sorted { lhs, rhs in
                let a = assetById[lhs]
                let b = assetById[rhs]
                let ta = a?.creationTs ?? 0
                let tb = b?.creationTs ?? 0
                if ta != tb { return ta < tb }
                return lhs < rhs
            }
            let memberAssets = sortedIds.compactMap { assetById[$0] }
            let startTs = memberAssets.map(\.creationTs).min() ?? sc.anchorStartTs
            let endTs = memberAssets.map(\.creationTs).max() ?? startTs
            let coords = memberAssets.compactMap { a -> (Double, Double)? in
                guard let lat = a.lat, let lng = a.lng else { return nil }
                return (lat, lng)
            }
            let centerLat = coords.isEmpty ? nil : coords.map(\.0).reduce(0, +) / Double(coords.count)
            let centerLng = coords.isEmpty ? nil : coords.map(\.1).reduce(0, +) / Double(coords.count)
            let keptCover = sortedIds.first { id in
                verdictById[id]?.recommendedAction != "delete"
            } ?? sortedIds.first
            let startAsset = memberAssets.first
            let endAsset = memberAssets.last
            let startTz = startAsset.flatMap { photoTimeZones[$0.localId] ?? $0.captureTzOffset } ?? TimeZone.autoupdatingCurrent.secondsFromGMT()
            let endTz = endAsset.flatMap { photoTimeZones[$0.localId] ?? $0.captureTzOffset } ?? startTz
            let timeRange = "\(DayContextMath.formatTimeHM(unixTs: startTs, tzOffsetSec: startTz))-\(DayContextMath.formatTimeHM(unixTs: endTs, tzOffsetSec: endTz))"
            let dominantPlace = Self.dominantPlaceLabel(for: sortedIds, photoPlaces: photoPlaces)
            return DayOrganizeSceneDraft(
                id: sc.id,
                seqIndex: sc.seqIndex,
                title: sc.title,
                timeRange: timeRange,
                placeLabel: dominantPlace,
                photoIds: sortedIds,
                summary: sc.summary,
                decisionTip: sc.decisionTip,
                startTs: startTs,
                endTs: endTs,
                centerLat: centerLat,
                centerLng: centerLng,
                coverPhotoId: keptCover
            )
        }

        // P2-4: Certify `scenesComplete = true` ONLY when every single asset on the day is assigned!
        let fullDayCovered = assigned.count == assets.count
        return (scenes, !hadInvalidOrDropped && coversAllSampled && fullDayCovered)
    }

    private func buildDefaultSingleScene(
        dayKey: String,
        libTag: String,
        assets: [PhotoAssetRecord],
        photoPlaces: [String: String] = [:],
        photoTimeZones: [String: Int] = [:]
    ) -> [DayOrganizeSceneDraft] {
        guard let first = assets.first, let last = assets.last else { return [] }
        let ids = assets.map(\.localId)
        let startTz = photoTimeZones[first.localId] ?? first.captureTzOffset
        let endTz = photoTimeZones[last.localId] ?? last.captureTzOffset
        return [
            DayOrganizeSceneDraft(
                id: "\(dayKey)-\(libTag)-s1",
                seqIndex: 0,
                title: "当日影像记录",
                timeRange: "\(DayContextMath.formatTimeHM(unixTs: first.creationTs, tzOffsetSec: startTz))-\(DayContextMath.formatTimeHM(unixTs: last.creationTs, tzOffsetSec: endTz))",
                placeLabel: Self.dominantPlaceLabel(for: ids, photoPlaces: photoPlaces),
                photoIds: ids,
                summary: "共记录 \(assets.count) 张照片。",
                decisionTip: nil,
                startTs: first.creationTs,
                endTs: last.creationTs,
                centerLat: first.lat,
                centerLng: first.lng,
                coverPhotoId: first.localId
            )
        ]
    }

    private static func dominantPlaceLabel(for photoIds: [String], photoPlaces: [String: String]) -> String? {
        var counts: [String: Int] = [:]
        var firstOrder: [String: Int] = [:]
        for (idx, id) in photoIds.enumerated() {
            guard let place = photoPlaces[id], !place.isEmpty else { continue }
            counts[place, default: 0] += 1
            if firstOrder[place] == nil { firstOrder[place] = idx }
        }
        return counts.max { lhs, rhs in
            if lhs.value != rhs.value { return lhs.value < rhs.value }
            return (firstOrder[lhs.key] ?? 0) > (firstOrder[rhs.key] ?? 0)
        }?.key
    }

    private static func resolvePhotoTokens(_ tokens: [String], assets: [PhotoAssetRecord]) -> [String] {
        resolvePhotoTokensChecked(tokens, assets: assets).0
    }

    private static func resolvePhotoTokensChecked(_ tokens: [String], assets: [PhotoAssetRecord]) -> ([String], Int) {
        var result: [String] = []
        var seen: Set<String> = []
        var invalidCount = 0
        let byLocalId = Set(assets.map(\.localId))
        for raw in tokens {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if byLocalId.contains(trimmed) {
                if seen.insert(trimmed).inserted { result.append(trimmed) }
                continue
            }
            if trimmed.hasPrefix("P") || trimmed.hasPrefix("p"),
               let idx = Int(trimmed.dropFirst()),
               idx >= 0, idx < assets.count
            {
                let id = assets[idx].localId
                if seen.insert(id).inserted { result.append(id) }
            } else {
                invalidCount += 1
            }
        }
        return (result, invalidCount)
    }

    private static func truncateUTF16(_ str: String, limit: Int) -> String {
        guard str.utf16.count > limit else { return str }
        var count = 0
        var endIdx = str.startIndex
        for idx in str.indices {
            let charLen = str[idx].utf16.count
            if count + charLen > limit { break }
            count += charLen
            endIdx = str.index(after: idx)
        }
        return String(str[..<endIdx])
    }

    private static func evenlySample(_ indices: [Int], maxCount: Int) -> [Int] {
        guard indices.count > maxCount, maxCount > 0 else { return indices }
        if maxCount == 1 { return [indices[0]] }
        var out: [Int] = []
        out.reserveCapacity(maxCount)
        let last = Double(indices.count - 1)
        let denom = Double(maxCount - 1)
        var prev = -1
        for i in 0..<maxCount {
            let pos = Int((Double(i) * last / denom).rounded())
            let clamped = min(max(0, pos), indices.count - 1)
            if clamped != prev {
                out.append(indices[clamped])
                prev = clamped
            }
        }
        return out
    }

    private static func stripCodeFences(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("```") else { return trimmed }
        let lines = trimmed.components(separatedBy: .newlines)
        guard lines.count >= 3 else { return trimmed }
        return lines.dropFirst().dropLast().joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func fallbackStoryBody(dayKey: String, count: Int) -> String {
        "\(dayKey) 共拍摄 \(count) 张照片，已完成筛选整理，可按需补充当日记忆文字。"
    }

    private static func formatTimeHMS(_ ts: Double) -> String {
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.timeZone = TimeZone.autoupdatingCurrent
        fmt.dateFormat = "HH:mm:ss"
        return fmt.string(from: Date(timeIntervalSince1970: ts))
    }

    private static func formatTimeHM(_ ts: Double) -> String {
        let fmt = DateFormatter()
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.timeZone = TimeZone.autoupdatingCurrent
        fmt.dateFormat = "HH:mm"
        return fmt.string(from: Date(timeIntervalSince1970: ts))
    }

    private static func sha256Hex(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }
}
