import CoreGraphics
import Foundation
import ImageIO
import Photos
import Testing
import UniformTypeIdentifiers
@testable import BridgeCore

final class FakePhotoLibrary: PhotoLibraryPort, @unchecked Sendable {
    var authorized = true
    var assets: [String: PhotoAssetRecord] = [:]
    var imageBytesByKey: [String: Data] = [:]
    var deletedCalls: [[String]] = []

    func authorizationStatus() -> PhotoAuthStatus {
        authorized ? .authorized : .denied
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

    func renderImage(localId: String, size: BridgeImageSize, allowNetwork: Bool) async throws -> RenderedMedia {
        guard let data = imageBytesByKey["\(localId):\(size.rawValue)"] else {
            throw BridgeMediaError.notFound
        }
        return RenderedMedia(data: data, contentType: "image/jpeg")
    }

    func deleteAssets(localIds: [String], protectedIds: Set<String>) async throws -> DeleteExecutionResult {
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

@Suite("BridgeRouter, Transcoder, HTTP Parser, and StateStore")
struct BridgeRouterTests {
    private let secret = String(repeating: "c", count: 64)
    private let nowSec: Int64 = 1_735_344_000

    private func makeRouter() -> (BridgeRouter, FakePhotoLibrary) {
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

    @Test("POST /delete-jobs/execute requires explicit protectedIds and enforces fail-closed guard")
    func deleteExecutionSafetyGuard() async throws {
        let (router, lib) = makeRouter()
        let token = try BridgeAuth.mintSessionToken(
            claims: BridgeSessionClaims(sub: "nocoo@gmail.com", deviceId: "mac-m5", exp: nowSec + 3600),
            secret: secret
        )

        // Missing protectedIds -> 400 fail-closed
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

        let payload = try JSONSerialization.data(withJSONObject: [
            "localIds": ["A1/L0/001", "DOC/L0/001", "FAV/L0/001", "ADJ/L0/001", "RO/L0/001"],
            "protectedIds": ["DOC/L0/001"],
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
        #expect(lib.deletedCalls == [["A1/L0/001"]])
        let json = try JSONSerialization.jsonObject(with: ok.body) as? [String: Any]
        #expect(json?["deletedIds"] as? [String] == ["A1/L0/001"])
        let skipped = json?["skippedIds"] as? [String] ?? []
        #expect(Set(skipped) == Set(["DOC/L0/001", "FAV/L0/001", "ADJ/L0/001", "RO/L0/001"]))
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
}
