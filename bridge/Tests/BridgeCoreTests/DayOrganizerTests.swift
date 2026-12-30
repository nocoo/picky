import Foundation
import Testing
@testable import BridgeCore

private final class StubVisionExtractor: VisionSignalExtractor, @unchecked Sendable {
    var signals: [Int: VisionPhotoSignal] = [:]
    func extractSignals(assets: [PhotoAssetRecord], jpegByIndex: [Int: Data]) -> [Int: VisionPhotoSignal] {
        signals
    }
}

private final class StubDecision2Transport: Decision2Transport, @unchecked Sendable {
    private let lock = NSLock()
    private var responses: [Data]
    private var callCount = 0

    init(responses: [Data]) {
        self.responses = responses
    }

    var calls: Int {
        lock.withLock { callCount }
    }

    func evaluate(requestBody: Data) async throws -> Data {
        lock.withLock {
            let idx = min(callCount, max(0, responses.count - 1))
            callCount += 1
            return responses[idx]
        }
    }
}

private final class StubMagpieTransport: MagpieChatTransport, @unchecked Sendable {
    let responseData: Data?
    let shouldFail: Bool

    init(content: String? = nil, shouldFail: Bool = false) {
        self.shouldFail = shouldFail
        if let content {
            let obj: [String: Any] = ["choices": [["message": ["content": content]]]]
            self.responseData = try? JSONSerialization.data(withJSONObject: obj)
        } else {
            self.responseData = nil
        }
    }

    func complete(requestBody: Data) async throws -> Data {
        if shouldFail {
            throw DayOrganizeError.aiServiceFailed("magpie offline")
        }
        return responseData ?? Data("{}".utf8)
    }
}

private final class StubCloudIngestTransport: CloudIngestTransport, @unchecked Sendable {
    private let lock = NSLock()
    var uploadedKeys: [String] = []
    var abandonedKeys: [String] = []
    var abandonSawUncancelledTask = false
    var ingestedPayloads: [[String: Any]] = []
    var failFirstKeyWith409 = false
    var cancelOnUploadAttempt: Int? = nil
    var onBeforeUpload: (@Sendable (String) -> Void)? = nil
    private var saw409 = false
    private var uploadCalls = 0

    func uploadMedia(key: String, data: Data, contentType: String) async throws -> Int {
        onBeforeUpload?(key)
        let shouldCancel: Bool = lock.withLock {
            uploadCalls += 1
            if let cancelTarget = cancelOnUploadAttempt, uploadCalls == cancelTarget {
                return true
            }
            return false
        }
        if shouldCancel {
            throw CancellationError()
        }
        return lock.withLock {
            if failFirstKeyWith409 && !saw409 {
                saw409 = true
                return 409
            }
            uploadedKeys.append(key)
            return 200
        }
    }

    func ingestBatch(payload: Data) async throws -> Int {
        let obj = (try? JSONSerialization.jsonObject(with: payload) as? [String: Any]) ?? [:]
        lock.withLock {
            ingestedPayloads.append(obj)
        }
        return 200
    }

    func abandonMedia(keys: [String]) async -> Bool {
        let notCancelled = !Task.isCancelled
        lock.withLock {
            abandonedKeys.append(contentsOf: keys)
            if notCancelled {
                abandonSawUncancelledTask = true
            }
        }
        return true
    }
}

private final class TestClockBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Int64

    init(_ initial: Int64) {
        self.value = initial
    }

    func now() -> Int64 {
        lock.withLock { value }
    }

    func set(_ next: Int64) {
        lock.withLock { value = next }
    }
}

private func localTimestamp(year: Int, month: Int, day: Int, hour: Int, minute: Int, second: Int) -> Double {
    var c = DateComponents()
    c.calendar = Calendar.autoupdatingCurrent
    c.timeZone = Calendar.autoupdatingCurrent.timeZone
    c.year = year
    c.month = month
    c.day = day
    c.hour = hour
    c.minute = minute
    c.second = second
    return c.date?.timeIntervalSince1970 ?? 0
}

@Suite("DayOrganizer and Day/Calendar Bridge Routes")
struct DayOrganizerTests {
    @Test("GET /assets/day/:dayKey and GET /days/calendar?around= return sorted day assets, libraryId, and anchor neighbors")
    func dayAndCalendarRoutes() async throws {
        let secret = "day-route-secret"
        let now: Int64 = 1_800_000_000
        let lib = FakePhotoLibrary()
        let t1 = localTimestamp(year: 2026, month: 12, day: 28, hour: 10, minute: 0, second: 0)
        let t2 = localTimestamp(year: 2026, month: 12, day: 28, hour: 10, minute: 5, second: 0)
        let t3 = localTimestamp(year: 2026, month: 12, day: 27, hour: 14, minute: 0, second: 0)
        let t4 = localTimestamp(year: 2026, month: 12, day: 26, hour: 14, minute: 0, second: 0)

        lib.assets["A1/L0/001"] = PhotoAssetRecord(localId: "A1/L0/001", filename: "IMG_1.HEIC", creationTs: t1, pixelWidth: 4032, pixelHeight: 3024, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil)
        lib.assets["A2/L0/001"] = PhotoAssetRecord(localId: "A2/L0/001", filename: "IMG_2.HEIC", creationTs: t2, pixelWidth: 4032, pixelHeight: 3024, isFavorite: true, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil)
        lib.assets["B1/L0/001"] = PhotoAssetRecord(localId: "B1/L0/001", filename: "IMG_3.HEIC", creationTs: t3, pixelWidth: 3024, pixelHeight: 4032, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil)
        lib.assets["C1/L0/001"] = PhotoAssetRecord(localId: "C1/L0/001", filename: "IMG_4.HEIC", creationTs: t4, pixelWidth: 3024, pixelHeight: 4032, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil)

        let router = BridgeRouter(deviceId: "mac-day", bridgeSecret: secret, photoLibrary: lib, clock: { now })
        let token = try BridgeAuth.mintSessionToken(
            claims: BridgeSessionClaims(sub: "u", deviceId: "mac-day", exp: now + 600),
            secret: secret
        )

        let badResp = await router.handle(HTTPRequestData(
            method: "GET",
            path: "/assets/day/2026-02-30",
            query: [:],
            headers: ["authorization": "Bearer \(token)"],
            body: Data()
        ))
        #expect(badResp.status == 400)

        let dayResp = await router.handle(HTTPRequestData(
            method: "GET",
            path: "/assets/day/2026-12-28",
            query: [:],
            headers: ["authorization": "Bearer \(token)"],
            body: Data()
        ))
        #expect(dayResp.status == 200)
        let dayJson = try JSONSerialization.jsonObject(with: dayResp.body) as? [String: Any]
        #expect(dayJson?["totalCount"] as? Int == 2)
        #expect(dayJson?["libraryId"] as? String == "LIB-TEST-001/L0/040")

        let calResp = await router.handle(HTTPRequestData(
            method: "GET",
            path: "/days/calendar",
            query: ["offset": "0", "limit": "1", "around": "2026-12-27"],
            headers: ["authorization": "Bearer \(token)"],
            body: Data()
        ))
        #expect(calResp.status == 200)
        let calJson = try JSONSerialization.jsonObject(with: calResp.body) as? [String: Any]
        #expect(calJson?["totalDays"] as? Int == 3)
        #expect(calJson?["newerDayKey"] as? String == "2026-12-28")
        #expect(calJson?["olderDayKey"] as? String == "2026-12-26")
    }

