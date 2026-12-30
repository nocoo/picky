import CoreGraphics
import Foundation
import ImageIO
import Photos
import Testing
import UniformTypeIdentifiers
@testable import BridgeCore

final class FakePhotoLibrary: PhotoLibraryPort, @unchecked Sendable {
    var authStatus: PhotoAuthStatus = .authorized
    var libId: String? = "LIB-TEST-001/L0/040"
    var assets: [String: PhotoAssetRecord] = [:]
    var imageBytesByKey: [String: Data] = [:]
    var deletedCalls: [[String]] = []
    var onDeleteStarted: (@Sendable () -> Void)?
    var deleteContinuation: CheckedContinuation<Void, Never>?

    func authorizationStatus() -> PhotoAuthStatus {
        authStatus
    }

    func libraryIdentifier() -> String? {
        libId
    }

    func totalAssetCount() -> Int {
        assets.count
    }

    func fetchAssets(byLocalIds ids: [String]) -> [PhotoAssetRecord] {
        ids.compactMap { assets[$0] }
    }

    func fetchRecentAssets(days: Int) -> [PhotoAssetRecord] {
        Array(assets.values).sorted { $0.creationTs > $1.creationTs }
    }

    var snapshots: [String: (scope: String, items: [PhotoAssetRecord])] = [:]

    func fetchAssetFeed(
        offset: Int,
        limit: Int,
        snapshotId: String?,
        untilDay: String? = nil
    ) throws -> AssetFeedPage {
        let scope = untilDay ?? ""
        let resolvedId: String
        let ordered: [PhotoAssetRecord]
        if offset > 0, let snapshotId {
            guard let cached = snapshots[snapshotId], cached.scope == scope else {
                throw BridgeFeedError.snapshotExpired
            }
            resolvedId = snapshotId
            ordered = cached.items
        } else {
            let cal = Calendar.autoupdatingCurrent
            let filtered: [PhotoAssetRecord]
            if let untilDay {
                filtered = Array(assets.values).filter { asset in
                    let c = cal.dateComponents([.year, .month, .day], from: Date(timeIntervalSince1970: asset.creationTs))
                    guard let y = c.year, let m = c.month, let d = c.day else { return false }
                    return String(format: "%04d-%02d-%02d", y, m, d) <= untilDay
                }
            } else {
                filtered = Array(assets.values)
            }
            ordered = filtered.sorted { $0.creationTs > $1.creationTs }
            resolvedId = "snap-\(snapshots.count + 1)"
            snapshots[resolvedId] = (scope: scope, items: ordered)
        }
        let start = min(max(0, offset), ordered.count)
        let end = min(start + max(0, limit), ordered.count)
        let slice = start < end ? Array(ordered[start..<end]) : []
        return AssetFeedPage(totalCount: ordered.count, snapshotId: resolvedId, items: slice)
    }

    func fetchAssets(forDay dayKey: String) -> [PhotoAssetRecord] {
        let cal = Calendar.autoupdatingCurrent
        return Array(assets.values)
            .filter { asset in
                let c = cal.dateComponents([.year, .month, .day], from: Date(timeIntervalSince1970: asset.creationTs))
                guard let y = c.year, let m = c.month, let d = c.day else { return false }
                return String(format: "%04d-%02d-%02d", y, m, d) == dayKey
            }
            .sorted { $0.creationTs < $1.creationTs }
    }

    func fetchDayCalendar(
        offset: Int,
        limit: Int,
        around: String? = nil,
        year: Int? = nil,
        month: String? = nil
    ) -> DayCalendarPage {
        let cal = Calendar.autoupdatingCurrent
        let sorted = Array(assets.values).sorted { $0.creationTs > $1.creationTs }
        var orderedKeys: [String] = []
        var bucketsDesc: [String: [LivePhotoKitAdapter.CalendarPreviewCandidate]] = [:]
        var latestTs: [String: Double] = [:]
        for asset in sorted {
            let c = cal.dateComponents([.year, .month, .day], from: Date(timeIntervalSince1970: asset.creationTs))
            guard let y = c.year, let m = c.month, let d = c.day else { continue }
            let key = String(format: "%04d-%02d-%02d", y, m, d)
            let candidate = LivePhotoKitAdapter.CalendarPreviewCandidate(
                localId: asset.localId,
                burstId: asset.burstId,
                isFavorite: asset.isFavorite
            )
            if bucketsDesc[key] == nil {
                orderedKeys.append(key)
                latestTs[key] = asset.creationTs
                bucketsDesc[key] = [candidate]
            } else {
                bucketsDesc[key]!.append(candidate)
            }
        }
        let all = orderedKeys.compactMap { k -> DayCalendarSummary? in
            guard let desc = bucketsDesc[k], !desc.isEmpty, let ts = latestTs[k] else { return nil }
            let previews = LivePhotoKitAdapter.selectCalendarPreviewIds(from: Array(desc.reversed()), maxCount: 4)
            return DayCalendarSummary(
                dayKey: k,
                photoCount: desc.count,
                coverLocalId: previews.first ?? desc[0].localId,
                previewLocalIds: previews,
                latestTs: ts
            )
        }
        let availableYears = Array(Set(all.compactMap { Int($0.dayKey.prefix(4)) })).sorted(by: >)
        if let month {
            let filtered = all.filter { $0.dayKey.hasPrefix("\(month)-") }
            return DayCalendarPage(totalDays: filtered.count, items: filtered, availableYears: availableYears)
        }
        if let year {
            let filtered = all.filter { $0.dayKey.hasPrefix(String(format: "%04d-", year)) }
            return DayCalendarPage(totalDays: filtered.count, items: filtered, availableYears: availableYears)
        }
        let start = min(max(0, offset), all.count)
        let end = min(start + max(0, limit), all.count)
        var aroundIndex: Int? = nil
        var newerDayKey: String? = nil
        var olderDayKey: String? = nil
        if let around, let idx = all.firstIndex(where: { $0.dayKey == around }) {
            aroundIndex = idx
            newerDayKey = idx > 0 ? all[idx - 1].dayKey : nil
            olderDayKey = idx + 1 < all.count ? all[idx + 1].dayKey : nil
        }
        return DayCalendarPage(
            totalDays: all.count,
            items: start < end ? Array(all[start..<end]) : [],
            aroundIndex: aroundIndex,
            newerDayKey: newerDayKey,
            olderDayKey: olderDayKey,
            availableYears: availableYears
        )
    }

    func renderImage(localId: String, size: BridgeImageSize, allowNetwork: Bool) async throws -> RenderedMedia {
        guard let data = imageBytesByKey["\(localId):\(size.rawValue)"] else {
            throw BridgeMediaError.notFound
        }
        return RenderedMedia(data: data, contentType: "image/jpeg")
    }

    func deleteAssets(localIds: [String], protectedIds: Set<String>) async throws -> DeleteExecutionResult {
        if let onStart = onDeleteStarted {
            onStart()
            await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
                self.deleteContinuation = cont
            }
        }
        let fetched = localIds.compactMap { assets[$0] }
        let guarded = DeleteSafetyGuard.filterDeletable(
            requestedIds: localIds,
            fetchedAssets: fetched,
            protectedIds: protectedIds
        )
        if !guarded.deletableIds.isEmpty {
            deletedCalls.append(guarded.deletableIds)
            for id in guarded.deletableIds {
                assets.removeValue(forKey: id)
            }
        }
        return DeleteExecutionResult(deletedIds: guarded.deletableIds, skippedIds: guarded.skippedIds)
    }
}

final class FakeDeleteGrantVerifier: DeleteGrantVerifier, @unchecked Sendable {
    private let lock = NSLock()
    private var nextResult: GrantConsumeResult = .approved(executionNonce: "nonce-test-001")
    private var _consumeCalls: Int = 0

    var consumeCalls: Int {
        lock.withLock { _consumeCalls }
    }

    func setResult(_ result: GrantConsumeResult) {
        lock.withLock {
            nextResult = result
        }
    }