    @Test("LiveDayOrganizer runs Stage 1 + Stage 2 + Magpie, makes ZERO D1 ingest writes during prepare, preserves analyzedAt, signs valid HMAC prepareProof, and protects favorites/docs")
    func analyzeAndCommitDay() async throws {
        let now: Int64 = 1_800_000_000
        let secret = "bridge-commit-secret"
        let lib = FakePhotoLibrary()
        let baseTs = localTimestamp(year: 2026, month: 12, day: 28, hour: 12, minute: 0, second: 0)

        lib.assets["P0/L0/001"] = PhotoAssetRecord(localId: "P0/L0/001", filename: "IMG_0.HEIC", creationTs: baseTs, pixelWidth: 4032, pixelHeight: 3024, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 39.9, lng: 116.4)
        lib.assets["P1/L0/001"] = PhotoAssetRecord(localId: "P1/L0/001", filename: "IMG_1.HEIC", creationTs: baseTs + 2, pixelWidth: 4032, pixelHeight: 3024, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 39.9, lng: 116.4)
        lib.assets["P2/L0/001"] = PhotoAssetRecord(localId: "P2/L0/001", filename: "IMG_2.HEIC", creationTs: baseTs + 120, pixelWidth: 4032, pixelHeight: 3024, isFavorite: true, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 39.9, lng: 116.4)
        // P3 has no local cached JPEG (simulating iCloud-only photo -> analyzed=false & preserveThumb/Preview=true!)
        lib.assets["P3/L0/001"] = PhotoAssetRecord(localId: "P3/L0/001", filename: "IMG_3.HEIC", creationTs: baseTs + 240, pixelWidth: 4032, pixelHeight: 3024, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 39.9, lng: 116.4)

        for id in ["P0/L0/001", "P1/L0/001", "P2/L0/001"] {
            lib.imageBytesByKey["\(id):512"] = Data("jpeg512-\(id)".utf8)
            lib.imageBytesByKey["\(id):1024"] = Data("jpeg1024-\(id)".utf8)
        }

        let vision = StubVisionExtractor()
        vision.signals = [
            0: VisionPhotoSignal(faceCount: 1, pairwiseDistances: [:]),
            1: VisionPhotoSignal(faceCount: 1, pairwiseDistances: [0: 0.35]),
            2: VisionPhotoSignal(faceCount: 0, pairwiseDistances: [0: 1.5, 1: 1.5]),
        ]

        let stage1Resp = try JSONSerialization.data(withJSONObject: [
            "answers": [
                "cat_0": ["choice": "people", "probabilities": ["people": 0.95, "document": 0.01]],
                "blur_0": ["noul": 0.05],
                "pflaw_0": ["noul": 0.04],
                "qual_0": ["score": 3.6],
                "cat_1": ["choice": "people", "probabilities": ["people": 0.92, "document": 0.01]],
                "blur_1": ["noul": 0.88],
                "pflaw_1": ["noul": 0.60],
                "qual_1": ["score": 0.7],
                "sim_0_1": ["noul": 0.91],
                "cat_2": ["choice": "scenery_life", "probabilities": ["scenery_life": 0.90, "document": 0.02]],
                "blur_2": ["noul": 0.10],
                "qual_2": ["score": 3.4],
                "sim_1_2": ["noul": 0.02],
            ]
        ])

        let stage2Resp = try JSONSerialization.data(withJSONObject: [
            "answers": [
                "best_keeper": ["choice": "c0", "confidence": 0.96, "probabilities": ["c0": 0.96, "c1": 0.04]],
                "distinct_multi": ["noul": 0.10],
                "rank_c0": ["score": 3.8],
                "sharp_c0": ["score": 1.9],
                "expr_c0": ["score": 1.9],
                "redundant_c0": ["noul": 0.05],
                "rank_c1": ["score": 0.6],
                "sharp_c1": ["score": 0.2],
                "expr_c1": ["score": 0.5],
                "redundant_c1": ["noul": 0.95],
            ]
        ])

        let magpieJson = """
        {"day_title":"午间餐厅的轻松合影","day_story":"中午在餐厅拍了几张轻松合影，留住了清晰的一张。","place_summary":"朝阳区餐厅","key_activities":["午餐","合影"],"mood_tags":["温馨"],"highlight_indices":["P0","P2"],"scenes":[{"title":"午间合影","time_range":"12:00-12:02","photo_indices":["P0","P1","P2"],"summary":"餐厅合影与随手拍。","decision_tip":"保留 P0，清理模糊的 P1。"}]}
        """

        let d2 = StubDecision2Transport(responses: [stage1Resp, stage2Resp])
        let magpie = StubMagpieTransport(content: magpieJson)
        let cloud = StubCloudIngestTransport()
        cloud.failFirstKeyWith409 = true

        let clockBox = TestClockBox(now)
        let organizer = LiveDayOrganizer(
            decision2: d2,
            magpie: magpie,
            cloudSync: cloud,
            vision: vision,
            contextEnricher: DayContextEnricher(geocoder: NoopReverseGeocoder(), weatherProvider: NoopWeatherProvider()),
            clock: { clockBox.now() }
        )

        let analysis = try await organizer.analyzeDay(
            dayKey: "2026-12-28",
            storyModel: "auto/gpt-6.1-terra",
            photoLibrary: lib
        )
        #expect(d2.calls == 2)
        #expect(analysis.libraryId == "LIB-TEST-001/L0/040")
        let expectedTag = LiveDayOrganizer.libraryNamespaceTag(analysis.libraryId)
        #expect(analysis.scenes.first?.id == "2026-12-28-\(expectedTag)-s1")
        #expect(analysis.clusters.first?.id == "2026-12-28-\(expectedTag)-c1")

        let vById = Dictionary(uniqueKeysWithValues: analysis.verdicts.map { ($0.localId, $0) })
        #expect(vById["P0/L0/001"]?.analyzed == true)
        #expect(vById["P1/L0/001"]?.recommendedAction == "delete")
        #expect(vById["P2/L0/001"]?.recommendedAction == "protected")
        #expect(vById["P3/L0/001"]?.analyzed == false)

        // Advance clock by 60s before prepare to verify original analyzedAt is preserved!
        clockBox.set(now + 60)
        // Simulate a NEW unreviewed photo arriving via iCloud AFTER analysis!
        lib.assets["P_NEW_UNREVIEWED/L0/001"] = PhotoAssetRecord(localId: "P_NEW_UNREVIEWED/L0/001", filename: "IMG_NEW.HEIC", creationTs: baseTs + 300, pixelWidth: 4032, pixelHeight: 3024, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil)
        lib.imageBytesByKey["P_NEW_UNREVIEWED/L0/001:512"] = Data("jpeg-unreviewed".utf8)

        let commitRes = try await organizer.commitDay(
            request: DayOrganizeCommitRequest(
                dayKey: "2026-12-28",
                expectedLibraryId: analysis.libraryId,
                keepIds: ["P0/L0/001", "P3/L0/001"],
                deleteIds: ["P1/L0/001", "P2/L0/001"],
                syncPolicy: "hd_preview",
                story: analysis.story,
                scenes: analysis.scenes,
                verdicts: analysis.verdicts,
                clusters: analysis.clusters,
                reconcileScenes: true,
                reconcileClusters: true,
                triageModel: analysis.triageModel,
                analyzedAt: analysis.analyzedAt
            ),
            photoLibrary: lib,
            deviceId: "mac-day",
            bridgeSecret: secret
        )

        // P1-2: ZERO D1 /api/bridge/ingest writes during Bridge prepare!
        #expect(cloud.ingestedPayloads.isEmpty)
        #expect(commitRes.batchesIngested == 0)

        // Protected P2 in deleteIds MUST be in skippedProtectedIds and NOT uploaded!
        #expect(commitRes.keepCount == 3)
        #expect(commitRes.stagedDeleteCount == 1)
        #expect(commitRes.skippedProtectedIds == ["P2/L0/001"])
        #expect(commitRes.preservedExistingMediaCount == 1)
        #expect(commitRes.uploadedMedia == 2)

        // Seed photos cover ONLY explicitly reviewed photos (excluding P_NEW_UNREVIEWED!)
        let seedIds = Set(commitRes.seedPhotos.map(\.localId))
        #expect(seedIds == Set(["P0/L0/001", "P1/L0/001", "P2/L0/001", "P3/L0/001"]))
        #expect(!seedIds.contains("P_NEW_UNREVIEWED/L0/001"))

        // AI analysis covers ONLY analyzed photos (excluding P3) with ORIGINAL analyzedAt (NOT now+60!)
        let aiIds = Set(commitRes.aiAnalysis.map(\.photoId))
        #expect(!aiIds.contains("P3/L0/001"))
        #expect(aiIds.contains("P0/L0/001"))
        #expect(commitRes.aiAnalysis.first?.triageAt == now)

        // P1-5C: Verify cryptographic HMAC prepareProof matches BridgeAuth verification!
        let proof = try #require(commitRes.prepareProof)
        let proofValid = BridgeAuth.verifyOrganizePrepareProof(
            prepareId: proof.prepareId,
            deviceId: proof.deviceId,
            libraryId: proof.libraryId,
            dayKey: commitRes.dayKey,
            exp: proof.exp,
            stagedMedia: commitRes.stagedMedia.map {
                BridgeAuth.OrganizePrepareStagedClaim(
                    photoId: $0.photoId,
                    thumbKey: $0.thumbKey,
                    previewKey: $0.previewKey,
                    preserveThumb: $0.preserveThumb,
                    preservePreview: $0.preservePreview
                )
            },
            seedPhotos: commitRes.seedPhotos.map {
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
            signature: proof.sig,
            secret: secret,
            nowSec: clockBox.now()
        )
        #expect(proofValid == true)
    }

    @Test("Round 4/5 safety guards: missing sim_* & partial scenes flag incomplete, identical photos get unique R2 keys, UTF-16 preflight blocks before upload, and cancelled upload runs detached abandon")
    func edgeCasesAndSafetyGuards() async throws {
        let secret = "edge-secret"
        let now: Int64 = 1_800_000_000
        let lib = FakePhotoLibrary()
        let baseTs = localTimestamp(year: 2026, month: 12, day: 28, hour: 15, minute: 0, second: 0)
        lib.assets["E0/L0/001"] = PhotoAssetRecord(localId: "E0/L0/001", filename: "E0.HEIC", creationTs: baseTs, pixelWidth: 4032, pixelHeight: 3024, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil)
        lib.assets["E1/L0/001"] = PhotoAssetRecord(localId: "E1/L0/001", filename: "E1.HEIC", creationTs: baseTs + 1, pixelWidth: 4032, pixelHeight: 3024, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil)
        let identicalBytes = Data("identical-jpeg-bytes".utf8)
        lib.imageBytesByKey["E0/L0/001:512"] = identicalBytes
        lib.imageBytesByKey["E1/L0/001:512"] = identicalBytes

        let s1MissingSim = try JSONSerialization.data(withJSONObject: [
            "answers": [
                "cat_0": ["choice": "scenery_life", "probabilities": ["scenery_life": 0.9]],
                "blur_0": ["noul": 0.05],
                "qual_0": ["score": 3.0],
                "cat_1": ["choice": "scenery_life", "probabilities": ["scenery_life": 0.9]],
                "blur_1": ["noul": 0.05],
                "qual_1": ["score": 3.0],
            ]
        ])
        let partialBadScenesMagpie = """
        {"day_title":"部分场景损坏","day_story":"正文","place_summary":null,"key_activities":["测试"],"mood_tags":["平淡"],"highlight_indices":["P0"],"scenes":[{"title":"场景1","time_range":"15:00-15:00","photo_indices":["P0"],"summary":"ok","decision_tip":null},{"title":"坏场景","time_range":"15:00-15:00","photo_indices":["P99"],"summary":"bad","decision_tip":null}]}
        """
        let cloud = StubCloudIngestTransport()
        let organizerPartial = LiveDayOrganizer(
            decision2: StubDecision2Transport(responses: [s1MissingSim]),
            magpie: StubMagpieTransport(content: partialBadScenesMagpie),
            cloudSync: cloud,
            vision: StubVisionExtractor(),
            contextEnricher: DayContextEnricher(geocoder: NoopReverseGeocoder(), weatherProvider: NoopWeatherProvider()),
            clock: { now }
        )
        let partialAnalysis = try await organizerPartial.analyzeDay(dayKey: "2026-12-28", storyModel: nil, photoLibrary: lib)
        #expect(partialAnalysis.clustersComplete == false)
        #expect(partialAnalysis.scenesComplete == false)

        let s1 = try JSONSerialization.data(withJSONObject: [
            "answers": [
                "cat_0": ["choice": "people", "probabilities": ["people": 0.9]],
                "blur_0": ["noul": 0.05],
                "qual_0": ["score": 3.0],
                "cat_1": ["choice": "people", "probabilities": ["people": 0.9]],
                "blur_1": ["noul": 0.05],
                "qual_1": ["score": 3.0],
                "sim_0_1": ["noul": 0.95],
            ]
        ])
        let missingExprS2 = try JSONSerialization.data(withJSONObject: [
            "answers": [
                "best_keeper": ["choice": "c0", "confidence": 0.9, "probabilities": ["c0": 0.9, "c1": 0.1]],
                "distinct_multi": ["noul": 0.1],
                "rank_c0": ["score": 3.8],
                "sharp_c0": ["score": 2.0],
                "expr_c0": ["score": 2.0],
                "redundant_c0": ["noul": 0.05],
                "rank_c1": ["score": 1.0],
                "sharp_c1": ["score": 1.0],
                "redundant_c1": ["noul": 0.95],
            ]
        ])
        let organizer = LiveDayOrganizer(
            decision2: StubDecision2Transport(responses: [s1, missingExprS2]),
            magpie: StubMagpieTransport(shouldFail: true),
            cloudSync: cloud,
            vision: StubVisionExtractor(),
            contextEnricher: DayContextEnricher(geocoder: NoopReverseGeocoder(), weatherProvider: NoopWeatherProvider()),
            clock: { now }
        )

        let analysis = try await organizer.analyzeDay(dayKey: "2026-12-28", storyModel: nil, photoLibrary: lib)
        #expect(analysis.scenesComplete == false)
        #expect(analysis.clustersComplete == false)
        let e1Verdict = analysis.verdicts.first { $0.localId == "E1/L0/001" }
        #expect(e1Verdict?.recommendedAction == "keep")
        #expect(e1Verdict?.analyzed == false)

        let router = BridgeRouter(deviceId: "mac-edge", bridgeSecret: secret, photoLibrary: lib, dayOrganizer: organizer, clock: { now })
        let token = try BridgeAuth.mintSessionToken(
            claims: BridgeSessionClaims(sub: "u", deviceId: "mac-edge", exp: now + 600),
            secret: secret
        )

        let oversizedScene = DayOrganizeSceneDraft(
            id: "2026-12-28-s1",
            seqIndex: 0,
            title: "ok",
            timeRange: "15:00-15:01",
            placeLabel: nil,
            photoIds: ["E0/L0/001"],
            summary: "ok",
            decisionTip: String(repeating: "a", count: 4097),
            startTs: baseTs,
            endTs: baseTs + 1,
            centerLat: nil,
            centerLng: nil,
            coverPhotoId: "E0/L0/001"
        )
        let badTipResp = await router.handle(HTTPRequestData(
            method: "POST",
            path: "/organize/commit",
            query: [:],
            headers: ["authorization": "Bearer \(token)", "content-type": "application/json"],
            body: try JSONEncoder().encode(DayOrganizeCommitRequest(
                dayKey: "2026-12-28",
                expectedLibraryId: "LIB-TEST-001/L0/040",
                keepIds: ["E0/L0/001"],
                deleteIds: [],
                syncPolicy: "hd_preview",
                story: analysis.story,
                scenes: [oversizedScene],
                verdicts: [],
                clusters: [],
                reconcileScenes: true,
                reconcileClusters: false
            ))
        ))
        #expect(badTipResp.status == 400)
        #expect(cloud.uploadedKeys.isEmpty)

        let dualRes = try await organizer.commitDay(
            request: DayOrganizeCommitRequest(
                dayKey: "2026-12-28",
                expectedLibraryId: "LIB-TEST-001/L0/040",
                keepIds: ["E0/L0/001", "E1/L0/001"],
                deleteIds: [],
                syncPolicy: "hd_preview",
                story: analysis.story,
                scenes: [],
                verdicts: [],
                clusters: [],
                reconcileScenes: false,
                reconcileClusters: false
            ),
            photoLibrary: lib,
            deviceId: "mac-edge",
            bridgeSecret: secret
        )
        let smMap = Dictionary(uniqueKeysWithValues: dualRes.stagedMedia.map { ($0.photoId, $0) })
        let k0 = smMap["E0/L0/001"]?.thumbKey
        let k1 = smMap["E1/L0/001"]?.thumbKey
        #expect(k0 != nil && k1 != nil && k0 != k1)
        #expect(smMap["E0/L0/001"]?.preserveThumb == false)
        #expect(smMap["E0/L0/001"]?.preservePreview == true)

        // Cancelled upload on 2nd photo runs detached non-cancelled abandonMedia for the 1st uploaded key!
        cloud.cancelOnUploadAttempt = 4 // after dualRes used 2 uploads, next commit fails on its 2nd upload!
        let cancelledTask = Task {
            try await organizer.commitDay(
                request: DayOrganizeCommitRequest(
                    dayKey: "2026-12-28",
                    expectedLibraryId: "LIB-TEST-001/L0/040",
                    keepIds: ["E0/L0/001", "E1/L0/001"],
                    deleteIds: [],
                    syncPolicy: "thumb_only",
                    story: analysis.story,
                    scenes: [],
                    verdicts: [],
                    clusters: []
                ),
                photoLibrary: lib,
                deviceId: "mac-edge",
                bridgeSecret: secret
            )
        }
        do {
            _ = try await cancelledTask.value
            Issue.record("Expected CancellationError")
        } catch is CancellationError {
            #expect(cloud.abandonedKeys.count >= 2)
            #expect(cloud.abandonSawUncancelledTask == true)
        }
    }

    @Test("Round 5 P1-3/P1-5A/P2-4: 30-photo day assigns all unsampled photos cleanly across chapters, distinct libraries emit disjoint IDs, and disk-persisted StagedPrepareLedger sweeps expired orphans after restart")
    func round5LargeDayCoverageLibraryNamespaceAndDiskLedger() async throws {
        let now: Int64 = 1_800_050_000
        let secret = "r5-secret"
        let baseTs = localTimestamp(year: 2026, month: 12, day: 29, hour: 9, minute: 0, second: 0)

        let libA = FakePhotoLibrary()
        libA.libId = "LIB-ALPHA/L0/040"
        let libB = FakePhotoLibrary()
        libB.libId = "LIB-BETA/L0/040"

        var answersBatch1: [String: Any] = [:]
        var answersBatch2: [String: Any] = [:]
        for i in 0..<30 {
            let id = String(format: "LARGE_%02d/L0/001", i)
            let ts = baseTs + Double(i * 600)
            let rec = PhotoAssetRecord(
                localId: id,
                filename: "L\(i).HEIC",
                creationTs: ts,
                pixelWidth: 4032,
                pixelHeight: 3024,
                isFavorite: false,
                isScreenshot: false,
                isLivePhoto: false,
                isUserAdjusted: false,
                canDelete: true,
                lat: 39.9,
                lng: 116.4
            )
            libA.assets[id] = rec
            libA.imageBytesByKey["\(id):512"] = Data("jpg-\(i)".utf8)
            if i < 22 {
                answersBatch1["cat_\(i)"] = ["choice": "scenery_life", "probabilities": ["scenery_life": 0.9]]
                answersBatch1["blur_\(i)"] = ["noul": 0.05]
                answersBatch1["qual_\(i)"] = ["score": 3.2]
                if i > 0 { answersBatch1["sim_\(i - 1)_\(i)"] = ["noul": 0.02] }
            }
            if i >= 21 {
                let localPos = i - 21
                answersBatch2["cat_\(localPos)"] = ["choice": "scenery_life", "probabilities": ["scenery_life": 0.9]]
                answersBatch2["blur_\(localPos)"] = ["noul": 0.05]
                answersBatch2["qual_\(localPos)"] = ["score": 3.2]
                if localPos > 0 { answersBatch2["sim_\(localPos - 1)_\(localPos)"] = ["noul": 0.02] }
            }
        }
        // Seed Library B with 2 photos on the same day
        libB.assets["B0/L0/001"] = PhotoAssetRecord(localId: "B0/L0/001", filename: "B0.HEIC", creationTs: baseTs, pixelWidth: 4032, pixelHeight: 3024, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil)
        libB.imageBytesByKey["B0/L0/001:512"] = Data("jpg-b0".utf8)

        let s1a = try JSONSerialization.data(withJSONObject: ["answers": answersBatch1])
        let s1b = try JSONSerialization.data(withJSONObject: ["answers": answersBatch2])

        // Magpie returns 2 scenes covering ALL 24 sampled indices (even split of P0..P29 sampled frames)
        let morningTokens = (0..<15).map { "\"P\($0)\"" }.joined(separator: ",")
        let afternoonTokens = (15..<30).map { "\"P\($0)\"" }.joined(separator: ",")
        // Intentionally omit P3, P7, P18, P22 from Magpie output? No: Magpie only gets 24 evenly sampled indices;
        // pass the exact 24 sampled tokens in 2 scenes so 6 unsampled photos MUST be deterministically assigned!
        var sampled24: [Int] = []
        let step = Double(30 - 1) / Double(24 - 1)
        for i in 0..<24 {
            let idx = Int((Double(i) * step).rounded())
            if sampled24.last != idx { sampled24.append(idx) }
        }
        let firstHalf = sampled24.prefix(12).map { "\"P\($0)\"" }.joined(separator: ",")
        let secondHalf = sampled24.dropFirst(12).map { "\"P\($0)\"" }.joined(separator: ",")
        _ = (morningTokens, afternoonTokens)
        let magpie30 = """
        {"day_title":"全天三十张记录","day_story":"上午下午各拍了一批照片。","place_summary":null,"key_activities":["出行"],"mood_tags":["充实"],"highlight_indices":["P0"],"scenes":[{"title":"上午段","time_range":"09:00-11:30","photo_indices":[\(firstHalf)],"summary":"上午记录","decision_tip":null},{"title":"下午段","time_range":"12:00-14:00","photo_indices":[\(secondHalf)],"summary":"下午记录","decision_tip":null}]}
        """

        let ledgerDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("picky-r5-ledger-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: ledgerDir) }
        let ledgerURL = ledgerDir.appendingPathComponent("staged-prepare-ledger.json")

        let clockA = TestClockBox(now)
        let cloudA = StubCloudIngestTransport()
        // Simulate a LONG 240s upload before prepareProof is minted at T+240 (proofExp = T+540)!
        cloudA.onBeforeUpload = { _ in
            clockA.set(now + 240)
        }
        let ledgerA = try StagedPrepareLedger(fileURL: ledgerURL)
        let orgA = LiveDayOrganizer(
            decision2: StubDecision2Transport(responses: [s1a, s1b]),
            magpie: StubMagpieTransport(content: magpie30),
            cloudSync: cloudA,
            vision: StubVisionExtractor(),
            contextEnricher: DayContextEnricher(geocoder: NoopReverseGeocoder(), weatherProvider: NoopWeatherProvider()),
            prepareLedger: ledgerA,
            clock: { clockA.now() }
        )
        let analysisA = try await orgA.analyzeDay(dayKey: "2026-12-29", storyModel: nil, photoLibrary: libA)
        #expect(analysisA.scenesComplete == true)
        let totalAssignedA = analysisA.scenes.flatMap(\.photoIds)
        #expect(totalAssignedA.count == 30)
        #expect(Set(totalAssignedA).count == 30)

        // Library B on the exact same day produces a distinct scene ID namespace!
        let s1LibB = try JSONSerialization.data(withJSONObject: [
            "answers": [
                "cat_0": ["choice": "scenery_life", "probabilities": ["scenery_life": 0.9]],
                "blur_0": ["noul": 0.05],
                "qual_0": ["score": 3.0],
            ]
        ])
        let magpieB = """
        {"day_title":"图库B","day_story":"B正文","place_summary":null,"key_activities":["B"],"mood_tags":["B"],"highlight_indices":["P0"],"scenes":[{"title":"B场景","time_range":"09:00-09:00","photo_indices":["P0"],"summary":"B","decision_tip":null}]}
        """
        let orgB = LiveDayOrganizer(
            decision2: StubDecision2Transport(responses: [s1LibB]),
            magpie: StubMagpieTransport(content: magpieB),
            cloudSync: cloudA,
            vision: StubVisionExtractor(),
            contextEnricher: DayContextEnricher(geocoder: NoopReverseGeocoder(), weatherProvider: NoopWeatherProvider()),
            clock: { now }
        )
        let analysisB = try await orgB.analyzeDay(dayKey: "2026-12-29", storyModel: nil, photoLibrary: libB)
        #expect(analysisA.scenes.first?.id != analysisB.scenes.first?.id)

        // P1-1: Prepare takes 240s (starts at T=0, mints proof at T+240 with proofExp=T+540)!
        let prepRes = try await orgA.commitDay(
            request: DayOrganizeCommitRequest(
                dayKey: "2026-12-29",
                expectedLibraryId: "LIB-ALPHA/L0/040",
                keepIds: ["LARGE_00/L0/001"],
                deleteIds: [],
                syncPolicy: "thumb_only",
                story: analysisA.story,
                scenes: [],
                verdicts: [],
                clusters: []
            ),
            photoLibrary: libA,
            deviceId: "mac-r5",
            bridgeSecret: secret
        )
        let orphanKey = try #require(prepRes.stagedMedia.first?.thumbKey)
        #expect(prepRes.prepareProof?.exp == now + 240 + 300) // T+540
        #expect(FileManager.default.fileExists(atPath: ledgerURL.path))

        // At T+370 (> createdAt + 360, STILL BEFORE real proofExp=T+540!), sweep MUST NOT abandon!
        let cloudPremature = StubCloudIngestTransport()
        let orgPremature = LiveDayOrganizer(
            decision2: StubDecision2Transport(responses: []),
            magpie: StubMagpieTransport(shouldFail: true),
            cloudSync: cloudPremature,
            vision: StubVisionExtractor(),
            prepareLedger: try StagedPrepareLedger(fileURL: ledgerURL),
            clock: { now + 370 }
        )
        await orgPremature.sweepExpiredPreparedMedia(includeCrashedUploads: true)
        #expect(cloudPremature.abandonedKeys.isEmpty)

        // At T+600 (proofExp + 60s grace!), restart sweep DOES abandon & prune!
        let cloudAfterRestart = StubCloudIngestTransport()
        let orgAfterRestart = LiveDayOrganizer(
            decision2: StubDecision2Transport(responses: []),
            magpie: StubMagpieTransport(shouldFail: true),
            cloudSync: cloudAfterRestart,
            vision: StubVisionExtractor(),
            prepareLedger: try StagedPrepareLedger(fileURL: ledgerURL),
            clock: { now + 600 }
        )
        await orgAfterRestart.sweepExpiredPreparedMedia(includeCrashedUploads: true)
        #expect(cloudAfterRestart.abandonedKeys == [orphanKey])

        // Second sweep after confirmed abandon MUST be a clean no-op!
        let cloudSecond = StubCloudIngestTransport()
        let orgSecond = LiveDayOrganizer(
            decision2: StubDecision2Transport(responses: []),
            magpie: StubMagpieTransport(shouldFail: true),
            cloudSync: cloudSecond,
            vision: StubVisionExtractor(),
            prepareLedger: try StagedPrepareLedger(fileURL: ledgerURL),
            clock: { now + 700 }
        )
        await orgSecond.sweepExpiredPreparedMedia(includeCrashedUploads: true)
        #expect(cloudSecond.abandonedKeys.isEmpty)

        // P1-1: Active in-process upload exceeding 400s is NEVER swept by concurrent callers,
        // while restarting into a fresh process DOES sweep the crashed `.uploading` record!
        let liveLedger = try StagedPrepareLedger(fileURL: ledgerURL)
        await liveLedger.beginInProcess(prepareId: "slow-live-prep")
        try await liveLedger.recordKey(prepareId: "slow-live-prep", key: "thumbs/2026-12-29/slow.jpg", now: now)
        let activeEligible = await liveLedger.eligibleForSweep(now: now + 900, graceSec: 60, includeCrashedUploads: false)
        #expect(activeEligible.isEmpty)
        let afterCrashLedger = try StagedPrepareLedger(fileURL: ledgerURL)
        let crashedEligible = await afterCrashLedger.eligibleForSweep(now: now + 10, graceSec: 60, includeCrashedUploads: true)
        #expect(crashedEligible.map(\.prepareId) == ["slow-live-prep"])

        // P1-2: Unwritable ledger path fails closed BEFORE calling cloudSync.uploadMedia (0 PUTs!)
        let blockerFile = ledgerDir.appendingPathComponent("not-a-directory")
        try Data("block".utf8).write(to: blockerFile)
        let unwritableLedgerURL = blockerFile.appendingPathComponent("ledger.json")
        let unwritableLedger = try StagedPrepareLedger(fileURL: unwritableLedgerURL)
        let cloudBlocked = StubCloudIngestTransport()
        let orgBlocked = LiveDayOrganizer(
            decision2: StubDecision2Transport(responses: []),
            magpie: StubMagpieTransport(shouldFail: true),
            cloudSync: cloudBlocked,
            vision: StubVisionExtractor(),
            prepareLedger: unwritableLedger,
            clock: { now }
        )
        do {
            _ = try await orgBlocked.commitDay(
                request: DayOrganizeCommitRequest(
                    dayKey: "2026-12-29",
                    expectedLibraryId: "LIB-ALPHA/L0/040",
                    keepIds: ["LARGE_00/L0/001"],
                    deleteIds: [],
                    syncPolicy: "thumb_only",
                    story: analysisA.story,
                    scenes: [],
                    verdicts: [],
                    clusters: []
                ),
                photoLibrary: libA,
                deviceId: "mac-r5",
                bridgeSecret: secret
            )
            Issue.record("Expected persist failure before upload")
        } catch DayOrganizeError.cloudSyncFailed {
            #expect(cloudBlocked.uploadedKeys.isEmpty)
            #expect(await unwritableLedger.snapshot().isEmpty)
        }

        // P1-2: Corrupted ledger file throws StagedPrepareLedgerError.corruptedLedger and preserves file!
        let corruptURL = ledgerDir.appendingPathComponent("corrupt-ledger.json")
        let corruptPayload = Data("{not valid json".utf8)
        try corruptPayload.write(to: corruptURL)
        do {
            _ = try StagedPrepareLedger(fileURL: corruptURL)
            Issue.record("Expected StagedPrepareLedgerError.corruptedLedger")
        } catch StagedPrepareLedgerError.corruptedLedger {
            #expect((try? Data(contentsOf: corruptURL)) == corruptPayload)
        }
    }

    @Test("Round 6 P1-1 & P1-2: one-shot v0 ledger migration + zero-byte corruption + post-upload PhotoKit re-read")
    func round6LedgerMigrationAndPostUploadReread() async throws {
        let fm = FileManager.default
        let tempDir = fm.temporaryDirectory.appendingPathComponent("picky-r6-\(UUID().uuidString)")
        try fm.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: tempDir) }

        // P1-1a: Zero-byte ledger file MUST be treated as corrupted and preserved
        let zeroByteURL = tempDir.appendingPathComponent("zero.json")
        try Data().write(to: zeroByteURL)
        do {
            _ = try StagedPrepareLedger(fileURL: zeroByteURL, now: 2_000)
            Issue.record("Expected corruptedLedger for 0-byte file")
        } catch StagedPrepareLedgerError.corruptedLedger {
            #expect(fm.fileExists(atPath: zeroByteURL.path))
            #expect((try? Data(contentsOf: zeroByteURL))?.isEmpty == true)
        }

        // P1-1b: Legacy v0 ledger (`immediateAbandon`, no `state`/`lastActivityAt`/`proofExp`)
        // migrates one-shot into current schema with conservative post-migration proof window!
        let v0URL = tempDir.appendingPathComponent("v0-ledger.json")
        let v0Json = """
        [
          {"prepareId":"v0-live","keys":["thumbs/2026-12-29/live.jpg"],"createdAt":1000,"immediateAbandon":false},
          {"prepareId":"v0-abandon","keys":["thumbs/2026-12-29/dead.jpg"],"createdAt":1000,"immediateAbandon":true}
        ]
        """
        try Data(v0Json.utf8).write(to: v0URL)
        let migrated = try StagedPrepareLedger(fileURL: v0URL, now: 2_000)
        let snap = await migrated.snapshot()
        #expect(snap.count == 2)
        let liveItem = try #require(snap.first { $0.prepareId == "v0-live" })
        let abandonItem = try #require(snap.first { $0.prepareId == "v0-abandon" })
        #expect(liveItem.state == .prepared)
        #expect(liveItem.proofExp == 2_300)
        #expect(abandonItem.state == .abandoning)
        #expect(abandonItem.proofExp == nil)
        // Only v0-abandon is swept immediately at now=2000; v0-live is protected until 2300+60!
        #expect(await migrated.eligibleForSweep(now: 2_000, graceSec: 60).map(\.prepareId) == ["v0-abandon"])
        #expect(await migrated.eligibleForSweep(now: 2_360, graceSec: 60).map(\.prepareId) == ["v0-abandon", "v0-live"])
        // File on disk was atomically persisted in the new current format (directly decodable)!
        let rewrittenData = try Data(contentsOf: v0URL)
        let directDecoded = try JSONDecoder().decode([StagedPrepareLedgerEntry].self, from: rewrittenData)
        #expect(directDecoded.count == 2)

        // P1-2a: Long upload (T+0 -> T+240) where photo K (keep) and photo D (delete) become
        // favorited in PhotoKit mid-upload -> post-upload re-read catches BOTH, stamps fresh
        // metadata with post-upload syncedAt, moves D to skippedProtectedIds without uploading D,
        // and signs proofExp using post-upload time!
        let clockBox = TestClockBox(1_800_000_000)
        let lib = FakePhotoLibrary()
        lib.libId = "LIB-R6/L0/040"
        let ts = localTimestamp(year: 2026, month: 12, day: 29, hour: 12, minute: 0, second: 0)
        lib.assets["K1/L0/001"] = PhotoAssetRecord(
            localId: "K1/L0/001", filename: "K1.HEIC", creationTs: ts,
            pixelWidth: 4032, pixelHeight: 3024, isFavorite: false,
            isScreenshot: false, isLivePhoto: false, isUserAdjusted: false,
            canDelete: true, lat: nil, lng: nil
        )
        lib.assets["D1/L0/001"] = PhotoAssetRecord(
            localId: "D1/L0/001", filename: "D1.HEIC", creationTs: ts + 5,
            pixelWidth: 4032, pixelHeight: 3024, isFavorite: false,
            isScreenshot: false, isLivePhoto: false, isUserAdjusted: false,
            canDelete: true, lat: nil, lng: nil
        )
        lib.imageBytesByKey["K1/L0/001:512"] = Data("jpeg512-k1".utf8)
        lib.imageBytesByKey["D1/L0/001:512"] = Data("jpeg512-d1".utf8)

        let cloud = StubCloudIngestTransport()
        cloud.onBeforeUpload = { _ in
            // Simulate T+60s user favoriting K1 & D1 in Apple Photos, and upload finishing at T+240s!
            clockBox.set(1_800_000_240)
            lib.assets["K1/L0/001"] = PhotoAssetRecord(
                localId: "K1/L0/001", filename: "K1.HEIC", creationTs: ts,
                pixelWidth: 4032, pixelHeight: 3024, isFavorite: true,
                isScreenshot: false, isLivePhoto: false, isUserAdjusted: false,
                canDelete: true, lat: nil, lng: nil
            )
            lib.assets["D1/L0/001"] = PhotoAssetRecord(
                localId: "D1/L0/001", filename: "D1.HEIC", creationTs: ts + 5,
                pixelWidth: 4032, pixelHeight: 3024, isFavorite: true,
                isScreenshot: false, isLivePhoto: false, isUserAdjusted: false,
                canDelete: true, lat: nil, lng: nil
            )
        }
        let ledger = try StagedPrepareLedger(fileURL: tempDir.appendingPathComponent("r6-live.json"), now: 1_800_000_000)
        let org = LiveDayOrganizer(
            decision2: StubDecision2Transport(responses: []),
            magpie: StubMagpieTransport(shouldFail: true),
            cloudSync: cloud,
            vision: StubVisionExtractor(),
            prepareLedger: ledger,
            clock: { clockBox.now() }
        )
        let res = try await org.commitDay(
            request: DayOrganizeCommitRequest(
                dayKey: "2026-12-29",
                expectedLibraryId: "LIB-R6/L0/040",
                keepIds: ["K1/L0/001"],
                deleteIds: ["D1/L0/001"],
                syncPolicy: "thumb_only",
                story: DayOrganizeStoryDraft(
                    title: "长上传测试", body: "正文", placeSummary: nil,
                    keyActivities: [], moodTags: [], highlightIds: ["K1/L0/001"],
                    model: "auto/gpt-6.1-terra", tier: "standard"
                ),
                scenes: [],
                verdicts: [],
                clusters: []
            ),
            photoLibrary: lib,
            deviceId: "mac-r6",
            bridgeSecret: "r6-secret"
        )
        #expect(res.skippedProtectedIds == ["D1/L0/001"])
        #expect(res.stagedDeleteCount == 0)
        #expect(res.stagedMedia.map { $0.photoId } == ["K1/L0/001"])
        let kSeed = try #require(res.seedPhotos.first { $0.localId == "K1/L0/001" })
        let dSeed = try #require(res.seedPhotos.first { $0.localId == "D1/L0/001" })
        #expect(kSeed.isFavorite == 1)
        #expect(dSeed.isFavorite == 1)
        #expect(kSeed.syncedAt == 1_800_000_240)
        #expect(dSeed.syncedAt == 1_800_000_240)
        let proof = try #require(res.prepareProof)
        #expect(proof.exp == 1_800_000_540)

        // P1-2b: Asset removed/moved day mid-upload MUST fail closed with snapshotDrift & abandon keys!
        let cloudDrift = StubCloudIngestTransport()
        cloudDrift.onBeforeUpload = { _ in
            lib.assets.removeValue(forKey: "D1/L0/001")
        }
        let ledgerDrift = try StagedPrepareLedger(fileURL: tempDir.appendingPathComponent("r6-drift.json"), now: 1_800_000_300)
        let orgDrift = LiveDayOrganizer(
            decision2: StubDecision2Transport(responses: []),
            magpie: StubMagpieTransport(shouldFail: true),
            cloudSync: cloudDrift,
            vision: StubVisionExtractor(),
            prepareLedger: ledgerDrift,
            clock: { 1_800_000_300 }
        )
        do {
            _ = try await orgDrift.commitDay(
                request: DayOrganizeCommitRequest(
                    dayKey: "2026-12-29",
                    expectedLibraryId: "LIB-R6/L0/040",
                    keepIds: ["K1/L0/001"],
                    deleteIds: ["D1/L0/001"],
                    syncPolicy: "thumb_only",
                    story: DayOrganizeStoryDraft(
                        title: "漂移测试", body: "正文", placeSummary: nil,
                        keyActivities: [], moodTags: [], highlightIds: ["K1/L0/001"],
                        model: "auto/gpt-6.1-terra", tier: "standard"
                    ),
                    scenes: [],
                    verdicts: [],
                    clusters: []
                ),
                photoLibrary: lib,
                deviceId: "mac-r6",
                bridgeSecret: "r6-secret"
            )
            Issue.record("Expected snapshotDrift when reviewed asset disappears mid-upload")
        } catch DayOrganizeError.snapshotDrift {
            #expect(!cloudDrift.uploadedKeys.isEmpty)
            #expect(Set(cloudDrift.abandonedKeys) == Set(cloudDrift.uploadedKeys))
        }
    }

    @Test("GET /days/calendar supports month/year filtering & availableYears, and GET /assets/feed supports untilDay & scoped snapshots")
    func calendarScopeAndFeedUntilDay() async throws {
        let secret = "cal-scope-secret"
        let now: Int64 = 1_800_000_000
        let lib = FakePhotoLibrary()
        let tsDec29 = localTimestamp(year: 2026, month: 12, day: 29, hour: 12, minute: 0, second: 0)
        let tsDec14 = localTimestamp(year: 2026, month: 12, day: 14, hour: 9, minute: 0, second: 0)
        let tsNov03 = localTimestamp(year: 2026, month: 11, day: 3, hour: 15, minute: 0, second: 0)
        let ts2025 = localTimestamp(year: 2025, month: 6, day: 20, hour: 18, minute: 0, second: 0)

        lib.assets["DEC29/L0/001"] = PhotoAssetRecord(localId: "DEC29/L0/001", filename: "1.HEIC", creationTs: tsDec29, pixelWidth: 4032, pixelHeight: 3024, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil)
        lib.assets["DEC14/L0/001"] = PhotoAssetRecord(localId: "DEC14/L0/001", filename: "2.HEIC", creationTs: tsDec14, pixelWidth: 4032, pixelHeight: 3024, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil)
        lib.assets["NOV03/L0/001"] = PhotoAssetRecord(localId: "NOV03/L0/001", filename: "3.HEIC", creationTs: tsNov03, pixelWidth: 4032, pixelHeight: 3024, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil)
        lib.assets["Y2025/L0/001"] = PhotoAssetRecord(localId: "Y2025/L0/001", filename: "4.HEIC", creationTs: ts2025, pixelWidth: 4032, pixelHeight: 3024, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil)

        let router = BridgeRouter(deviceId: "mac-cal", bridgeSecret: secret, photoLibrary: lib, clock: { now })
        let token = try BridgeAuth.mintSessionToken(
            claims: BridgeSessionClaims(sub: "u", deviceId: "mac-cal", exp: now + 600),
            secret: secret
        )

        // Invalid month/year/untilDay (including double-dash, trailing-dash, and out-of-range years) return 400
        for badM in ["2026-13", "2026--12", "2026-12-", "1899-12", "2201-01"] {
            let badMonth = await router.handle(HTTPRequestData(method: "GET", path: "/days/calendar", query: ["month": badM], headers: ["authorization": "Bearer \(token)"], body: Data()))
            #expect(badMonth.status == 400)
        }
        for badY in ["abc", "1899", "2201", "2026-"] {
            let badYear = await router.handle(HTTPRequestData(method: "GET", path: "/days/calendar", query: ["year": badY], headers: ["authorization": "Bearer \(token)"], body: Data()))
            #expect(badYear.status == 400)
        }
        let mismatch = await router.handle(HTTPRequestData(method: "GET", path: "/days/calendar", query: ["year": "2025", "month": "2026-12"], headers: ["authorization": "Bearer \(token)"], body: Data()))
        #expect(mismatch.status == 400)
        for badU in ["2026-02-30", "1899-12-31", "2026--12-01", "2201-01-01"] {
            let badUntil = await router.handle(HTTPRequestData(method: "GET", path: "/assets/feed", query: ["untilDay": badU], headers: ["authorization": "Bearer \(token)"], body: Data()))
            #expect(badUntil.status == 400)
        }

        // P2-1: DST midnight spring-forward (`America/Sao_Paulo` 2018-11-04 skips 00:00 -> 01:00)
        // MUST end at exact 2018-11-05 00:00:00 -0200 (NEVER 01:00:00!)
        var saoPauloCal = Calendar(identifier: .gregorian)
        saoPauloCal.timeZone = try #require(TimeZone(identifier: "America/Sao_Paulo"))
        let dstInterval = try #require(LivePhotoKitAdapter.localDayInterval(for: "2018-11-04", calendar: saoPauloCal))
        let endParts = saoPauloCal.dateComponents([.year, .month, .day, .hour, .minute, .second], from: dstInterval.end)
        #expect(endParts.year == 2018)
        #expect(endParts.month == 11)
        #expect(endParts.day == 5)
        #expect(endParts.hour == 0)
        #expect(endParts.minute == 0)
        #expect(endParts.second == 0)

        // P1-2: Pre-1970 negative timestamp + explicit authoritative dayKey & captureTzOffset in feed
        let ts1965: Double = -149_169_600 // 1965-04-10T12:00:00Z
        lib.assets["OLD1965/L0/001"] = PhotoAssetRecord(
            localId: "OLD1965/L0/001", filename: "OLD.JPG", creationTs: ts1965,
            dayKey: "1965-04-10", captureTzOffset: 28800,
            pixelWidth: 2000, pixelHeight: 1500, isFavorite: false, isScreenshot: false,
            isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil
        )

        // Month scope returns only 2026-12 days + all availableYears
        let decResp = await router.handle(HTTPRequestData(method: "GET", path: "/days/calendar", query: ["month": "2026-12"], headers: ["authorization": "Bearer \(token)"], body: Data()))
        #expect(decResp.status == 200)
        let decJson = try #require(try JSONSerialization.jsonObject(with: decResp.body) as? [String: Any])
        #expect(decJson["availableYears"] as? [Int] == [2026, 2025, 1965])
        let decItems = try #require(decJson["items"] as? [[String: Any]])
        #expect(decItems.compactMap { $0["dayKey"] as? String } == ["2026-12-29", "2026-12-14"])

        // Year scope returns all 2026 days
        let yearResp = await router.handle(HTTPRequestData(method: "GET", path: "/days/calendar", query: ["year": "2026"], headers: ["authorization": "Bearer \(token)"], body: Data()))
        #expect(yearResp.status == 200)
        let yearJson = try #require(try JSONSerialization.jsonObject(with: yearResp.body) as? [String: Any])
        let yearItems = try #require(yearJson["items"] as? [[String: Any]])
        #expect(yearItems.compactMap { $0["dayKey"] as? String } == ["2026-12-29", "2026-12-14", "2026-11-03"])

        // Feed untilDay=2026-12-14 skips DEC29, includes authoritative dayKey + captureTzOffset, and isolates snapshot scope
        let feedResp = await router.handle(HTTPRequestData(method: "GET", path: "/assets/feed", query: ["offset": "0", "limit": "2", "untilDay": "2026-12-14"], headers: ["authorization": "Bearer \(token)"], body: Data()))
        #expect(feedResp.status == 200)
        let feedJson = try #require(try JSONSerialization.jsonObject(with: feedResp.body) as? [String: Any])
        let feedItems = try #require(feedJson["items"] as? [[String: Any]])
        let snapId = try #require(feedJson["snapshotId"] as? String)
        #expect(feedItems.compactMap { $0["localId"] as? String } == ["DEC14/L0/001", "NOV03/L0/001"])
        #expect(feedItems.first?["dayKey"] as? String == "2026-12-14")
        #expect(feedItems.first?["captureTzOffset"] as? Int != nil)
        #expect(feedJson["totalCount"] as? Int == 4)
        #expect(feedJson["hasMore"] as? Bool == true)

        // Reusing `untilDay` snapshot WITHOUT `untilDay` MUST return 409 SNAPSHOT_EXPIRED!
        let crossScope = await router.handle(HTTPRequestData(method: "GET", path: "/assets/feed", query: ["offset": "2", "limit": "2", "snapshot": snapId], headers: ["authorization": "Bearer \(token)"], body: Data()))
        #expect(crossScope.status == 409)

        // Continuing with same `untilDay` succeeds and yields Y2025 + pre-1970 OLD1965 with preserved negative creationTs & dayKey!
        let page2 = await router.handle(HTTPRequestData(method: "GET", path: "/assets/feed", query: ["offset": "2", "limit": "2", "snapshot": snapId, "untilDay": "2026-12-14"], headers: ["authorization": "Bearer \(token)"], body: Data()))
        #expect(page2.status == 200)
        let page2Json = try #require(try JSONSerialization.jsonObject(with: page2.body) as? [String: Any])
        let page2Items = try #require(page2Json["items"] as? [[String: Any]])
        #expect(page2Items.compactMap { $0["localId"] as? String } == ["Y2025/L0/001", "OLD1965/L0/001"])
        #expect(page2Items.last?["dayKey"] as? String == "1965-04-10")
        #expect(page2Items.last?["captureTzOffset"] as? Int == 28800)
        #expect(page2Items.last?["creationTs"] as? Double == ts1965)

        // Multi-photo calendar collage previews: diverse burst deduplication + favorite preference + <=4 cap
        let multiCandidates: [LivePhotoKitAdapter.CalendarPreviewCandidate] = [
            .init(localId: "B1", burstId: "burst-a", isFavorite: false),
            .init(localId: "B2", burstId: "burst-a", isFavorite: true),
            .init(localId: "B3", burstId: "burst-a", isFavorite: false),
            .init(localId: "S1", burstId: nil, isFavorite: false),
            .init(localId: "S2", burstId: nil, isFavorite: true),
            .init(localId: "S3", burstId: nil, isFavorite: false),
            .init(localId: "S4", burstId: nil, isFavorite: false),
        ]
        let picked = LivePhotoKitAdapter.selectCalendarPreviewIds(from: multiCandidates, maxCount: 4)
        #expect(picked.count == 4)
        #expect(picked.first == "B2")
        #expect(picked.contains("S2"))
        #expect(!picked.contains("B1"))
        #expect(!picked.contains("B3"))

        // Single huge burst with favorite at the end promotes favorite to index 0 before evenly-spaced backfill
        let singleBurst = (1...6).map {
            LivePhotoKitAdapter.CalendarPreviewCandidate(localId: "F\($0)", burstId: "same", isFavorite: $0 == 6)
        }
        let burstPicked = LivePhotoKitAdapter.selectCalendarPreviewIds(from: singleBurst, maxCount: 4)
        #expect(burstPicked.count == 4)
        #expect(Set(burstPicked).count == 4)
        #expect(burstPicked.first == "F6")

        // <= 4 photos still promotes favorite to index 0 for single-photo / year covers
        let smallDay: [LivePhotoKitAdapter.CalendarPreviewCandidate] = [
            .init(localId: "M1", burstId: nil, isFavorite: false),
            .init(localId: "M2", burstId: nil, isFavorite: true),
            .init(localId: "M3", burstId: nil, isFavorite: false),
        ]
        #expect(LivePhotoKitAdapter.selectCalendarPreviewIds(from: smallDay, maxCount: 4) == ["M2", "M1", "M3"])

        // <= 4 mixed burst + solo puts favorite burst representative AND solo photo ahead of burst backfill
        let smallMixedBurst: [LivePhotoKitAdapter.CalendarPreviewCandidate] = [
            .init(localId: "B1", burstId: "burst-a", isFavorite: false),
            .init(localId: "B2", burstId: "burst-a", isFavorite: true),
            .init(localId: "B3", burstId: "burst-a", isFavorite: false),
            .init(localId: "S1", burstId: nil, isFavorite: false),
        ]
        #expect(
            LivePhotoKitAdapter.selectCalendarPreviewIds(from: smallMixedBurst, maxCount: 4)
                == ["B2", "S1", "B1", "B3"]
        )