    private func recordAndReadResult() -> GrantConsumeResult {
        lock.withLock {
            _consumeCalls += 1
            return nextResult
        }
    }

    func consumeGrant(
        jobId: Int,
        deviceId: String,
        libraryId: String,
        executionToken: String,
        localIds: [String],
        protectedIds: [String]
    ) async -> GrantConsumeResult {
        recordAndReadResult()
    }
}

@Suite("BridgeRouter, Transcoder, HTTP Parser, and StateStore")
struct BridgeRouterTests {
    private let secret = String(repeating: "c", count: 64)
    private let nowSec: Int64 = 1_735_344_000

    private func makeRouter(
        verifier: DeleteGrantVerifier? = FakeDeleteGrantVerifier(),
        ledgerURL: URL? = nil
    ) -> (BridgeRouter, FakePhotoLibrary) {
        let lib = FakePhotoLibrary()
        lib.assets["A1/L0/001"] = PhotoAssetRecord(
            localId: "A1/L0/001",
            filename: "IMG_0001.HEIC",
            creationTs: 1_735_340_000,
            pixelWidth: 4032,
            pixelHeight: 3024,
            isFavorite: false,
            isScreenshot: false,
            isLivePhoto: true,
            isUserAdjusted: false,
            canDelete: true,
            lat: 39.92,
            lng: 116.44
        )
        lib.assets["DOC/L0/001"] = PhotoAssetRecord(
            localId: "DOC/L0/001",
            filename: "IMG_DOC.JPG",
            creationTs: 1_735_340_050,
            pixelWidth: 3024,
            pixelHeight: 4032,
            isFavorite: false,
            isScreenshot: false,
            isLivePhoto: false,
            isUserAdjusted: false,
            canDelete: true,
            lat: nil,
            lng: nil
        )
        lib.assets["FAV/L0/001"] = PhotoAssetRecord(
            localId: "FAV/L0/001",
            filename: "IMG_FAV.HEIC",
            creationTs: 1_735_340_100,
            pixelWidth: 4032,
            pixelHeight: 3024,
            isFavorite: true,
            isScreenshot: false,
            isLivePhoto: false,
            isUserAdjusted: false,
            canDelete: true,
            lat: nil,
            lng: nil
        )
        lib.assets["ADJ/L0/001"] = PhotoAssetRecord(
            localId: "ADJ/L0/001",
            filename: "IMG_ADJ.HEIC",
            creationTs: 1_735_340_200,
            pixelWidth: 4032,
            pixelHeight: 3024,
            isFavorite: false,
            isScreenshot: false,
            isLivePhoto: false,
            isUserAdjusted: true,
            canDelete: true,
            lat: nil,
            lng: nil
        )
        lib.assets["RO/L0/001"] = PhotoAssetRecord(
            localId: "RO/L0/001",
            filename: "IMG_RO.JPG",
            creationTs: 1_735_340_300,
            pixelWidth: 1080,
            pixelHeight: 1920,
            isFavorite: false,
            isScreenshot: false,
            isLivePhoto: false,
            isUserAdjusted: false,
            canDelete: false,
            lat: nil,
            lng: nil
        )
        lib.imageBytesByKey["A1/L0/001:1024"] = Data([0xFF, 0xD8, 0xFF, 0xD9])

        let router = BridgeRouter(
            deviceId: "mac-m5",
            bridgeSecret: secret,
            photoLibrary: lib,
            grantVerifier: verifier,
            ledgerURL: ledgerURL,
            clock: { [nowSec] in nowSec }
        )
        return (router, lib)
    }

    @Test("OPTIONS preflight allows trusted Origin with PNA header and blocks unknown Origin")
    func optionsPreflight() async {
        let (router, _) = makeRouter()
        let ok = await router.handle(
            HTTPRequestData(
                method: "OPTIONS",
                path: "/health",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai"],
                body: Data()
            )
        )
        #expect(ok.status == 204)
        #expect(ok.headers["Access-Control-Allow-Origin"] == "https://picky.dev.hexly.ai")
        #expect(ok.headers["Access-Control-Allow-Private-Network"] == "true")

        let evil = await router.handle(
            HTTPRequestData(
                method: "OPTIONS",
                path: "/health",
                query: [:],
                headers: ["origin": "https://evil.example"],
                body: Data()
            )
        )
        #expect(evil.status == 403)
        #expect(evil.headers["Access-Control-Allow-Origin"] == nil)
    }

    @Test("POST /media/sign issues 5-minute signed URLs consumed verbatim through HTTP parser with dynamic max-age")
    func mediaSignToImageEndToEnd() async throws {
        let (_, lib) = makeRouter()
        final class MutableClock: @unchecked Sendable {
            private let lock = NSLock()
            var now: Int64
            init(_ start: Int64) { self.now = start }
            func read() -> Int64 { lock.lock(); defer { lock.unlock() }; return now }
            func advance(by delta: Int64) { lock.lock(); defer { lock.unlock() }; now += delta }
        }
        let clock = MutableClock(nowSec)
        let router = BridgeRouter(
            deviceId: "mac-m5",
            bridgeSecret: secret,
            photoLibrary: lib,
            clock: { clock.read() }
        )
        let signPayload = try JSONSerialization.data(withJSONObject: [
            "items": [["localId": "A1/L0/001", "size": "1024", "allowNetwork": false]],
        ])

        // Requires Bearer token
        let unauth = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/media/sign",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai"],
                body: signPayload
            )
        )
        #expect(unauth.status == 401)

        let token = try BridgeAuth.mintSessionToken(
            claims: BridgeSessionClaims(sub: "nocoo@gmail.com", deviceId: "mac-m5", exp: nowSec + 3600),
            secret: secret
        )
        let signRes = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/media/sign",
                query: [:],
                headers: [
                    "origin": "https://picky.dev.hexly.ai",
                    "authorization": "Bearer \(token)",
                ],
                body: signPayload
            )
        )
        #expect(signRes.status == 200)
        let body = try JSONSerialization.jsonObject(with: signRes.body) as? [String: Any]
        let items = body?["items"] as? [[String: Any]]
        let signed = items?.first
        let exp = signed?["exp"] as? Int64 ?? 0
        let signedPath = signed?["path"] as? String ?? ""
        #expect(exp == nowSec + 300)
        #expect(signedPath.hasPrefix("/assets/A1%2FL0%2F001/image?"))

        // Advance clock by 45s and consume the exact returned path through HTTP wire parser -> Router
        clock.advance(by: 45)
        let rawWire = Data("GET \(signedPath) HTTP/1.1\r\nHost: picky-bridge.dev.hexly.ai\r\nOrigin: https://picky.dev.hexly.ai\r\n\r\n".utf8)
        guard case .parsed(let parsedReq) = LoopbackHTTPServer.parseHTTPRequest(rawWire) else {
            Issue.record("Failed to parse signed path wire request: \(signedPath)")
            return
        }
        let imgRes = await router.handle(parsedReq)
        #expect(imgRes.status == 200)
        #expect(imgRes.headers["Cache-Control"] == "private, max-age=255")
        #expect(imgRes.body == Data([0xFF, 0xD8, 0xFF, 0xD9]))
    }

    @Test("POST /delete-jobs/execute verifies signed grant, enforces fail-closed guard, is idempotent per executionToken, and exposes status & exists")
    func deleteExecutionSafetyGuard() async throws {
        let (router, lib) = makeRouter()
        let token = try BridgeAuth.mintSessionToken(
            claims: BridgeSessionClaims(sub: "nocoo@gmail.com", deviceId: "mac-m5", exp: nowSec + 3600),
            secret: secret
        )

        // Missing grant / protectedIds -> 400 fail-closed
        let missingProtected = try JSONSerialization.data(withJSONObject: [
            "localIds": ["A1/L0/001"],
        ])
        let badReq = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/execute",
                query: [:],
                headers: [
                    "origin": "https://picky.dev.hexly.ai",
                    "authorization": "Bearer \(token)",
                ],
                body: missingProtected
            )
        )
        #expect(badReq.status == 400)
        #expect(badReq.headers["X-Picky-Bridge"] == "1")

        let localIds = ["A1/L0/001", "DOC/L0/001", "FAV/L0/001", "ADJ/L0/001", "RO/L0/001"]
        let protectedIds = ["DOC/L0/001"]
        let execToken = "exec-tok-swift-1"

        // Expired grant -> 409 GRANT_EXPIRED before PhotoKit
        let expiredSig = BridgeAuth.signDeleteGrant(
            deviceId: "mac-m5",
            jobId: 42,
            executionToken: execToken,
            localIds: localIds,
            protectedIds: protectedIds,
            exp: nowSec - 1,
            secret: secret
        )
        let expiredPayload = try JSONSerialization.data(withJSONObject: [
            "grantVersion": 3,
            "deviceId": "mac-m5",
            "jobId": 42,
            "executionToken": execToken,
            "grantExp": nowSec - 1,
            "grantSig": expiredSig,
            "localIds": localIds,
            "protectedIds": protectedIds,
        ])
        let expiredRes = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/execute",
                query: [:],
                headers: [
                    "origin": "https://picky.dev.hexly.ai",
                    "authorization": "Bearer \(token)",
                ],
                body: expiredPayload
            )
        )
        #expect(expiredRes.status == 409)
        #expect(lib.deletedCalls.isEmpty)

        // Tampered grant (protectedIds stripped) -> 403 INVALID_GRANT before PhotoKit
        let validExp = nowSec + 30
        let validSig = BridgeAuth.signDeleteGrant(
            deviceId: "mac-m5",
            jobId: 42,
            executionToken: execToken,
            localIds: localIds,
            protectedIds: protectedIds,
            exp: validExp,
            secret: secret
        )
        let tamperedPayload = try JSONSerialization.data(withJSONObject: [
            "grantVersion": 3,
            "deviceId": "mac-m5",
            "jobId": 42,
            "executionToken": execToken,
            "grantExp": validExp,
            "grantSig": validSig,
            "localIds": localIds,
            "protectedIds": [String](),
        ])
        let tamperedRes = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/execute",
                query: [:],
                headers: [
                    "origin": "https://picky.dev.hexly.ai",
                    "authorization": "Bearer \(token)",
                ],
                body: tamperedPayload
            )
        )
        #expect(tamperedRes.status == 403)
        #expect(lib.deletedCalls.isEmpty)

        // P1-3 + P2-4: Legacy v1/v2 grant (missing grantVersion=3) MUST be rejected with 400!
        let legacyPayload = try JSONSerialization.data(withJSONObject: [
            "grantVersion": 2,
            "deviceId": "mac-m5",
            "jobId": 42,
            "executionToken": execToken,
            "grantExp": validExp,
            "grantSig": validSig,
            "localIds": localIds,
            "protectedIds": protectedIds,
        ])
        let legacyRes = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/execute",
                query: [:],
                headers: [
                    "origin": "https://picky.dev.hexly.ai",
                    "authorization": "Bearer \(token)",
                ],
                body: legacyPayload
            )
        )
        #expect(legacyRes.status == 400)
        #expect(lib.deletedCalls.isEmpty)

        // Valid signed Protocol v3 grant -> executes once, returns signed completionProof & executedAtMs!
        let payload = try JSONSerialization.data(withJSONObject: [
            "grantVersion": 3,
            "deviceId": "mac-m5",
            "jobId": 42,
            "executionToken": execToken,
            "grantExp": validExp,
            "grantSig": validSig,
            "localIds": localIds,
            "protectedIds": protectedIds,
        ])
        let ok = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/execute",
                query: [:],
                headers: [
                    "origin": "https://picky.dev.hexly.ai",
                    "authorization": "Bearer \(token)",
                ],
                body: payload
            )
        )
        #expect(ok.status == 200)
        #expect(ok.headers["X-Picky-Bridge"] == "1")
        #expect(lib.deletedCalls == [["A1/L0/001"]])
        let json = try JSONSerialization.jsonObject(with: ok.body) as? [String: Any]
        #expect(json?["deletedIds"] as? [String] == ["A1/L0/001"])
        #expect(json?["executionNonce"] as? String == "nonce-test-001")
        #expect((json?["executedAtMs"] as? NSNumber)?.int64Value == nowSec * 1000)
        #expect((json?["completionProof"] as? String)?.isEmpty == false)
        let skipped = json?["skippedIds"] as? [String] ?? []
        #expect(Set(skipped) == Set(["DOC/L0/001", "FAV/L0/001", "ADJ/L0/001", "RO/L0/001"]))

        // Replaying the same executionToken returns the cached ledger result WITHOUT invoking PhotoKit again!
        let replay = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/execute",
                query: [:],
                headers: [
                    "origin": "https://picky.dev.hexly.ai",
                    "authorization": "Bearer \(token)",
                ],
                body: payload
            )
        )
        #expect(replay.status == 200)
        #expect(lib.deletedCalls.count == 1)

        // GET /delete-jobs/status/:executionToken reports the completed outcome
        let statusRes = await router.handle(
            HTTPRequestData(
                method: "GET",
                path: "/delete-jobs/status/\(execToken)",
                query: [:],
                headers: [
                    "origin": "https://picky.dev.hexly.ai",
                    "authorization": "Bearer \(token)",
                ],
                body: Data()
            )
        )
        #expect(statusRes.status == 200)
        let statusJson = try JSONSerialization.jsonObject(with: statusRes.body) as? [String: Any]
        #expect(statusJson?["status"] as? String == "completed")
        #expect(statusJson?["deletedIds"] as? [String] == ["A1/L0/001"])

        // POST /assets/exists confirms A1 is gone while DOC still exists
        let existsBody = try JSONSerialization.data(withJSONObject: [
            "localIds": ["A1/L0/001", "DOC/L0/001"],
        ])
        let existsRes = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/assets/exists",
                query: [:],
                headers: [
                    "origin": "https://picky.dev.hexly.ai",
                    "authorization": "Bearer \(token)",
                ],
                body: existsBody
            )
        )
        #expect(existsRes.status == 200)
        let existsJson = try JSONSerialization.jsonObject(with: existsRes.body) as? [String: Any]
        #expect(existsJson?["existingIds"] as? [String] == ["DOC/L0/001"])
        #expect(existsJson?["missingIds"] as? [String] == ["A1/L0/001"])

        // P1-1: Limited or denied Photos access MUST reject BOTH /assets/exists and /delete-jobs/reconcile-proof!
        lib.authStatus = .limited
        let limitedExists = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/assets/exists",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: existsBody
            )
        )
        #expect(limitedExists.status == 403)

        let reconcileBody = try JSONSerialization.data(withJSONObject: [
            "jobId": 42,
            "executionNonce": "nonce-test-001",
            "reconcileToken": "rec-token-test-001",
            "localIds": ["A1/L0/001", "DOC/L0/001"],
        ])
        let limitedProof = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/reconcile-proof",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: reconcileBody
            )
        )
        #expect(limitedProof.status == 403)

        // Full .authorized access + mismatched library sentinels MUST reject with 409 LIBRARY_MISMATCH!
        lib.authStatus = .authorized
        let mismatchedBody = try JSONSerialization.data(withJSONObject: [
            "jobId": 42,
            "executionNonce": "nonce-test-001",
            "reconcileToken": "rec-token-test-001",
            "localIds": ["A1/L0/001", "DOC/L0/001"],
            "sentinelIds": ["OTHER_LIBRARY/L0/999"],
        ])
        let mismatchRes = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/reconcile-proof",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: mismatchedBody
            )
        )
        #expect(mismatchRes.status == 409)

        // Full .authorized access + matching library sentinel mints valid HMAC-signed reconcile-proof-v3!
        let sentinelReconcileBody = try JSONSerialization.data(withJSONObject: [
            "jobId": 42,
            "executionNonce": "nonce-test-001",
            "reconcileToken": "rec-token-test-001",
            "localIds": ["A1/L0/001", "DOC/L0/001"],
            "sentinelIds": ["FAV/L0/001", "MISSING_SENTINEL/L0/001"],
        ])
        let proofRes = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/reconcile-proof",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: sentinelReconcileBody
            )
        )
        #expect(proofRes.status == 200)
        let proofJson = try JSONSerialization.jsonObject(with: proofRes.body) as? [String: Any]
        #expect(proofJson?["confirmedDeletedIds"] as? [String] == ["A1/L0/001"])
        #expect(proofJson?["remainingIds"] as? [String] == ["DOC/L0/001"])
        #expect(proofJson?["verifiedSentinelIds"] as? [String] == ["FAV/L0/001"])
        #expect(proofJson?["reconcileToken"] as? String == "rec-token-test-001")
        #expect(proofJson?["libraryId"] as? String == "LIB-TEST-001/L0/040")
        let proofCheckedAtMs = (proofJson?["checkedAtMs"] as? NSNumber)?.int64Value ?? 0
        #expect(proofCheckedAtMs == nowSec * 1000)
        let proofExp = (proofJson?["exp"] as? NSNumber)?.int64Value ?? 0
        let proofSig = proofJson?["sig"] as? String ?? ""
        #expect(
            BridgeAuth.verifyReconcileProof(
                deviceId: "mac-m5",
                jobId: 42,
                executionNonce: "nonce-test-001",
                reconcileToken: "rec-token-test-001",
                libraryId: "LIB-TEST-001/L0/040",
                checkedAtMs: proofCheckedAtMs,
                confirmedDeletedIds: ["A1/L0/001"],
                remainingIds: ["DOC/L0/001"],
                verifiedSentinelIds: ["FAV/L0/001"],
                exp: proofExp,
                signature: proofSig,
                secret: secret,
                nowSec: nowSec
            )
        )
    }

    @Test("CloudConsumeResponseValidator rejects 302 redirects, 200 HTML, and mismatched fields (P0-3)")
    func consumeResponseStrictValidation() throws {
        // 302 redirect -> unreachable (NEVER approved)
        let redirectRes = CloudConsumeResponseValidator.validate(
            statusCode: 302,
            contentType: "text/html",
            body: Data("<html>login</html>".utf8),
            expectedJobId: 42,
            expectedDeviceId: "mac-m5",
            expectedExecutionToken: "tok-1",
            expectedApprovedCount: 2
        )
        if case .unreachable = redirectRes {} else { Issue.record("Expected unreachable for 302") }

        // 200 HTML Access login page -> unreachable (NEVER approved!)
        let html200Res = CloudConsumeResponseValidator.validate(
            statusCode: 200,
            contentType: "text/html; charset=utf-8",
            body: Data("<html>Cloudflare Access Login</html>".utf8),
            expectedJobId: 42,
            expectedDeviceId: "mac-m5",
            expectedExecutionToken: "tok-1",
            expectedApprovedCount: 2
        )
        if case .unreachable = html200Res {} else { Issue.record("Expected unreachable for 200 HTML") }

        // 200 JSON with mismatched approvedCount or wrong jobId -> unreachable
        let badCountBody = try JSONSerialization.data(withJSONObject: [
            "approved": true,
            "protocolVersion": 3,
            "jobId": 42,
            "deviceId": "mac-m5",
            "executionToken": "tok-1",
            "executionNonce": "nonce-99",
            "phase": "executing",
            "approvedCount": 1,
        ])
        let badCountRes = CloudConsumeResponseValidator.validate(
            statusCode: 200,
            contentType: "application/json",
            body: badCountBody,
            expectedJobId: 42,
            expectedDeviceId: "mac-m5",
            expectedExecutionToken: "tok-1",
            expectedApprovedCount: 2
        )
        if case .unreachable = badCountRes {} else { Issue.record("Expected unreachable for count mismatch") }

        // Valid strict 200 JSON -> approved(executionNonce)
        let validBody = try JSONSerialization.data(withJSONObject: [
            "approved": true,
            "protocolVersion": 3,
            "jobId": 42,
            "deviceId": "mac-m5",
            "executionToken": "tok-1",
            "executionNonce": "nonce-99",
            "phase": "executing",
            "approvedCount": 2,
        ])
        let okRes = CloudConsumeResponseValidator.validate(
            statusCode: 200,
            contentType: "application/json; charset=utf-8",
            body: validBody,
            expectedJobId: 42,
            expectedDeviceId: "mac-m5",
            expectedExecutionToken: "tok-1",
            expectedApprovedCount: 2
        )
        #expect(okRes == .approved(executionNonce: "nonce-99"))
    }

    @Test("Online grant rejection blocks PhotoKit, concurrent in_progress blocks duplicate execute & reconcile-proof, and persisted ledger survives Bridge restart")
    func onlineGrantRejectionInProgressAndRestartRecovery() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("picky-ledger-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let verifier = FakeDeleteGrantVerifier()
        let primaryLedgerURL = tmpDir.appendingPathComponent("primary-delete-ledger.json")
        let (initialRouterA, lib) = makeRouter(verifier: verifier, ledgerURL: primaryLedgerURL)
        var routerA: BridgeRouter? = initialRouterA
        #expect(routerA?.hasExclusiveLedgerLock == true)
        let token = try BridgeAuth.mintSessionToken(
            claims: BridgeSessionClaims(sub: "nocoo@gmail.com", deviceId: "mac-m5", exp: nowSec + 3600),
            secret: secret
        )

        // 1. P0-1: Cloud consumeGrant rejects with PROTECTION_CHANGED -> PhotoKit MUST NOT run!
        verifier.setResult(.rejected(code: "PROTECTION_CHANGED", message: "Doc detected", status: 409))
        let rejToken = "exec-rejected-1"
        let rejExp = nowSec + 30
        let rejSig = BridgeAuth.signDeleteGrant(
            deviceId: "mac-m5",
            jobId: 50,
            executionToken: rejToken,
            localIds: ["A1/L0/001"],
            protectedIds: [],
            exp: rejExp,
            secret: secret
        )
        let rejBody = try JSONSerialization.data(withJSONObject: [
            "grantVersion": 3,
            "deviceId": "mac-m5",
            "jobId": 50,
            "executionToken": rejToken,
            "grantExp": rejExp,
            "grantSig": rejSig,
            "localIds": ["A1/L0/001"],
            "protectedIds": [String](),
        ])
        let rejRes = await routerA!.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/execute",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: rejBody
            )
        )
        #expect(rejRes.status == 409)
        #expect(lib.deletedCalls.isEmpty)

        // 2. P0-2 & P3-2: Concurrent in_progress blocks BOTH duplicate execute AND reconcile-proof!
        verifier.setResult(.approved(executionNonce: "nonce-concurrent-51"))
        let startedStream = AsyncStream<Void> { cont in
            lib.onDeleteStarted = {
                cont.yield()
                cont.finish()
            }
        }
        let concToken = "exec-concurrent-1"
        let concExp = nowSec + 30
        let concSig = BridgeAuth.signDeleteGrant(
            deviceId: "mac-m5",
            jobId: 51,
            executionToken: concToken,
            localIds: ["A1/L0/001"],
            protectedIds: [],
            exp: concExp,
            secret: secret
        )
        let concBody = try JSONSerialization.data(withJSONObject: [
            "grantVersion": 3,
            "deviceId": "mac-m5",
            "jobId": 51,
            "executionToken": concToken,
            "grantExp": concExp,
            "grantSig": concSig,
            "localIds": ["A1/L0/001"],
            "protectedIds": [String](),
        ])
        let activeRouterA = routerA!
        let execTask = Task {
            await activeRouterA.handle(
                HTTPRequestData(
                    method: "POST",
                    path: "/delete-jobs/execute",
                    query: [:],
                    headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                    body: concBody
                )
            )
        }
        for await _ in startedStream { break }

        // While PhotoKit is suspended mid-execution:
        // - Duplicate execute returns 409 EXECUTION_IN_PROGRESS
        let dupExec = await activeRouterA.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/execute",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: concBody
            )
        )
        #expect(dupExec.status == 409)

        // - /delete-jobs/reconcile-proof MUST reject 409 EXECUTION_IN_PROGRESS!
        let proofWhileRunning = await activeRouterA.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/reconcile-proof",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: try JSONSerialization.data(withJSONObject: [
                    "jobId": 51,
                    "executionNonce": "nonce-concurrent-51",
                    "reconcileToken": "rec-while-running-51",
                    "localIds": ["A1/L0/001"],
                ])
            )
        )
        #expect(proofWhileRunning.status == 409)

        // 3. Round 5 P0-1: A SECOND live Bridge instance sharing the same ledger directory while
        // Bridge A is still alive MUST fail to acquire the exclusive OS flock, MUST NOT overwrite
        // Bridge A's .inProgress on disk, and MUST refuse both /execute and /reconcile-proof!
        let diskBeforeB = try Data(contentsOf: primaryLedgerURL)
        let routerB = BridgeRouter(
            deviceId: "mac-m5",
            bridgeSecret: secret,
            photoLibrary: lib,
            grantVerifier: verifier,
            ledgerURL: primaryLedgerURL,
            clock: { [nowSec] in nowSec }
        )
        #expect(routerB.hasExclusiveLedgerLock == false)
        let diskAfterB = try Data(contentsOf: primaryLedgerURL)
        #expect(diskAfterB == diskBeforeB)

        let routerBStatus = await routerB.handle(
            HTTPRequestData(
                method: "GET",
                path: "/delete-jobs/status/\(concToken)",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: Data()
            )
        )
        let routerBStatusJson = try JSONSerialization.jsonObject(with: routerBStatus.body) as? [String: Any]
        #expect(routerBStatusJson?["status"] as? String == "in_progress")

        let routerBProof = await routerB.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/reconcile-proof",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: try JSONSerialization.data(withJSONObject: [
                    "jobId": 51,
                    "executionNonce": "nonce-concurrent-51",
                    "reconcileToken": "rec-router-b-51",
                    "localIds": ["A1/L0/001"],
                ])
            )
        )
        #expect(routerBProof.status == 409)

        let routerBExec = await routerB.handle(
            HTTPRequestData(
                method: "POST",
                path: "/delete-jobs/execute",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: concBody
            )
        )
        #expect(routerBExec.status == 409)

        // Resume and finish Bridge A -> ledger persists .completed -> release Bridge A (exit!)
        lib.onDeleteStarted = nil
        lib.deleteContinuation?.resume()
        let finalExecRes = await execTask.value
        #expect(finalExecRes.status == 200)
        // Copy crashed-mid-flight snapshot (diskBeforeB) to a separate ledger path to prove a new
        // process acquiring the exclusive flock AFTER the old process exits cleanly recovers .interrupted!
        let crashedLedgerURL = tmpDir.appendingPathComponent("crashed-delete-ledger.json")
        try diskBeforeB.write(to: crashedLedgerURL)
        let recoveredAfterCrash = BridgeRouter(
            deviceId: "mac-m5",
            bridgeSecret: secret,
            photoLibrary: lib,
            grantVerifier: verifier,
            ledgerURL: crashedLedgerURL,
            clock: { [nowSec] in nowSec }
        )
        #expect(recoveredAfterCrash.hasExclusiveLedgerLock == true)
        let interruptedStatus = await recoveredAfterCrash.handle(
            HTTPRequestData(
                method: "GET",
                path: "/delete-jobs/status/\(concToken)",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: Data()
            )
        )
        let interruptedJson = try JSONSerialization.jsonObject(with: interruptedStatus.body) as? [String: Any]
        #expect(interruptedJson?["status"] as? String == "interrupted")

        // Also verify OS flock release on deinit for the EXACT same ledgerURL path!
        let releasePath = tmpDir.appendingPathComponent("deinit-release-ledger.json")
        do {
            let scopedRouter = BridgeRouter(
                deviceId: "mac-m5",
                bridgeSecret: secret,
                photoLibrary: lib,
                grantVerifier: verifier,
                ledgerURL: releasePath,
                clock: { [nowSec] in nowSec }
            )
            #expect(scopedRouter.hasExclusiveLedgerLock == true)
            let contender = BridgeRouter(
                deviceId: "mac-m5",
                bridgeSecret: secret,
                photoLibrary: lib,
                grantVerifier: verifier,
                ledgerURL: releasePath,
                clock: { [nowSec] in nowSec }
            )
            #expect(contender.hasExclusiveLedgerLock == false)
        }
        let successor = BridgeRouter(
            deviceId: "mac-m5",
            bridgeSecret: secret,
            photoLibrary: lib,
            grantVerifier: verifier,
            ledgerURL: releasePath,
            clock: { [nowSec] in nowSec }
        )
        #expect(successor.hasExclusiveLedgerLock == true)

        // Release Bridge A and reload persisted .completed ledger -> sees .completed!
        _ = activeRouterA
        routerA = nil
        // Ensure execTask & activeRouterA release their strong reference inside a separate scope
        let afterExitLedgerURL = tmpDir.appendingPathComponent("completed-delete-ledger.json")
        try Data(contentsOf: primaryLedgerURL).write(to: afterExitLedgerURL)
        let restartedAfterDone = BridgeRouter(
            deviceId: "mac-m5",
            bridgeSecret: secret,
            photoLibrary: lib,
            grantVerifier: verifier,
            ledgerURL: afterExitLedgerURL,
            clock: { [nowSec] in nowSec }
        )
        #expect(restartedAfterDone.hasExclusiveLedgerLock == true)
        let doneStatus = await restartedAfterDone.handle(
            HTTPRequestData(
                method: "GET",
                path: "/delete-jobs/status/\(concToken)",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: Data()
            )
        )
        let doneJson = try JSONSerialization.jsonObject(with: doneStatus.body) as? [String: Any]
        #expect(doneJson?["status"] as? String == "completed")
        #expect(doneJson?["deletedIds"] as? [String] == ["A1/L0/001"])
        #expect((doneJson?["executedAtMs"] as? NSNumber)?.int64Value == nowSec * 1000)

        // Round 8 P2-3 + P1-2: Upgrading from a real previous-version delete-ledger.json containing:
        // - pre-R7 completed entry (missing executedAt & executedAtMs)
        // - R7 v2 completed entry (seconds-only executedAt, missing executedAtMs)
        // - prior inProgress entry
        // - valid v3 completed entry (with millisecond executedAtMs = 1735430350800)
        // MUST NOT drop the whole ledger: legacy & inProgress entries safely downgrade to
        // `.interrupted` (controlled reconcile recovery), valid v3 entry remains `.completed` with
        // exact millisecond executedAtMs, and file upgrades atomically to schemaVersion=2!
        let upgradeLedgerURL = tmpDir.appendingPathComponent("legacy-upgrade-ledger.json")
        let legacyMixedJson = """
        {
          "order": ["tok-v1-no-ts", "tok-v2-sec-only", "tok-inflight", "tok-v3-valid"],
          "entries": {
            "tok-v1-no-ts": {
              "completed": {
                "jobId": 10,
                "executionNonce": "nonce-v1",
                "deletedIds": ["OLD1/L0/001"],
                "skippedIds": []
              }
            },
            "tok-v2-sec-only": {
              "completed": {
                "jobId": 11,
                "executionNonce": "nonce-v2",
                "executedAt": 1735430350,
                "deletedIds": ["OLD2/L0/001"],
                "skippedIds": []
              }
            },
            "tok-inflight": {
              "inProgress": {}
            },
            "tok-v3-valid": {
              "completed": {
                "jobId": 12,
                "executionNonce": "nonce-v3",
                "executedAtMs": 1735430350800,
                "deletedIds": ["NEW3/L0/001"],
                "skippedIds": ["KEEP3/L0/001"]
              }
            }
          }
        }
        """
        try Data(legacyMixedJson.utf8).write(to: upgradeLedgerURL)
        let upgradedRouter = BridgeRouter(
            deviceId: "mac-m5",
            bridgeSecret: secret,
            photoLibrary: lib,
            grantVerifier: verifier,
            ledgerURL: upgradeLedgerURL,
            clockMs: { [nowSec] in nowSec * 1000 + 800 }
        )
        #expect(upgradedRouter.hasExclusiveLedgerLock == true)

        for legacyTok in ["tok-v1-no-ts", "tok-v2-sec-only", "tok-inflight"] {
            let stRes = await upgradedRouter.handle(
                HTTPRequestData(
                    method: "GET",
                    path: "/delete-jobs/status/\(legacyTok)",
                    query: [:],
                    headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                    body: Data()
                )
            )
            let stJson = try JSONSerialization.jsonObject(with: stRes.body) as? [String: Any]
            #expect(stJson?["status"] as? String == "interrupted")
        }

        let validV3Res = await upgradedRouter.handle(
            HTTPRequestData(
                method: "GET",
                path: "/delete-jobs/status/tok-v3-valid",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: Data()
            )
        )
        let validV3Json = try JSONSerialization.jsonObject(with: validV3Res.body) as? [String: Any]
        #expect(validV3Json?["status"] as? String == "completed")
        #expect((validV3Json?["executedAtMs"] as? NSNumber)?.int64Value == 1_735_430_350_800)
        #expect(validV3Json?["deletedIds"] as? [String] == ["NEW3/L0/001"])
        #expect((validV3Json?["completionProof"] as? String)?.isEmpty == false)

        let rewrittenData = try Data(contentsOf: upgradeLedgerURL)
        let rewrittenObj = try JSONSerialization.jsonObject(with: rewrittenData) as? [String: Any]
        #expect((rewrittenObj?["schemaVersion"] as? Int) == 2)
    }

    @Test("ImageTranscoder applies EXIF orientation=6 (90deg CW) when transcoding to upright JPEG")
    func transcoderAppliesExifOrientation() throws {
        // Create 40x20 raw image tagged with EXIF orientation 6 (90° CW -> upright must be 20x40)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: nil,
            width: 40,
            height: 20,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
        ), let cg = ctx.makeImage() else {
            Issue.record("Failed to create test CGImage")
            return
        }

        let inputBuf = NSMutableData()
        guard let dest = CGImageDestinationCreateWithData(inputBuf, UTType.jpeg.identifier as CFString, 1, nil) else {
            Issue.record("Failed to create JPEG destination")
            return
        }
        CGImageDestinationAddImage(dest, cg, [kCGImagePropertyOrientation: 6] as CFDictionary)
        #expect(CGImageDestinationFinalize(dest))

        guard let outJPEG = ImageTranscoder.transcodeToUprightJPEG(rawData: inputBuf as Data) else {
            Issue.record("Transcode returned nil")
            return
        }
        guard let outSrc = CGImageSourceCreateWithData(outJPEG as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(outSrc, 0, nil) as? [CFString: Any]
        else {
            Issue.record("Failed to read output JPEG properties")
            return
        }
        #expect((props[kCGImagePropertyPixelWidth] as? Int) == 20)
        #expect((props[kCGImagePropertyPixelHeight] as? Int) == 40)
    }

    @Test("HTTP wire parser handles valid, incomplete, and malformed protocol inputs cleanly")
    func httpWireParsingContract() {
        let validRaw = Data("GET /health?days=30 HTTP/1.1\r\nHost: picky-bridge.dev.hexly.ai\r\nOrigin: https://picky.dev.hexly.ai\r\n\r\n".utf8)
        if case .parsed(let req) = LoopbackHTTPServer.parseHTTPRequest(validRaw) {
            #expect(req.method == "GET")
            #expect(req.path == "/health")
            #expect(req.query["days"] == "30")
        } else {
            Issue.record("Expected valid parsed request")
        }

        // Incomplete body
        let partial = Data("POST /media/sign HTTP/1.1\r\nContent-Length: 10\r\n\r\nabc".utf8)
        if case .incomplete = LoopbackHTTPServer.parseHTTPRequest(partial) {
            // expected
        } else {
            Issue.record("Expected incomplete result for partial body")
        }

        // Transfer-Encoding rejected with 501
        let chunked = Data("POST /media/sign HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n".utf8)
        if case .invalid(let status, _) = LoopbackHTTPServer.parseHTTPRequest(chunked) {
            #expect(status == 501)
        } else {
            Issue.record("Expected 501 for Transfer-Encoding")
        }

        // Negative Content-Length rejected with 400
        let negLen = Data("POST /media/sign HTTP/1.1\r\nContent-Length: -5\r\n\r\n".utf8)
        if case .invalid(let status, _) = LoopbackHTTPServer.parseHTTPRequest(negLen) {
            #expect(status == 400)
        } else {
            Issue.record("Expected 400 for negative Content-Length")
        }

        // Oversized Content-Length rejected immediately with 413
        let hugeLen = Data("POST /media/sign HTTP/1.1\r\nContent-Length: 99999999\r\n\r\n".utf8)
        if case .invalid(let status, _) = LoopbackHTTPServer.parseHTTPRequest(hugeLen) {
            #expect(status == 413)
        } else {
            Issue.record("Expected 413 for oversized Content-Length")
        }

        // Malformed request line -> 400
        let badLine = Data("BADLINE\r\n\r\n".utf8)
        if case .invalid(let status, _) = LoopbackHTTPServer.parseHTTPRequest(badLine) {
            #expect(status == 400)
        } else {
            Issue.record("Expected 400 for malformed request line")
        }
    }

    @Test("BridgeStateStore atomically creates 0600 file and converges across concurrent callers")
    func stateStoreConcurrencyAndPermissions() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("picky-bridge-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        let fileURL = tmpDir.appendingPathComponent("state.json")

        let results = try await withThrowingTaskGroup(of: BridgeState.self) { group in
            for _ in 0..<6 {
                group.addTask {
                    try BridgeStateStore.loadOrCreate(at: fileURL)
                }
            }
            var states: [BridgeState] = []
            for try await st in group {
                states.append(st)
            }
            return states
        }

        let uniqueSecrets = Set(results.map(\.bridgeSecret))
        #expect(uniqueSecrets.count == 1)
        #expect(results[0].bridgeSecret.count == 64)

        let attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
        let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue
        #expect(perms == 0o600)

        // Corrupt the state file and verify concurrent recovery also converges on one secret
        try Data("corrupted{{{json".utf8).write(to: fileURL)
        let recovered = try await withThrowingTaskGroup(of: BridgeState.self) { group in
            for _ in 0..<6 {
                group.addTask {
                    try BridgeStateStore.loadOrCreate(at: fileURL)
                }
            }
            var states: [BridgeState] = []
            for try await st in group {
                states.append(st)
            }
            return states
        }
        let recoveredSecrets = Set(recovered.map(\.bridgeSecret))
        #expect(recoveredSecrets.count == 1)
        #expect(recovered[0].bridgeSecret.count == 64)
        #expect(recovered[0].bridgeSecret != results[0].bridgeSecret)
    }

    @Test("DeleteSafetyGuard deduplicates requestedIds and fails closed on conflicting fetched records")
    func deleteGuardDedupAndConflictSafety() {
        let safeA = PhotoAssetRecord(
            localId: "A", filename: "a.jpg", creationTs: 1, pixelWidth: 100, pixelHeight: 100,
            isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false,
            canDelete: true, lat: nil, lng: nil
        )
        let conflictB1 = PhotoAssetRecord(
            localId: "B", filename: "b.jpg", creationTs: 2, pixelWidth: 100, pixelHeight: 100,
            isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false,
            canDelete: true, lat: nil, lng: nil
        )
        let conflictB2 = PhotoAssetRecord(
            localId: "B", filename: "b.jpg", creationTs: 2, pixelWidth: 100, pixelHeight: 100,
            isFavorite: true, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false,
            canDelete: true, lat: nil, lng: nil
        )
        let res = DeleteSafetyGuard.filterDeletable(
            requestedIds: ["A", "A", "B", "B"],
            fetchedAssets: [safeA, safeA, conflictB1, conflictB2],
            protectedIds: []
        )
        #expect(res.deletableIds == ["A"])
        #expect(res.skippedIds == ["B"])
    }

    @Test("204 No Content omits Content-Length and PhotoKit error classifier narrows IN_CLOUD")
    func protocol204AndPhotoKitErrorClassification() {
        let wire204 = String(
            decoding: LoopbackHTTPServer.serializeHTTPResponse(
                HTTPResponseData(status: 204, headers: ["Access-Control-Allow-Origin": "https://picky.dev.hexly.ai"])
            ),
            as: UTF8.self
        )
        #expect(wire204.hasPrefix("HTTP/1.1 204 No Content\r\n"))
        #expect(!wire204.contains("Content-Length"))

        let netErr = NSError(domain: PHPhotosErrorDomain, code: PHPhotosError.networkAccessRequired.rawValue)
        let otherPhotosErr = NSError(domain: PHPhotosErrorDomain, code: PHPhotosError.internalError.rawValue)
        let wrappedNetErr = NSError(domain: "Wrapper", code: 1, userInfo: [NSUnderlyingErrorKey: netErr])
        let deniedErr = NSError(domain: PHPhotosErrorDomain, code: PHPhotosError.accessUserDenied.rawValue)

        #expect(LivePhotoKitAdapter.classifyResourceError(netErr, allowNetwork: false) == .inCloudRequiresNetwork)
        #expect(LivePhotoKitAdapter.classifyResourceError(netErr, allowNetwork: true) == .transcodeFailed)
        #expect(LivePhotoKitAdapter.classifyResourceError(wrappedNetErr, allowNetwork: false) == .inCloudRequiresNetwork)
        #expect(LivePhotoKitAdapter.classifyResourceError(otherPhotosErr, allowNetwork: false) == .transcodeFailed)
        #expect(LivePhotoKitAdapter.classifyResourceError(deniedErr, allowNetwork: false) == .permissionDenied)
    }

    @Test("LoopbackHTTPServer awaits NWListener ready state and unblocks waitUntilStopped on stop")
    func loopbackServerStartReadyAndStop() async throws {
        let (router, _) = makeRouter()
        let server = LoopbackHTTPServer(port: 0, router: router)
        let boundPort = try await server.start()
        #expect(boundPort > 0)

        let waiter = Task { try await server.waitUntilStopped() }
        server.stop()
        try await waiter.value
    }

    @Test("BridgeStateStore throws on I/O read failure without replacing identity and tightens 0644")
    func stateStoreThrowsOnIOFailure() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("picky-bridge-ioerr-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        let fileURL = tmpDir.appendingPathComponent("state.json")

        let original = try BridgeStateStore.loadOrCreate(at: fileURL)

        // Overly permissive 0644 file is tightened back to 0600 and preserves identity
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: fileURL.path)
        let tightened = try BridgeStateStore.loadOrCreate(at: fileURL)
        #expect(tightened == original)
        let tightenedPerms = (try FileManager.default.attributesOfItem(atPath: fileURL.path)[.posixPermissions] as? NSNumber)?.intValue
        #expect(tightenedPerms == 0o600)

        // Unreadable 0000 file must throw permission error rather than regenerating identity
        try FileManager.default.setAttributes([.posixPermissions: 0o000], ofItemAtPath: fileURL.path)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path) }

        var caughtError: NSError?
        do {
            _ = try BridgeStateStore.loadOrCreate(at: fileURL)
            Issue.record("Expected loadOrCreate to throw on unreadable state.json")
        } catch let err as NSError {
            caughtError = err
        }
        #expect(caughtError?.domain == NSCocoaErrorDomain)
        #expect(caughtError?.code == NSFileReadNoPermissionError)

        // Restoring readability confirms original identity was preserved intact
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
        let restored = try BridgeStateStore.loadOrCreate(at: fileURL)
        #expect(restored == original)
    }

    @Test("CloudRegistrar enforces CF Access Service Token on production cloud and validates status")
    func cloudRegistrarAuthContract() throws {
        // Production URL without Service Token must fail closed
        let prodMissing = CloudRegistrationConfig(
            cloudBaseUrl: "https://picky.hexly.ai",
            bridgeKey: "bk-123",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            deviceId: "mac-m5",
            bridgeSecret: secret
        )
        #expect(throws: CloudRegistrationError.missingProductionServiceToken) {
            _ = try CloudRegistrar.buildRequest(config: prodMissing)
        }

        // Half-configured Service Token must fail closed even on dev cloud
        let halfToken = CloudRegistrationConfig(
            cloudBaseUrl: "https://picky.dev.hexly.ai",
            bridgeKey: "bk-123",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            deviceId: "mac-m5",
            bridgeSecret: secret,
            cfAccessClientId: "cid-only",
            cfAccessClientSecret: nil
        )
        #expect(throws: CloudRegistrationError.incompleteServiceToken) {
            _ = try CloudRegistrar.buildRequest(config: halfToken)
        }

        // Production URL with complete Service Token attaches all required headers
        let prodOk = CloudRegistrationConfig(
            cloudBaseUrl: "https://picky.hexly.ai/",
            bridgeKey: "bk-123",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            deviceId: "mac-m5",
            bridgeSecret: secret,
            cfAccessClientId: "cf-id-abc",
            cfAccessClientSecret: "cf-sec-xyz"
        )
        let req = try CloudRegistrar.buildRequest(config: prodOk)
        #expect(req.url?.absoluteString == "https://picky.hexly.ai/api/bridge/register")
        #expect(req.httpMethod == "PUT")
        #expect(req.value(forHTTPHeaderField: "X-Picky-Bridge-Key") == "bk-123")
        #expect(req.value(forHTTPHeaderField: "CF-Access-Client-Id") == "cf-id-abc")
        #expect(req.value(forHTTPHeaderField: "CF-Access-Client-Secret") == "cf-sec-xyz")

        // Local dev cloud succeeds without CF Access Service Token
        let devOk = CloudRegistrationConfig(
            cloudBaseUrl: "https://picky.dev.hexly.ai",
            bridgeKey: "bk-123",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            deviceId: "mac-m5",
            bridgeSecret: secret
        )
        let devReq = try CloudRegistrar.buildRequest(config: devOk)
        #expect(devReq.value(forHTTPHeaderField: "CF-Access-Client-Id") == nil)
        #expect(devReq.value(forHTTPHeaderField: "X-Picky-Bridge-Key") == "bk-123")

        // Response validation rejects non-2xx
        try CloudRegistrar.validateResponse(status: 200, body: Data("{\"ok\":true}".utf8))
        #expect(throws: CloudRegistrationError.nonSuccessStatus(status: 403, body: "Access denied")) {
            try CloudRegistrar.validateResponse(status: 403, body: Data("Access denied".utf8))
        }
    }

    @Test("Image route always emits Cross-Origin-Resource-Policy: cross-origin including 200, 401, 403, and 405")
    func imageRouteCrossOriginResourcePolicy() async {
        let lib = FakePhotoLibrary()
        lib.imageBytesByKey["A1/L0/001:512"] = Data([0xFF, 0xD8, 0xFF])
        let router = BridgeRouter(
            deviceId: "mac-corp",
            bridgeSecret: secret,
            photoLibrary: lib,
            clock: { [nowSec] in nowSec }
        )

        let exp = nowSec + 300
        let sig = BridgeAuth.signMediaURL(
            localId: "A1/L0/001",
            size: "512",
            allowNetwork: false,
            exp: exp,
            secret: secret
        )

        // 200 without Origin header (normal <img> element request)
        let okRes = await router.handle(
            HTTPRequestData(
                method: "GET",
                path: "/assets/A1%2FL0%2F001/image",
                query: ["size": "512", "network": "0", "exp": "\(exp)", "sig": sig],
                headers: [:],
                body: Data()
            )
        )
        #expect(okRes.status == 200)
        #expect(okRes.headers["Cross-Origin-Resource-Policy"] == "cross-origin")

        // 401 invalid signature without Origin
        let unauthRes = await router.handle(
            HTTPRequestData(
                method: "GET",
                path: "/assets/A1%2FL0%2F001/image",
                query: ["size": "512", "network": "0", "exp": "\(exp)", "sig": "bad"],
                headers: [:],
                body: Data()
            )
        )
        #expect(unauthRes.status == 401)
        #expect(unauthRes.headers["Cross-Origin-Resource-Policy"] == "cross-origin")

        // 403 disallowed Origin
        let forbiddenRes = await router.handle(
            HTTPRequestData(
                method: "GET",
                path: "/assets/A1%2FL0%2F001/image",
                query: ["size": "512", "network": "0", "exp": "\(exp)", "sig": sig],
                headers: ["origin": "https://evil.example"],
                body: Data()
            )
        )
        #expect(forbiddenRes.status == 403)
        #expect(forbiddenRes.headers["Cross-Origin-Resource-Policy"] == "cross-origin")

        // 405 non-GET without Origin
        let methodRes = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/assets/A1%2FL0%2F001/image",
                query: [:],
                headers: [:],
                body: Data()
            )
        )
        #expect(methodRes.status == 405)
        #expect(methodRes.headers["Cross-Origin-Resource-Policy"] == "cross-origin")

        // 403 OPTIONS without Origin on image route
        let optionsMissingOrigin = await router.handle(
            HTTPRequestData(
                method: "OPTIONS",
                path: "/assets/A1%2FL0%2F001/image",
                query: [:],
                headers: [:],
                body: Data()
            )
        )
        #expect(optionsMissingOrigin.status == 403)
        #expect(optionsMissingOrigin.headers["Cross-Origin-Resource-Policy"] == "cross-origin")
    }

    @Test("GET /assets/feed paginates sorted assets with pre-signed 512px paths and enforces auth/method")
    func assetFeedPaginationAndPreSignedPaths() async throws {
        let lib = FakePhotoLibrary()
        for idx in 1...3 {
            let id = "FEED-\(idx)/L0/001"
            lib.assets[id] = PhotoAssetRecord(
                localId: id,
                filename: "IMG_\(idx).HEIC",
                creationTs: Double(1_700_000_000 + idx * 100),
                pixelWidth: 4032,
                pixelHeight: 3024,
                isFavorite: idx == 3,
                isScreenshot: idx == 1,
                isLivePhoto: false,
                isUserAdjusted: false,
                canDelete: true,
                lat: 39.9,
                lng: 116.4
            )
            lib.imageBytesByKey["\(id):512"] = Data([0xFF, 0xD8, 0xFF, UInt8(idx)])
        }

        let router = BridgeRouter(
            deviceId: "mac-feed",
            bridgeSecret: secret,
            photoLibrary: lib,
            clock: { [nowSec] in nowSec }
        )
        let token = try BridgeAuth.mintSessionToken(
            claims: BridgeSessionClaims(sub: "nocoo@gmail.com", deviceId: "mac-feed", exp: nowSec + 600),
            secret: secret
        )

        // 401 without bearer token
        let unauth = await router.handle(
            HTTPRequestData(
                method: "GET",
                path: "/assets/feed",
                query: ["offset": "0", "limit": "2"],
                headers: ["origin": "https://picky.dev.hexly.ai"],
                body: Data()
            )
        )
        #expect(unauth.status == 401)

        // 405 on POST
        let badMethod = await router.handle(
            HTTPRequestData(
                method: "POST",
                path: "/assets/feed",
                query: [:],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: Data()
            )
        )
        #expect(badMethod.status == 405)

        // Page 1: offset=0, limit=2 -> newest 2 items (FEED-3, FEED-2), hasMore=true
        let page1Res = await router.handle(
            HTTPRequestData(
                method: "GET",
                path: "/assets/feed",
                query: ["offset": "0", "limit": "2"],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: Data()
            )
        )
        #expect(page1Res.status == 200)
        #expect(page1Res.headers["Cache-Control"] == "no-store")
        let page1Json = try #require(
            try JSONSerialization.jsonObject(with: page1Res.body) as? [String: Any]
        )
        #expect(page1Json["totalCount"] as? Int == 3)
        #expect(page1Json["hasMore"] as? Bool == true)
        #expect(page1Json["nextOffset"] as? Int == 2)
        let snapshotId = try #require(page1Json["snapshotId"] as? String)
        #expect(!snapshotId.isEmpty)
        let items1 = try #require(page1Json["items"] as? [[String: Any]])
        #expect(items1.count == 2)
        #expect(items1[0]["localId"] as? String == "FEED-3/L0/001")
        #expect(items1[1]["localId"] as? String == "FEED-2/L0/001")

        // Delete FEED-3 mid-pagination: passing snapshotId must still yield FEED-1 on page 2 without skipping!
        lib.assets.removeValue(forKey: "FEED-3/L0/001")

        // Pre-signed path on item 0 must immediately serve 200 OK with CORP header!
        let signedPath = try #require(items1[0]["signedThumbPath"] as? String)
        let comps = try #require(URLComponents(string: signedPath))
        let queryItems: [URLQueryItem] = comps.queryItems ?? []
        let queryDict = Dictionary(
            uniqueKeysWithValues: queryItems.map { ($0.name, $0.value ?? "") }
        )
        let imgRes = await router.handle(
            HTTPRequestData(
                method: "GET",
                path: comps.percentEncodedPath,
                query: queryDict,
                headers: [:],
                body: Data()
            )
        )
        #expect(imgRes.status == 200)
        #expect(imgRes.headers["Cross-Origin-Resource-Policy"] == "cross-origin")

        // Page 2 with snapshotId: offset=2, limit=2 -> final item (FEED-1), hasMore=false
        let page2Res = await router.handle(
            HTTPRequestData(
                method: "GET",
                path: "/assets/feed",
                query: ["offset": "2", "limit": "2", "snapshot": snapshotId],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: Data()
            )
        )
        let page2Json = try #require(
            try JSONSerialization.jsonObject(with: page2Res.body) as? [String: Any]
        )
        #expect(page2Json["hasMore"] as? Bool == false)
        #expect(page2Json["nextOffset"] as? Int == 3)
        #expect(page2Json["snapshotId"] as? String == snapshotId)
        let items2 = try #require(page2Json["items"] as? [[String: Any]])
        #expect(items2.count == 1)
        #expect(items2[0]["localId"] as? String == "FEED-1/L0/001")

        // Out-of-range offset returns empty items with hasMore=false
        let page3Res = await router.handle(
            HTTPRequestData(
                method: "GET",
                path: "/assets/feed",
                query: ["offset": "50", "limit": "2", "snapshot": snapshotId],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: Data()
            )
        )
        let page3Json = try #require(
            try JSONSerialization.jsonObject(with: page3Res.body) as? [String: Any]
        )
        #expect(page3Json["hasMore"] as? Bool == false)
        #expect((page3Json["items"] as? [[String: Any]])?.isEmpty == true)

        // Evicted or expired snapshotId on offset > 0 MUST fail closed with 409 SNAPSHOT_EXPIRED!
        lib.snapshots.removeValue(forKey: snapshotId)
        let expiredRes = await router.handle(
            HTTPRequestData(
                method: "GET",
                path: "/assets/feed",
                query: ["offset": "2", "limit": "2", "snapshot": snapshotId],
                headers: ["origin": "https://picky.dev.hexly.ai", "authorization": "Bearer \(token)"],
                body: Data()
            )
        )
        #expect(expiredRes.status == 409)
        let expiredJson = try #require(
            try JSONSerialization.jsonObject(with: expiredRes.body) as? [String: Any]
        )
        let expiredErr = try #require(expiredJson["error"] as? [String: Any])
        #expect(expiredErr["code"] as? String == "SNAPSHOT_EXPIRED")
    }
}