        // Month calendar signs all <=4 previews while year calendar omits redundant preview* arrays
        for i in 2...5 {
            lib.assets["DEC14_EXTRA_\(i)/L0/001"] = PhotoAssetRecord(
                localId: "DEC14_EXTRA_\(i)/L0/001", filename: "E\(i).JPG",
                creationTs: 1_797_240_000 + Double(i * 600),
                dayKey: "2026-12-14", captureTzOffset: 28800,
                pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false,
                isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil
            )
        }
        let multiMonthResp = await router.handle(HTTPRequestData(method: "GET", path: "/days/calendar", query: ["month": "2026-12"], headers: ["authorization": "Bearer \(token)"], body: Data()))
        let multiMonthJson = try #require(try JSONSerialization.jsonObject(with: multiMonthResp.body) as? [String: Any])
        let multiMonthItems = try #require(multiMonthJson["items"] as? [[String: Any]])
        let dec14Month = try #require(multiMonthItems.first(where: { ($0["dayKey"] as? String) == "2026-12-14" }))
        let dec14Ids = try #require(dec14Month["previewLocalIds"] as? [String])
        let dec14Paths = try #require(dec14Month["previewSignedThumbPaths"] as? [String])
        #expect(dec14Ids.count == 4)
        #expect(dec14Paths.count == 4)
        #expect(dec14Month["coverLocalId"] as? String == dec14Ids.first)

        let compactYearResp = await router.handle(HTTPRequestData(method: "GET", path: "/days/calendar", query: ["year": "2026"], headers: ["authorization": "Bearer \(token)"], body: Data()))
        let compactYearJson = try #require(try JSONSerialization.jsonObject(with: compactYearResp.body) as? [String: Any])
        let compactYearItems = try #require(compactYearJson["items"] as? [[String: Any]])
        let dec14Year = try #require(compactYearItems.first(where: { ($0["dayKey"] as? String) == "2026-12-14" }))
        #expect(dec14Year["previewLocalIds"] == nil)
        #expect(dec14Year["previewSignedThumbPaths"] == nil)
        #expect(dec14Year["coverLocalId"] as? String != nil)
    }
}
