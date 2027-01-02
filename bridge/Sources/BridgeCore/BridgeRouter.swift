import Darwin
import Foundation

public struct HTTPRequestData: Sendable {
    public let method: String
    public let path: String
    public let query: [String: String]
    public let headers: [String: String]
    public let body: Data

    public init(
        method: String,
        path: String,
        query: [String: String],
        headers: [String: String],
        body: Data
    ) {
        self.method = method.uppercased()
        self.path = path
        self.query = query
        var lowered: [String: String] = [:]
        for (k, v) in headers {
            lowered[k.lowercased()] = v
        }
        self.headers = lowered
        self.body = body
    }
}

public struct HTTPResponseData: Sendable {
    public let status: Int
    public let headers: [String: String]
    public let body: Data

    public init(status: Int, headers: [String: String] = [:], body: Data = Data()) {
        self.status = status
        self.headers = headers
        self.body = body
    }

    public static func json(_ object: Any, status: Int = 200, extraHeaders: [String: String] = [:]) -> HTTPResponseData {
        let data = (try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys])) ?? Data("{}".utf8)
        var headers = extraHeaders
        headers["Content-Type"] = "application/json; charset=utf-8"
        headers["Cache-Control"] = "no-store"
        headers["X-Picky-Bridge"] = "1"
        return HTTPResponseData(status: status, headers: headers, body: data)
    }

    public static func error(code: String, message: String, status: Int, extraHeaders: [String: String] = [:]) -> HTTPResponseData {
        json(["error": ["code": code, "message": message]], status: status, extraHeaders: extraHeaders)
    }
}

public enum GrantConsumeResult: Sendable, Equatable {
    case approved(executionNonce: String)
    case rejected(code: String, message: String, status: Int)
    case unreachable(message: String)
}

public protocol DeleteGrantVerifier: Sendable {
    func consumeGrant(
        jobId: Int,
        deviceId: String,
        libraryId: String,
        executionToken: String,
        localIds: [String],
        protectedIds: [String]
    ) async -> GrantConsumeResult
}

/// P0-3: Strict fail-closed validator for online consume-grant HTTP responses so Cloudflare Access
/// login redirects, HTML 200 pages, or mismatched JSON payloads can NEVER approve PhotoKit deletion.
public enum CloudConsumeResponseValidator {
    public static func validate(
        statusCode: Int,
        contentType: String?,
        body: Data,
        expectedJobId: Int,
        expectedDeviceId: String,
        expectedExecutionToken: String,
        expectedApprovedCount: Int
    ) -> GrantConsumeResult {
        if (300..<400).contains(statusCode) {
            return .unreachable(message: "Refused unexpected HTTP \(statusCode) redirect from cloud consume-grant")
        }
        let isJson = (contentType ?? "").lowercased().contains("application/json")
        guard isJson,
              let json = try? JSONSerialization.jsonObject(with: body) as? [String: Any]
        else {
            return .unreachable(message: "Unexpected non-JSON HTTP \(statusCode) response from cloud consume-grant")
        }
        if statusCode == 200 {
            guard (json["approved"] as? Bool) == true,
                  (json["protocolVersion"] as? Int) == BridgeRouter.deleteProtocolVersion,
                  (json["jobId"] as? Int) == expectedJobId,
                  (json["deviceId"] as? String) == expectedDeviceId,
                  (json["executionToken"] as? String) == expectedExecutionToken,
                  (json["phase"] as? String) == "executing",
                  (json["approvedCount"] as? Int) == expectedApprovedCount,
                  let nonce = json["executionNonce"] as? String,
                  !nonce.isEmpty
            else {
                return .unreachable(message: "Cloud consume-grant 200 payload failed strict schema/binding verification")
            }
            return .approved(executionNonce: nonce)
        }
        if let err = json["error"] as? [String: Any],
           let code = err["code"] as? String
        {
            let msg = (err["message"] as? String) ?? "Cloud rejected delete grant (\(code))"
            return .rejected(code: code, message: msg, status: statusCode)
        }
        return .unreachable(message: "Unexpected HTTP \(statusCode) error response from cloud consume-grant")
    }
}

private enum DeleteLedgerEntry: Codable, Sendable, Equatable {
    case inProgress
    case interrupted
    case completed(jobId: Int, executionNonce: String, executedAtMs: Int64, deletedIds: [String], skippedIds: [String])
    case failed(jobId: Int, executionNonce: String?, executedAtMs: Int64, message: String)
}

private struct PersistedLedgerFile: Codable {
    var schemaVersion: Int
    var order: [String]
    var entries: [String: DeleteLedgerEntry]
}

private final class DeleteExecutionLedger: @unchecked Sendable {
    private static let currentSchemaVersion = 2
    private let lock = NSLock()
    private let fileURL: URL?
    private let lockFd: Int32
    let hasExclusiveLock: Bool
    private var entries: [String: DeleteLedgerEntry] = [:]
    private var order: [String] = []
    private let maxEntries = 200

    init(fileURL: URL? = nil) {
        self.fileURL = fileURL
        if let fileURL {
            let dir = fileURL.deletingLastPathComponent()
            try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let lockPath = dir.appendingPathComponent(".\(fileURL.lastPathComponent).lock").path
            let fd = open(lockPath, O_CREAT | O_RDWR | O_CLOEXEC, S_IRUSR | S_IWUSR)
            if fd >= 0 && flock(fd, LOCK_EX | LOCK_NB) == 0 {
                self.lockFd = fd
                self.hasExclusiveLock = true
                if let data = try? Data(contentsOf: fileURL) {
                    let loaded = Self.loadEntriesWithUpgrade(from: data, fileURL: fileURL)
                    self.order = loaded.order
                    self.entries = loaded.entries
                    if loaded.needsPersist {
                        self.persistLocked()
                    }
                }
            } else {
                // P0-1: Another live Bridge process holds the exclusive ledger lock! Fail closed:
                // NEVER touch delete-ledger.json and refuse both execute and reconcile-proof.
                if fd >= 0 {
                    close(fd)
                }
                self.lockFd = -1
                self.hasExclusiveLock = false
            }
        } else {
            self.lockFd = -1
            self.hasExclusiveLock = true
        }
    }

    /// P2-3: Versioned per-entry decoding so upgrading from pre-v3 ledger formats (missing
    /// `schemaVersion`, missing `executedAt`, or second-only `executedAt` without `executedAtMs`)
    /// NEVER drops the entire ledger file. Legacy entries without trustworthy millisecond execution
    /// timestamps and prior `.inProgress` entries are safely downgraded to `.interrupted` so they
    /// recover through controlled Bridge reconcile while all valid v2 entries remain intact.
    private static func loadEntriesWithUpgrade(
        from data: Data,
        fileURL: URL
    ) -> (order: [String], entries: [String: DeleteLedgerEntry], needsPersist: Bool) {
        guard let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
            // Preserve unreadable corrupted file for diagnostics instead of silently overwriting.
            let backupURL = fileURL.deletingLastPathComponent()
                .appendingPathComponent("\(fileURL.lastPathComponent).corrupt.\(Int64(Date().timeIntervalSince1970)).bak")
            _ = try? FileManager.default.copyItem(at: fileURL, to: backupURL)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: backupURL.path)
            return ([], [:], false)
        }

        let schemaVersion = root["schemaVersion"] as? Int ?? 1
        var loadedOrder = root["order"] as? [String] ?? []
        let rawEntries = root["entries"] as? [String: Any] ?? [:]
        var recovered: [String: DeleteLedgerEntry] = [:]
        var needsPersist = schemaVersion != currentSchemaVersion
        let decoder = JSONDecoder()

        for (token, rawEntry) in rawEntries {
            guard JSONSerialization.isValidJSONObject(rawEntry),
                  let entryData = try? JSONSerialization.data(withJSONObject: rawEntry)
            else {
                recovered[token] = .interrupted
                needsPersist = true
                continue
            }

            if let decoded = try? decoder.decode(DeleteLedgerEntry.self, from: entryData) {
                if case .inProgress = decoded {
                    // Safe to convert stale .inProgress -> .interrupted ONLY because we hold the
                    // OS-kernel process-lifetime exclusive flock (any prior Bridge process exited).
                    recovered[token] = .interrupted
                    needsPersist = true
                } else {
                    recovered[token] = decoded
                }
                continue
            }

            // Tolerant upgrade of legacy pre-v3 completed/failed/inProgress/interrupted entries:
            // route legacy records lacking executedAtMs into controlled `.interrupted` reconciliation
            // while keeping every valid v2 record in the same file untouched.
            if let dict = rawEntry as? [String: Any],
               dict["inProgress"] != nil || dict["interrupted"] != nil || dict["completed"] != nil || dict["failed"] != nil
            {
                recovered[token] = .interrupted
                needsPersist = true
            } else {
                recovered[token] = .interrupted
                needsPersist = true
            }
        }

        let recoveredKeys = Set(recovered.keys)
        loadedOrder = loadedOrder.filter { recoveredKeys.contains($0) }
        let orderedSet = Set(loadedOrder)
        for token in recovered.keys.sorted() where !orderedSet.contains(token) {
            loadedOrder.append(token)
            needsPersist = true
        }
        return (loadedOrder, recovered, needsPersist)
    }

    deinit {
        if lockFd >= 0 {
            flock(lockFd, LOCK_UN)
            close(lockFd)
        }
    }

    private func persistLocked() {
        guard hasExclusiveLock, let fileURL else { return }
        let payload = PersistedLedgerFile(
            schemaVersion: Self.currentSchemaVersion,
            order: order,
            entries: entries
        )
        guard let data = try? JSONEncoder().encode(payload) else { return }
        let dir = fileURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let tmp = dir.appendingPathComponent(".\(fileURL.lastPathComponent).\(UUID().uuidString).tmp")
        if FileManager.default.createFile(atPath: tmp.path, contents: data, attributes: [.posixPermissions: 0o600]) {
            _ = try? FileManager.default.replaceItemAt(fileURL, withItemAt: tmp)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
        }
    }

    func begin(token: String) -> DeleteLedgerEntry? {
        lock.lock()
        defer { lock.unlock() }
        guard hasExclusiveLock else {
            return .inProgress
        }
        if let existing = entries[token] {
            return existing
        }
        entries[token] = .inProgress
        order.append(token)
        if order.count > maxEntries, let oldest = order.first {
            order.removeFirst()
            if case .inProgress = entries[oldest] {
                order.append(oldest)
            } else {
                entries.removeValue(forKey: oldest)
            }
        }
        persistLocked()
        return nil
    }

    func finish(token: String, entry: DeleteLedgerEntry) {
        lock.lock()
        defer { lock.unlock() }
        guard hasExclusiveLock else { return }
        entries[token] = entry
        persistLocked()
    }

    func get(token: String) -> DeleteLedgerEntry? {
        lock.lock()
        defer { lock.unlock() }
        guard hasExclusiveLock else {
            return .inProgress
        }
        return entries[token]
    }

    func hasAnyInProgress() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard hasExclusiveLock else {
            return true
        }
        for entry in entries.values {
            if case .inProgress = entry {
                return true
            }
        }
        return false
    }
}

public final class BridgeRouter: Sendable {
    public static let version = "0.6.1"
    public static let deleteProtocolVersion = 3
    public static let mediaUrlTTLSec: Int64 = 300
    public static let reconcileProofTTLSec: Int64 = 30

    private let deviceId: String
    private let bridgeSecret: String
    private let photoLibrary: PhotoLibraryPort
    private let grantVerifier: DeleteGrantVerifier?
    private let dayOrganizer: DayOrganizerService?
    private let dayContextEnricher: DayContextEnricher
    private let clockMs: @Sendable () -> Int64
    private let deleteLedger: DeleteExecutionLedger

    private func clock() -> Int64 {
        clockMs() / 1000
    }

    public var hasExclusiveLedgerLock: Bool {
        deleteLedger.hasExclusiveLock
    }

    public init(
        deviceId: String,
        bridgeSecret: String,
        photoLibrary: PhotoLibraryPort,
        grantVerifier: DeleteGrantVerifier? = nil,
        dayOrganizer: DayOrganizerService? = nil,
        dayContextEnricher: DayContextEnricher = DayContextEnricher(),
        ledgerURL: URL? = nil,
        clockMs: (@Sendable () -> Int64)? = nil,
        clock: (@Sendable () -> Int64)? = nil
    ) {
        self.deviceId = deviceId
        self.bridgeSecret = bridgeSecret
        self.photoLibrary = photoLibrary
        self.grantVerifier = grantVerifier
        self.dayOrganizer = dayOrganizer
        self.dayContextEnricher = dayContextEnricher
        if let clockMs {
            self.clockMs = clockMs
        } else if let clock {
            self.clockMs = { clock() * 1000 }
        } else {
            self.clockMs = { Int64(ceil(Date().timeIntervalSince1970 * 1000.0)) }
        }
        self.deleteLedger = DeleteExecutionLedger(fileURL: ledgerURL)
    }

    public func handle(_ request: HTTPRequestData) async -> HTTPResponseData {
        let isImageRoute = request.path.hasPrefix("/assets/") && request.path.hasSuffix("/image")
        let origin = request.headers["origin"]
        if let origin, !BridgeAuth.isAllowedOrigin(origin) {
            let extraHeaders = isImageRoute ? ["Cross-Origin-Resource-Policy": "cross-origin"] : [:]
            return HTTPResponseData.error(
                code: "FORBIDDEN",
                message: "Disallowed Origin",
                status: 403,
                extraHeaders: extraHeaders
            )
        }

        let corsHeaders = makeCORSHeaders(origin: origin)

        if request.method == "OPTIONS" {
            guard origin != nil else {
                let extraHeaders = isImageRoute ? ["Cross-Origin-Resource-Policy": "cross-origin"] : [:]
                return HTTPResponseData.error(
                    code: "FORBIDDEN",
                    message: "Missing Origin on preflight",
                    status: 403,
                    extraHeaders: extraHeaders
                )
            }
            var preflight = corsHeaders
            if isImageRoute {
                preflight["Cross-Origin-Resource-Policy"] = "cross-origin"
            }
            preflight["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
            preflight["Access-Control-Allow-Headers"] = "Authorization, Content-Type"
            preflight["Access-Control-Max-Age"] = "600"
            return HTTPResponseData(status: 204, headers: preflight, body: Data())
        }

        if request.path == "/health" {
            guard request.method == "GET" else {
                var h = corsHeaders
                h["Allow"] = "GET"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            let authStatus = photoLibrary.authorizationStatus()
            let libId: Any = photoLibrary.libraryIdentifier() ?? NSNull()
            return HTTPResponseData.json(
                [
                    "online": true,
                    "version": Self.version,
                    "deleteProtocolVersion": Self.deleteProtocolVersion,
                    "deviceId": deviceId,
                    "libraryId": libId,
                    "canConsumeGrant": grantVerifier != nil,
                    "canOrganize": dayOrganizer != nil,
                    "photosAuthorized": authStatus == .authorized || authStatus == .limited,
                    "authorizationStatus": authStatus.rawValue,
                    "assetCount": photoLibrary.totalAssetCount(),
                ],
                status: 200,
                extraHeaders: corsHeaders
            )
        }

        if request.path == "/media/sign" {
            guard request.method == "POST" else {
                var h = corsHeaders
                h["Allow"] = "POST"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            guard verifyBearer(request) != nil else {
                return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid bridge session token", status: 401, extraHeaders: corsHeaders)
            }
            return handleMediaSign(request, corsHeaders: corsHeaders)
        }

        if isImageRoute {
            guard request.method == "GET" else {
                var h = corsHeaders
                h["Allow"] = "GET"
                h["Cross-Origin-Resource-Policy"] = "cross-origin"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            return await handleImage(request, corsHeaders: corsHeaders)
        }

        if request.path == "/assets/feed" {
            guard request.method == "GET" else {
                var h = corsHeaders
                h["Allow"] = "GET"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            guard verifyBearer(request) != nil else {
                return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid bridge session token", status: 401, extraHeaders: corsHeaders)
            }
            return handleAssetFeed(request, corsHeaders: corsHeaders)
        }

        if request.path.hasPrefix("/assets/day/") {
            guard request.method == "GET" else {
                var h = corsHeaders
                h["Allow"] = "GET"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            guard verifyBearer(request) != nil else {
                return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid bridge session token", status: 401, extraHeaders: corsHeaders)
            }
            let rawDay = String(request.path.dropFirst("/assets/day/".count))
            let dayKey = rawDay.removingPercentEncoding ?? rawDay
            return handleAssetDay(dayKey: dayKey, corsHeaders: corsHeaders)
        }

        if request.path == "/days/calendar" {
            guard request.method == "GET" else {
                var h = corsHeaders
                h["Allow"] = "GET"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            guard verifyBearer(request) != nil else {
                return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid bridge session token", status: 401, extraHeaders: corsHeaders)
            }
            return handleDaysCalendar(request, corsHeaders: corsHeaders)
        }

        if request.path.hasPrefix("/days/") && request.path.hasSuffix("/context") {
            guard request.method == "GET" else {
                var h = corsHeaders
                h["Allow"] = "GET"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            guard verifyBearer(request) != nil else {
                return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid bridge session token", status: 401, extraHeaders: corsHeaders)
            }
            let inner = String(request.path.dropFirst("/days/".count).dropLast("/context".count))
            let dayKey = inner.removingPercentEncoding ?? inner
            return await handleDayContext(dayKey: dayKey, corsHeaders: corsHeaders)
        }

        if request.path == "/organize/analyze" {
            guard request.method == "POST" else {
                var h = corsHeaders
                h["Allow"] = "POST"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            guard verifyBearer(request) != nil else {
                return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid bridge session token", status: 401, extraHeaders: corsHeaders)
            }
            return await handleOrganizeAnalyze(request, corsHeaders: corsHeaders)
        }

        if request.path == "/organize/commit" {
            guard request.method == "POST" else {
                var h = corsHeaders
                h["Allow"] = "POST"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            guard verifyBearer(request) != nil else {
                return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid bridge session token", status: 401, extraHeaders: corsHeaders)
            }
            return await handleOrganizeCommit(request, corsHeaders: corsHeaders)
        }

        if request.path == "/assets/recent" {
            guard request.method == "GET" else {
                var h = corsHeaders
                h["Allow"] = "GET"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            guard verifyBearer(request) != nil else {
                return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid bridge session token", status: 401, extraHeaders: corsHeaders)
            }
            let days = min(max(Int(request.query["days"] ?? "30") ?? 30, 1), 3650)
            let assets = photoLibrary.fetchRecentAssets(days: days)
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            let body = (try? encoder.encode(["assets": assets])) ?? Data("{\"assets\":[]}".utf8)
            var h = corsHeaders
            h["Content-Type"] = "application/json; charset=utf-8"
            h["Cache-Control"] = "no-store"
            return HTTPResponseData(status: 200, headers: h, body: body)
        }

        if request.path == "/delete-jobs/execute" {
            guard request.method == "POST" else {
                var h = corsHeaders
                h["Allow"] = "POST"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            guard verifyBearer(request) != nil else {
                return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid bridge session token", status: 401, extraHeaders: corsHeaders)
            }
            return await handleDeleteExecute(request, corsHeaders: corsHeaders)
        }

        if request.path.hasPrefix("/delete-jobs/status/") {
            guard request.method == "GET" else {
                var h = corsHeaders
                h["Allow"] = "GET"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            guard verifyBearer(request) != nil else {
                return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid bridge session token", status: 401, extraHeaders: corsHeaders)
            }
            let rawToken = String(request.path.dropFirst("/delete-jobs/status/".count))
            let token = rawToken.removingPercentEncoding ?? rawToken
            return handleDeleteStatus(token: token, corsHeaders: corsHeaders)
        }

        if request.path == "/delete-jobs/reconcile-proof" {
            guard request.method == "POST" else {
                var h = corsHeaders
                h["Allow"] = "POST"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            guard verifyBearer(request) != nil else {
                return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid bridge session token", status: 401, extraHeaders: corsHeaders)
            }
            return handleReconcileProof(request, corsHeaders: corsHeaders)
        }

        if request.path == "/assets/exists" {
            guard request.method == "POST" else {
                var h = corsHeaders
                h["Allow"] = "POST"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            guard verifyBearer(request) != nil else {
                return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid bridge session token", status: 401, extraHeaders: corsHeaders)
            }
            return handleAssetsExists(request, corsHeaders: corsHeaders)
        }

        return HTTPResponseData.error(code: "NOT_FOUND", message: "No route for \(request.path)", status: 404, extraHeaders: corsHeaders)
    }

    private func makeCORSHeaders(origin: String?) -> [String: String] {
        guard let origin, BridgeAuth.isAllowedOrigin(origin) else {
            return ["Vary": "Origin"]
        }
        return [
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Private-Network": "true",
            "Access-Control-Expose-Headers": "X-Picky-Bridge",
            "Cross-Origin-Resource-Policy": "cross-origin",
            "Vary": "Origin",
        ]
    }

    private func verifyBearer(_ request: HTTPRequestData) -> BridgeSessionClaims? {
        guard let auth = request.headers["authorization"], auth.hasPrefix("Bearer ") else {
            return nil
        }
        let token = String(auth.dropFirst("Bearer ".count)).trimmingCharacters(in: .whitespaces)
        return BridgeAuth.verifySessionToken(token, secret: bridgeSecret, nowSec: clock())
    }

    private struct MediaSignRequest: Decodable {
        struct Item: Decodable {
            let localId: String
            let size: String
            let allowNetwork: Bool?
        }
        let items: [Item]
    }

    private func makeSignedMediaPath(
        localId: String,
        size: BridgeImageSize,
        allowNetwork: Bool,
        exp: Int64
    ) -> (sig: String, path: String) {
        let sig = BridgeAuth.signMediaURL(
            localId: localId,
            size: size.rawValue,
            allowNetwork: allowNetwork,
            exp: exp,
            secret: bridgeSecret
        )
        let encodedId = localId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed)?
            .replacingOccurrences(of: "/", with: "%2F") ?? localId
        let relativeUrl = "/assets/\(encodedId)/image?size=\(size.rawValue)&network=\(allowNetwork ? 1 : 0)&exp=\(exp)&sig=\(sig)"
        return (sig, relativeUrl)
    }

    private struct AssetFeedItemPayload: Encodable {
        let localId: String
        let filename: String
        let creationTs: Double
        let dayKey: String
        let captureTzOffset: Int
        let pixelWidth: Int
        let pixelHeight: Int
        let isFavorite: Bool
        let isScreenshot: Bool
        let isLivePhoto: Bool
        let isUserAdjusted: Bool
        let burstId: String?
        let canDelete: Bool
        let lat: Double?
        let lng: Double?
        let signedThumbPath: String
    }

    private struct AssetFeedResponsePayload: Encodable {
        let totalCount: Int
        let offset: Int
        let limit: Int
        let hasMore: Bool
        let nextOffset: Int
        let snapshotId: String
        let signExp: Int64
        let items: [AssetFeedItemPayload]
    }

    private func handleAssetFeed(_ request: HTTPRequestData, corsHeaders: [String: String]) -> HTTPResponseData {
        let offset = max(0, Int(request.query["offset"] ?? "0") ?? 0)
        let limit = min(max(Int(request.query["limit"] ?? "60") ?? 60, 1), 100)
        let rawSnapshot = request.query["snapshot"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let snapshotId = (rawSnapshot?.isEmpty == false) ? rawSnapshot : nil
        let rawUntilDay = request.query["untilDay"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let untilDay = (rawUntilDay?.isEmpty == false) ? rawUntilDay : nil
        if let untilDay, !LiveDayOrganizer.isValidDayKey(untilDay) {
            return HTTPResponseData.error(
                code: "BAD_REQUEST",
                message: "Invalid untilDay (expected YYYY-MM-DD)",
                status: 400,
                extraHeaders: corsHeaders
            )
        }
        let page: AssetFeedPage
        do {
            page = try photoLibrary.fetchAssetFeed(
                offset: offset,
                limit: limit,
                snapshotId: snapshotId,
                untilDay: untilDay
            )
        } catch BridgeFeedError.snapshotExpired {
            return HTTPResponseData.error(
                code: "SNAPSHOT_EXPIRED",
                message: "Feed snapshot expired or evicted; reload from offset 0",
                status: 409,
                extraHeaders: corsHeaders
            )
        } catch {
            return HTTPResponseData.error(
                code: "INTERNAL_ERROR",
                message: "Failed to fetch asset feed",
                status: 500,
                extraHeaders: corsHeaders
            )
        }
        let exp = clock() + Self.mediaUrlTTLSec

        let items = page.items.map { asset -> AssetFeedItemPayload in
            let signed = makeSignedMediaPath(
                localId: asset.localId,
                size: .px512,
                allowNetwork: false,
                exp: exp
            )
            return AssetFeedItemPayload(
                localId: asset.localId,
                filename: asset.filename,
                creationTs: asset.creationTs,
                dayKey: asset.dayKey,
                captureTzOffset: asset.captureTzOffset,
                pixelWidth: asset.pixelWidth,
                pixelHeight: asset.pixelHeight,
                isFavorite: asset.isFavorite,
                isScreenshot: asset.isScreenshot,
                isLivePhoto: asset.isLivePhoto,
                isUserAdjusted: asset.isUserAdjusted,
                burstId: asset.burstId,
                canDelete: asset.canDelete,
                lat: asset.lat,
                lng: asset.lng,
                signedThumbPath: signed.path
            )
        }

        let nextOffset = min(page.totalCount, offset + items.count)
        let payload = AssetFeedResponsePayload(
            totalCount: page.totalCount,
            offset: offset,
            limit: limit,
            hasMore: nextOffset < page.totalCount && !items.isEmpty,
            nextOffset: nextOffset,
            snapshotId: page.snapshotId,
            signExp: exp,
            items: items
        )

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let body = (try? encoder.encode(payload)) ?? Data("{\"totalCount\":0,\"offset\":0,\"limit\":60,\"hasMore\":false,\"nextOffset\":0,\"snapshotId\":\"\",\"signExp\":0,\"items\":[]}".utf8)
        var h = corsHeaders
        h["Content-Type"] = "application/json; charset=utf-8"
        h["Cache-Control"] = "no-store"
        return HTTPResponseData(status: 200, headers: h, body: body)
    }

    private struct AssetDayResponsePayload: Encodable {
        let dayKey: String
        let libraryId: String?
        let totalCount: Int
        let signExp: Int64
        let items: [AssetFeedItemPayload]
    }

    private func handleAssetDay(dayKey: String, corsHeaders: [String: String]) -> HTTPResponseData {
        guard LiveDayOrganizer.isValidDayKey(dayKey) else {
            return HTTPResponseData.error(
                code: "BAD_REQUEST",
                message: "Invalid day key (expected YYYY-MM-DD)",
                status: 400,
                extraHeaders: corsHeaders
            )
        }
        let assets = photoLibrary.fetchAssets(forDay: dayKey)
        let exp = clock() + Self.mediaUrlTTLSec
        let items = assets.map { asset -> AssetFeedItemPayload in
            let signed = makeSignedMediaPath(
                localId: asset.localId,
                size: .px512,
                allowNetwork: false,
                exp: exp
            )
            return AssetFeedItemPayload(
                localId: asset.localId,
                filename: asset.filename,
                creationTs: asset.creationTs,
                dayKey: asset.dayKey,
                captureTzOffset: asset.captureTzOffset,
                pixelWidth: asset.pixelWidth,
                pixelHeight: asset.pixelHeight,
                isFavorite: asset.isFavorite,
                isScreenshot: asset.isScreenshot,
                isLivePhoto: asset.isLivePhoto,
                isUserAdjusted: asset.isUserAdjusted,
                burstId: asset.burstId,
                canDelete: asset.canDelete,
                lat: asset.lat,
                lng: asset.lng,
                signedThumbPath: signed.path
            )
        }
        let payload = AssetDayResponsePayload(
            dayKey: dayKey,
            libraryId: photoLibrary.libraryIdentifier(),
            totalCount: items.count,
            signExp: exp,
            items: items
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let body = (try? encoder.encode(payload)) ?? Data("{\"dayKey\":\"\",\"totalCount\":0,\"signExp\":0,\"items\":[]}".utf8)
        var h = corsHeaders
        h["Content-Type"] = "application/json; charset=utf-8"
        h["Cache-Control"] = "no-store"
        return HTTPResponseData(status: 200, headers: h, body: body)
    }

    private func handleDayContext(dayKey: String, corsHeaders: [String: String]) async -> HTTPResponseData {
        guard LiveDayOrganizer.isValidDayKey(dayKey) else {
            return HTTPResponseData.error(
                code: "BAD_REQUEST",
                message: "Invalid day key (expected YYYY-MM-DD)",
                status: 400,
                extraHeaders: corsHeaders
            )
        }
        let assets = photoLibrary.fetchAssets(forDay: dayKey)
        let context = await dayContextEnricher.enrich(dayKey: dayKey, assets: assets)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        guard let body = try? encoder.encode(context) else {
            return HTTPResponseData.error(
                code: "INTERNAL_ERROR",
                message: "Failed to encode day context",
                status: 500,
                extraHeaders: corsHeaders
            )
        }
        var h = corsHeaders
        h["Content-Type"] = "application/json; charset=utf-8"
        h["Cache-Control"] = "no-store"
        return HTTPResponseData(status: 200, headers: h, body: body)
    }

    private struct DayCalendarItemPayload: Encodable {
        let dayKey: String
        let photoCount: Int
        let coverLocalId: String
        let coverSignedThumbPath: String
        let previewLocalIds: [String]?
        let previewSignedThumbPaths: [String]?
        let latestTs: Double
    }

    private struct DayCalendarResponsePayload: Encodable {
        let totalDays: Int
        let offset: Int
        let limit: Int
        let hasMore: Bool
        let nextOffset: Int
        let aroundIndex: Int?
        let newerDayKey: String?
        let olderDayKey: String?
        let availableYears: [Int]
        let signExp: Int64
        let items: [DayCalendarItemPayload]
    }

    private static func isValidMonthKey(_ raw: String) -> Bool {
        guard raw.count == 7 else { return false }
        let parts = raw.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 2, parts[0].count == 4, parts[1].count == 2,
              parts.allSatisfy({ $0.allSatisfy({ ch in ch.isASCII && ch.isNumber }) }),
              let y = Int(parts[0]), let m = Int(parts[1])
        else { return false }
        return (1900...2200).contains(y) && (1...12).contains(m)
    }

    private static func parseYearKey(_ raw: String) -> Int? {
        guard raw.count == 4,
              raw.allSatisfy({ $0.isASCII && $0.isNumber }),
              let y = Int(raw),
              (1900...2200).contains(y)
        else { return nil }
        return y
    }

    private func handleDaysCalendar(_ request: HTTPRequestData, corsHeaders: [String: String]) -> HTTPResponseData {
        let offset = max(0, Int(request.query["offset"] ?? "0") ?? 0)
        let limit = min(max(Int(request.query["limit"] ?? "60") ?? 60, 1), 120)
        let rawAround = request.query["around"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let around = (rawAround?.isEmpty == false) ? rawAround : nil

        let rawMonth = request.query["month"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let month = (rawMonth?.isEmpty == false) ? rawMonth : nil
        if let month, !Self.isValidMonthKey(month) {
            return HTTPResponseData.error(
                code: "BAD_REQUEST",
                message: "Invalid month (expected YYYY-MM)",
                status: 400,
                extraHeaders: corsHeaders
            )
        }

        let rawYear = request.query["year"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        var year: Int? = nil
        if let rawYear, !rawYear.isEmpty {
            guard let parsedYear = Self.parseYearKey(rawYear) else {
                return HTTPResponseData.error(
                    code: "BAD_REQUEST",
                    message: "Invalid year (expected YYYY)",
                    status: 400,
                    extraHeaders: corsHeaders
                )
            }
            year = parsedYear
        }
        if let month, let year, !month.hasPrefix(String(format: "%04d-", year)) {
            return HTTPResponseData.error(
                code: "BAD_REQUEST",
                message: "month does not match year",
                status: 400,
                extraHeaders: corsHeaders
            )
        }

        let page = photoLibrary.fetchDayCalendar(
            offset: offset,
            limit: limit,
            around: around,
            year: year,
            month: month
        )
        let exp = clock() + Self.mediaUrlTTLSec
        let includeMultiPreview = month != nil
        let items = page.items.map { day -> DayCalendarItemPayload in
            if includeMultiPreview {
                let idsToSign = day.previewLocalIds.isEmpty
                    ? [day.coverLocalId]
                    : Array(day.previewLocalIds.prefix(4))
                let signedPaths = idsToSign.map { id in
                    makeSignedMediaPath(
                        localId: id,
                        size: .px512,
                        allowNetwork: false,
                        exp: exp
                    ).path
                }
                let coverId = idsToSign.first ?? day.coverLocalId
                let coverPath = signedPaths.first ?? makeSignedMediaPath(
                    localId: day.coverLocalId,
                    size: .px512,
                    allowNetwork: false,
                    exp: exp
                ).path
                return DayCalendarItemPayload(
                    dayKey: day.dayKey,
                    photoCount: day.photoCount,
                    coverLocalId: coverId,
                    coverSignedThumbPath: coverPath,
                    previewLocalIds: idsToSign,
                    previewSignedThumbPaths: signedPaths,
                    latestTs: day.latestTs
                )
            }
            let coverPath = makeSignedMediaPath(
                localId: day.coverLocalId,
                size: .px512,
                allowNetwork: false,
                exp: exp
            ).path
            return DayCalendarItemPayload(
                dayKey: day.dayKey,
                photoCount: day.photoCount,
                coverLocalId: day.coverLocalId,
                coverSignedThumbPath: coverPath,
                previewLocalIds: nil,
                previewSignedThumbPaths: nil,
                latestTs: day.latestTs
            )
        }
        let isScoped = month != nil || year != nil
        let effectiveOffset = isScoped ? 0 : offset
        let effectiveLimit = isScoped ? items.count : limit
        let nextOffset = isScoped ? items.count : min(page.totalDays, offset + items.count)
        let payload = DayCalendarResponsePayload(
            totalDays: page.totalDays,
            offset: effectiveOffset,
            limit: effectiveLimit,
            hasMore: !isScoped && nextOffset < page.totalDays && !items.isEmpty,
            nextOffset: nextOffset,
            aroundIndex: page.aroundIndex,
            newerDayKey: page.newerDayKey,
            olderDayKey: page.olderDayKey,
            availableYears: page.availableYears,
            signExp: exp,
            items: items
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let body = (try? encoder.encode(payload)) ?? Data("{\"totalDays\":0,\"offset\":0,\"limit\":60,\"hasMore\":false,\"nextOffset\":0,\"signExp\":0,\"items\":[]}".utf8)
        var h = corsHeaders
        h["Content-Type"] = "application/json; charset=utf-8"
        h["Cache-Control"] = "no-store"
        return HTTPResponseData(status: 200, headers: h, body: body)
    }

    private struct OrganizeAnalyzePayload: Decodable {
        let dayKey: String
        let storyModel: String?
    }

    private func handleOrganizeAnalyze(_ request: HTTPRequestData, corsHeaders: [String: String]) async -> HTTPResponseData {
        guard let dayOrganizer else {
            return HTTPResponseData.error(
                code: "ORGANIZER_UNAVAILABLE",
                message: "Bridge organizer service is not configured",
                status: 503,
                extraHeaders: corsHeaders
            )
        }
        guard let payload = try? JSONDecoder().decode(OrganizeAnalyzePayload.self, from: request.body),
              LiveDayOrganizer.isValidDayKey(payload.dayKey)
        else {
            return HTTPResponseData.error(
                code: "BAD_REQUEST",
                message: "Payload must include valid dayKey (YYYY-MM-DD)",
                status: 400,
                extraHeaders: corsHeaders
            )
        }
        do {
            let analysis = try await dayOrganizer.analyzeDay(
                dayKey: payload.dayKey,
                storyModel: payload.storyModel,
                photoLibrary: photoLibrary
            )
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            let body = try encoder.encode(analysis)
            var h = corsHeaders
            h["Content-Type"] = "application/json; charset=utf-8"
            h["Cache-Control"] = "no-store"
            return HTTPResponseData(status: 200, headers: h, body: body)
        } catch let err as DayOrganizeError {
            return mapOrganizeError(err, corsHeaders: corsHeaders)
        } catch {
            return HTTPResponseData.error(
                code: "ORGANIZE_FAILED",
                message: error.localizedDescription,
                status: 500,
                extraHeaders: corsHeaders
            )
        }
    }

    private func handleOrganizeCommit(_ request: HTTPRequestData, corsHeaders: [String: String]) async -> HTTPResponseData {
        guard let dayOrganizer else {
            return HTTPResponseData.error(
                code: "ORGANIZER_UNAVAILABLE",
                message: "Bridge organizer service is not configured",
                status: 503,
                extraHeaders: corsHeaders
            )
        }
        guard let payload = try? JSONDecoder().decode(DayOrganizeCommitRequest.self, from: request.body),
              LiveDayOrganizer.isValidDayKey(payload.dayKey)
        else {
            return HTTPResponseData.error(
                code: "BAD_REQUEST",
                message: "Invalid organize commit payload",
                status: 400,
                extraHeaders: corsHeaders
            )
        }
        do {
            let result = try await dayOrganizer.commitDay(
                request: payload,
                photoLibrary: photoLibrary,
                deviceId: deviceId,
                bridgeSecret: bridgeSecret
            )
            let encoder = JSONEncoder()
            encoder.outputFormatting = [.sortedKeys]
            let body = try encoder.encode(result)
            var h = corsHeaders
            h["Content-Type"] = "application/json; charset=utf-8"
            h["Cache-Control"] = "no-store"
            return HTTPResponseData(status: 200, headers: h, body: body)
        } catch let err as DayOrganizeError {
            return mapOrganizeError(err, corsHeaders: corsHeaders)
        } catch {
            return HTTPResponseData.error(
                code: "ORGANIZE_COMMIT_FAILED",
                message: error.localizedDescription,
                status: 500,
                extraHeaders: corsHeaders
            )
        }
    }

    private func mapOrganizeError(_ error: DayOrganizeError, corsHeaders: [String: String]) -> HTTPResponseData {
        switch error {
        case .invalidDayKey:
            return HTTPResponseData.error(code: "BAD_REQUEST", message: "Invalid dayKey", status: 400, extraHeaders: corsHeaders)
        case .badRequest(let msg):
            return HTTPResponseData.error(code: "BAD_REQUEST", message: msg, status: 400, extraHeaders: corsHeaders)
        case .noPhotosForDay:
            return HTTPResponseData.error(code: "NOT_FOUND", message: "当天没有找到照片", status: 404, extraHeaders: corsHeaders)
        case .missingCredentials(let msg):
            return HTTPResponseData.error(code: "MISSING_CREDENTIALS", message: msg, status: 503, extraHeaders: corsHeaders)
        case .aiServiceFailed(let msg):
            return HTTPResponseData.error(code: "AI_SERVICE_FAILED", message: msg, status: 502, extraHeaders: corsHeaders)
        case .cloudSyncFailed(let msg):
            return HTTPResponseData.error(code: "CLOUD_SYNC_FAILED", message: msg, status: 502, extraHeaders: corsHeaders)
        case .libraryUnavailable:
            return HTTPResponseData.error(code: "LIBRARY_UNAVAILABLE", message: "Apple Photos library unavailable", status: 409, extraHeaders: corsHeaders)
        case .libraryMismatch(let msg):
            return HTTPResponseData.error(code: "LIBRARY_MISMATCH", message: msg, status: 409, extraHeaders: corsHeaders)
        case .snapshotDrift(let msg):
            return HTTPResponseData.error(code: "SNAPSHOT_DRIFT", message: msg, status: 409, extraHeaders: corsHeaders)
        }
    }

    private func handleMediaSign(_ request: HTTPRequestData, corsHeaders: [String: String]) -> HTTPResponseData {
        guard let payload = try? JSONDecoder().decode(MediaSignRequest.self, from: request.body),
              payload.items.count <= 200
        else {
            return HTTPResponseData.error(code: "BAD_REQUEST", message: "Invalid media sign payload", status: 400, extraHeaders: corsHeaders)
        }

        let exp = clock() + Self.mediaUrlTTLSec
        var signedItems: [[String: Any]] = []
        for item in payload.items {
            guard !item.localId.isEmpty, let size = BridgeImageSize(rawValue: item.size) else {
                return HTTPResponseData.error(code: "BAD_REQUEST", message: "Invalid item localId or size", status: 400, extraHeaders: corsHeaders)
            }
            let allowNet = item.allowNetwork ?? false
            let signed = makeSignedMediaPath(
                localId: item.localId,
                size: size,
                allowNetwork: allowNet,
                exp: exp
            )
            signedItems.append([
                "localId": item.localId,
                "size": size.rawValue,
                "allowNetwork": allowNet,
                "exp": exp,
                "sig": signed.sig,
                "path": signed.path,
            ])
        }

        return HTTPResponseData.json(
            ["exp": exp, "items": signedItems],
            status: 200,
            extraHeaders: corsHeaders
        )
    }

    private func handleImage(_ request: HTTPRequestData, corsHeaders: [String: String]) async -> HTTPResponseData {
        var imageHeaders = corsHeaders
        imageHeaders["Cross-Origin-Resource-Policy"] = "cross-origin"

        let prefix = "/assets/"
        let suffix = "/image"
        let encodedId = String(request.path.dropFirst(prefix.count).dropLast(suffix.count))
        guard let localId = encodedId.removingPercentEncoding, !localId.isEmpty else {
            return HTTPResponseData.error(code: "BAD_REQUEST", message: "Invalid asset id", status: 400, extraHeaders: imageHeaders)
        }
        let sizeStr = request.query["size"] ?? "1024"
        guard let size = BridgeImageSize(rawValue: sizeStr) else {
            return HTTPResponseData.error(code: "BAD_REQUEST", message: "Unsupported size", status: 400, extraHeaders: imageHeaders)
        }
        let allowNetwork = request.query["network"] == "1"
        guard let expStr = request.query["exp"],
              let exp = Int64(expStr),
              let sig = request.query["sig"],
              BridgeAuth.verifyMediaURL(
                localId: localId,
                size: size.rawValue,
                allowNetwork: allowNetwork,
                exp: exp,
                signature: sig,
                secret: bridgeSecret,
                nowSec: clock()
              )
        else {
            return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid or expired media signature", status: 401, extraHeaders: imageHeaders)
        }

        do {
            let media = try await photoLibrary.renderImage(localId: localId, size: size, allowNetwork: allowNetwork)
            let remainingTTL = max(0, exp - clock())
            var h = imageHeaders
            h["Content-Type"] = media.contentType
            h["Cache-Control"] = "private, max-age=\(remainingTTL)"
            return HTTPResponseData(status: 200, headers: h, body: media.data)
        } catch BridgeMediaError.notFound {
            return HTTPResponseData.error(code: "NOT_FOUND", message: "Asset not found", status: 404, extraHeaders: imageHeaders)
        } catch BridgeMediaError.inCloudRequiresNetwork {
            return HTTPResponseData.error(code: "IN_CLOUD", message: "Asset original requires iCloud download", status: 409, extraHeaders: imageHeaders)
        } catch BridgeMediaError.permissionDenied {
            return HTTPResponseData.error(code: "FORBIDDEN", message: "Photos access denied", status: 403, extraHeaders: imageHeaders)
        } catch {
            return HTTPResponseData.error(code: "INTERNAL_ERROR", message: "Failed to render media", status: 500, extraHeaders: imageHeaders)
        }
    }

    private struct DeleteExecutePayload: Decodable {
        let grantVersion: Int?
        let deviceId: String
        let jobId: Int
        let executionToken: String
        let grantExp: Int64
        let grantSig: String
        let localIds: [String]
        let protectedIds: [String]
    }

    private func handleDeleteExecute(_ request: HTTPRequestData, corsHeaders: [String: String]) async -> HTTPResponseData {
        guard let payload = try? JSONDecoder().decode(DeleteExecutePayload.self, from: request.body),
              payload.grantVersion == Self.deleteProtocolVersion,
              payload.jobId > 0,
              !payload.deviceId.isEmpty,
              !payload.executionToken.isEmpty,
              payload.localIds.count <= 500
        else {
            return HTTPResponseData.error(
                code: "BAD_REQUEST",
                message: "Payload must include grantVersion=3, deviceId, jobId, executionToken, signed grant, localIds (<=500), and protectedIds",
                status: 400,
                extraHeaders: corsHeaders
            )
        }

        guard payload.deviceId == self.deviceId else {
            return HTTPResponseData.error(
                code: "DEVICE_MISMATCH",
                message: "Delete execution grant is bound to a different Mac Bridge device",
                status: 403,
                extraHeaders: corsHeaders
            )
        }

        let now = clock()
        if payload.grantExp <= now {
            return HTTPResponseData.error(
                code: "GRANT_EXPIRED",
                message: "Delete execution authorization expired before PhotoKit execution; re-claim to verify protection state",
                status: 409,
                extraHeaders: corsHeaders
            )
        }
        guard BridgeAuth.verifyDeleteGrant(
            deviceId: self.deviceId,
            jobId: payload.jobId,
            executionToken: payload.executionToken,
            localIds: payload.localIds,
            protectedIds: payload.protectedIds,
            exp: payload.grantExp,
            signature: payload.grantSig,
            secret: bridgeSecret,
            nowSec: now
        ) else {
            return HTTPResponseData.error(
                code: "INVALID_GRANT",
                message: "Delete execution grant signature does not match payload",
                status: 403,
                extraHeaders: corsHeaders
            )
        }

        if let existing = deleteLedger.begin(token: payload.executionToken) {
            switch existing {
            case .inProgress:
                return HTTPResponseData.error(
                    code: "EXECUTION_IN_PROGRESS",
                    message: "Delete execution is already in progress on this Mac",
                    status: 409,
                    extraHeaders: corsHeaders
                )
            case .interrupted:
                return HTTPResponseData.error(
                    code: "EXECUTION_INTERRUPTED",
                    message: "Previous execution was interrupted by Bridge restart; run reconcile before retrying",
                    status: 409,
                    extraHeaders: corsHeaders
                )
            case .completed(let jobId, let executionNonce, let executedAtMs, let deletedIds, let skippedIds):
                let proof = BridgeAuth.signCompletionProof(
                    deviceId: self.deviceId,
                    jobId: jobId,
                    executionToken: payload.executionToken,
                    executionNonce: executionNonce,
                    status: "completed",
                    executedAtMs: executedAtMs,
                    deletedIds: deletedIds,
                    skippedIds: skippedIds,
                    secret: bridgeSecret
                )
                return HTTPResponseData.json(
                    [
                        "status": "completed",
                        "deviceId": self.deviceId,
                        "executionNonce": executionNonce,
                        "executedAtMs": executedAtMs,
                        "deletedIds": deletedIds,
                        "skippedIds": skippedIds,
                        "completionProof": proof,
                    ],
                    status: 200,
                    extraHeaders: corsHeaders
                )
            case .failed(let jobId, let executionNonce, let executedAtMs, let message):
                var body: [String: Any] = [
                    "error": ["code": "DELETE_FAILED", "message": message],
                    "deviceId": self.deviceId,
                    "executedAtMs": executedAtMs,
                ]
                if let executionNonce {
                    body["executionNonce"] = executionNonce
                    body["completionProof"] = BridgeAuth.signCompletionProof(
                        deviceId: self.deviceId,
                        jobId: jobId,
                        executionToken: payload.executionToken,
                        executionNonce: executionNonce,
                        status: "failed",
                        executedAtMs: executedAtMs,
                        deletedIds: [],
                        skippedIds: [],
                        secret: bridgeSecret
                    )
                }
                return HTTPResponseData.json(body, status: 500, extraHeaders: corsHeaders)
            }
        }

        guard photoLibrary.authorizationStatus() == .authorized else {
            let msg = "Full Apple Photos authorization is required before executing deletions"
            deleteLedger.finish(token: payload.executionToken, entry: .failed(jobId: payload.jobId, executionNonce: nil, executedAtMs: clockMs(), message: msg))
            return HTTPResponseData.error(
                code: "FULL_PHOTOS_ACCESS_REQUIRED",
                message: msg,
                status: 403,
                extraHeaders: corsHeaders
            )
        }

        guard let libraryId = photoLibrary.libraryIdentifier(), !libraryId.isEmpty else {
            let msg = "Unable to resolve persistent Apple Photos library identity"
            deleteLedger.finish(token: payload.executionToken, entry: .failed(jobId: payload.jobId, executionNonce: nil, executedAtMs: clockMs(), message: msg))
            return HTTPResponseData.error(
                code: "LIBRARY_IDENTITY_UNAVAILABLE",
                message: msg,
                status: 409,
                extraHeaders: corsHeaders
            )
        }

        // P0-1, P0-2, P0-3: Online grant consumption at Worker right before touching PhotoKit.
        guard let verifier = grantVerifier else {
            let msg = "Cloud grant verifier is not configured on this Mac Bridge"
            deleteLedger.finish(token: payload.executionToken, entry: .failed(jobId: payload.jobId, executionNonce: nil, executedAtMs: clockMs(), message: msg))
            return HTTPResponseData.error(
                code: "CLOUD_VERIFIER_UNAVAILABLE",
                message: msg,
                status: 503,
                extraHeaders: corsHeaders
            )
        }

        let consumeOutcome = await verifier.consumeGrant(
            jobId: payload.jobId,
            deviceId: self.deviceId,
            libraryId: libraryId,
            executionToken: payload.executionToken,
            localIds: payload.localIds,
            protectedIds: payload.protectedIds
        )
        let executionNonce: String
        switch consumeOutcome {
        case .approved(let nonce):
            executionNonce = nonce
        case .rejected(let code, let message, let status):
            deleteLedger.finish(token: payload.executionToken, entry: .failed(jobId: payload.jobId, executionNonce: nil, executedAtMs: clockMs(), message: message))
            return HTTPResponseData.error(
                code: code,
                message: message,
                status: status,
                extraHeaders: corsHeaders
            )
        case .unreachable(let message):
            deleteLedger.finish(token: payload.executionToken, entry: .failed(jobId: payload.jobId, executionNonce: nil, executedAtMs: clockMs(), message: message))
            return HTTPResponseData.error(
                code: "CLOUD_CONSUME_UNREACHABLE",
                message: message,
                status: 503,
                extraHeaders: corsHeaders
            )
        }

        if payload.localIds.isEmpty {
            let executedAtMs = clockMs()
            let proof = BridgeAuth.signCompletionProof(
                deviceId: self.deviceId,
                jobId: payload.jobId,
                executionToken: payload.executionToken,
                executionNonce: executionNonce,
                status: "completed",
                executedAtMs: executedAtMs,
                deletedIds: [],
                skippedIds: [],
                secret: bridgeSecret
            )
            deleteLedger.finish(
                token: payload.executionToken,
                entry: .completed(jobId: payload.jobId, executionNonce: executionNonce, executedAtMs: executedAtMs, deletedIds: [], skippedIds: [])
            )
            return HTTPResponseData.json(
                [
                    "status": "completed",
                    "deviceId": self.deviceId,
                    "executionNonce": executionNonce,
                    "executedAtMs": executedAtMs,
                    "deletedIds": [String](),
                    "skippedIds": [String](),
                    "completionProof": proof,
                ],
                status: 200,
                extraHeaders: corsHeaders
            )
        }
        do {
            let result = try await photoLibrary.deleteAssets(
                localIds: payload.localIds,
                protectedIds: Set(payload.protectedIds)
            )
            // P1-1 + P1-2: Record exact post-PhotoKit completion millisecond timestamp (ceiled) and
            // bind it cryptographically into completion-proof-v3 & persisted ledger so same-second
            // pre-delete snapshots can NEVER resurrect freshly deleted photos!
            let executedAtMs = clockMs()
            let proof = BridgeAuth.signCompletionProof(
                deviceId: self.deviceId,
                jobId: payload.jobId,
                executionToken: payload.executionToken,
                executionNonce: executionNonce,
                status: "completed",
                executedAtMs: executedAtMs,
                deletedIds: result.deletedIds,
                skippedIds: result.skippedIds,
                secret: bridgeSecret
            )
            deleteLedger.finish(
                token: payload.executionToken,
                entry: .completed(
                    jobId: payload.jobId,
                    executionNonce: executionNonce,
                    executedAtMs: executedAtMs,
                    deletedIds: result.deletedIds,
                    skippedIds: result.skippedIds
                )
            )
            return HTTPResponseData.json(
                [
                    "status": "completed",
                    "deviceId": self.deviceId,
                    "executionNonce": executionNonce,
                    "executedAtMs": executedAtMs,
                    "deletedIds": result.deletedIds,
                    "skippedIds": result.skippedIds,
                    "completionProof": proof,
                ],
                status: 200,
                extraHeaders: corsHeaders
            )
        } catch {
            let msg = "PhotoKit delete failed or cancelled"
            let executedAtMs = clockMs()
            let proof = BridgeAuth.signCompletionProof(
                deviceId: self.deviceId,
                jobId: payload.jobId,
                executionToken: payload.executionToken,
                executionNonce: executionNonce,
                status: "failed",
                executedAtMs: executedAtMs,
                deletedIds: [],
                skippedIds: [],
                secret: bridgeSecret
            )
            deleteLedger.finish(
                token: payload.executionToken,
                entry: .failed(jobId: payload.jobId, executionNonce: executionNonce, executedAtMs: executedAtMs, message: msg)
            )
            return HTTPResponseData.json(
                [
                    "error": ["code": "DELETE_FAILED", "message": msg],
                    "deviceId": self.deviceId,
                    "executionNonce": executionNonce,
                    "executedAtMs": executedAtMs,
                    "completionProof": proof,
                ],
                status: 500,
                extraHeaders: corsHeaders
            )
        }
    }

    private func handleDeleteStatus(token: String, corsHeaders: [String: String]) -> HTTPResponseData {
        guard !token.isEmpty else {
            return HTTPResponseData.error(code: "BAD_REQUEST", message: "Missing execution token", status: 400, extraHeaders: corsHeaders)
        }
        guard let entry = deleteLedger.get(token: token) else {
            return HTTPResponseData.json(["status": "not_found", "deviceId": self.deviceId], status: 200, extraHeaders: corsHeaders)
        }
        switch entry {
        case .inProgress:
            return HTTPResponseData.json(["status": "in_progress", "deviceId": self.deviceId], status: 200, extraHeaders: corsHeaders)
        case .interrupted:
            return HTTPResponseData.json(["status": "interrupted", "deviceId": self.deviceId], status: 200, extraHeaders: corsHeaders)
        case .completed(let jobId, let executionNonce, let executedAtMs, let deletedIds, let skippedIds):
            let proof = BridgeAuth.signCompletionProof(
                deviceId: self.deviceId,
                jobId: jobId,
                executionToken: token,
                executionNonce: executionNonce,
                status: "completed",
                executedAtMs: executedAtMs,
                deletedIds: deletedIds,
                skippedIds: skippedIds,
                secret: bridgeSecret
            )
            return HTTPResponseData.json(
                [
                    "status": "completed",
                    "deviceId": self.deviceId,
                    "executionNonce": executionNonce,
                    "executedAtMs": executedAtMs,
                    "deletedIds": deletedIds,
                    "skippedIds": skippedIds,
                    "completionProof": proof,
                ],
                status: 200,
                extraHeaders: corsHeaders
            )
        case .failed(let jobId, let executionNonce, let executedAtMs, let message):
            var body: [String: Any] = [
                "status": "failed",
                "deviceId": self.deviceId,
                "executedAtMs": executedAtMs,
                "errorMessage": message,
            ]
            if let executionNonce {
                body["executionNonce"] = executionNonce
                body["completionProof"] = BridgeAuth.signCompletionProof(
                    deviceId: self.deviceId,
                    jobId: jobId,
                    executionToken: token,
                    executionNonce: executionNonce,
                    status: "failed",
                    executedAtMs: executedAtMs,
                    deletedIds: [],
                    skippedIds: [],
                    secret: bridgeSecret
                )
            }
            return HTTPResponseData.json(body, status: 200, extraHeaders: corsHeaders)
        }
    }

    private struct ReconcileProofPayload: Decodable {
        let jobId: Int
        let executionNonce: String
        let reconcileToken: String
        let localIds: [String]
        let sentinelIds: [String]?
    }

    /// P0-1, P1-1, P1-2, P1-3: Produces a short-lived HMAC-signed reconcile-proof-v3 bound to
    /// `deviceId`, `jobId`, `executionNonce`, server-issued single-use `reconcileToken`, persistent
    /// `libraryId`, and millisecond `checkedAtMs` ONLY when:
    /// 1. ZERO delete executions are currently `.inProgress` in this Bridge process.
    /// 2. Apple Photos authorization is full `.authorized` (never `.limited` or `.denied`).
    /// 3. Persistent Apple Photos library identity is available.
    /// 4. If caller supplies library sentinel IDs, at least one sentinel exists in this library.
    private func handleReconcileProof(_ request: HTTPRequestData, corsHeaders: [String: String]) -> HTTPResponseData {
        guard let payload = try? JSONDecoder().decode(ReconcileProofPayload.self, from: request.body),
              payload.jobId > 0,
              !payload.executionNonce.isEmpty,
              !payload.reconcileToken.isEmpty,
              !payload.localIds.isEmpty,
              payload.localIds.count <= 500,
              (payload.sentinelIds?.count ?? 0) <= 10
        else {
            return HTTPResponseData.error(
                code: "BAD_REQUEST",
                message: "Payload must include jobId, executionNonce, reconcileToken, and non-empty localIds (<=500)",
                status: 400,
                extraHeaders: corsHeaders
            )
        }

        if deleteLedger.hasAnyInProgress() {
            return HTTPResponseData.error(
                code: "EXECUTION_IN_PROGRESS",
                message: "A PhotoKit delete confirmation is still active on this Mac; finish or cancel it before reconciling",
                status: 409,
                extraHeaders: corsHeaders
            )
        }

        guard photoLibrary.authorizationStatus() == .authorized else {
            return HTTPResponseData.error(
                code: "FULL_PHOTOS_ACCESS_REQUIRED",
                message: "Full Apple Photos authorization is required to verify asset existence safely",
                status: 403,
                extraHeaders: corsHeaders
            )
        }

        guard let libraryId = photoLibrary.libraryIdentifier(), !libraryId.isEmpty else {
            return HTTPResponseData.error(
                code: "LIBRARY_IDENTITY_UNAVAILABLE",
                message: "Unable to resolve persistent Apple Photos library identity",
                status: 409,
                extraHeaders: corsHeaders
            )
        }

        let uniqueSentinels = Array(Set(payload.sentinelIds ?? [])).sorted {
            $0.utf8.lexicographicallyPrecedes($1.utf8)
        }
        let verifiedSentinelIds: [String]
        if uniqueSentinels.isEmpty {
            verifiedSentinelIds = []
        } else {
            let foundSentinels = Set(photoLibrary.fetchAssets(byLocalIds: uniqueSentinels).map(\.localId))
            verifiedSentinelIds = uniqueSentinels.filter { foundSentinels.contains($0) }
            if verifiedSentinelIds.isEmpty {
                return HTTPResponseData.error(
                    code: "LIBRARY_MISMATCH",
                    message: "Active Apple Photos library on this Mac does not contain expected synced library sentinels",
                    status: 409,
                    extraHeaders: corsHeaders
                )
            }
        }

        let uniqueIds = Array(Set(payload.localIds)).sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }
        let foundSet = Set(photoLibrary.fetchAssets(byLocalIds: uniqueIds).map(\.localId))
        let remainingIds = uniqueIds.filter { foundSet.contains($0) }
        let confirmedDeletedIds = uniqueIds.filter { !foundSet.contains($0) }

        let checkedAtMs = clockMs()
        let exp = (checkedAtMs / 1000) + Self.reconcileProofTTLSec
        let sig = BridgeAuth.signReconcileProof(
            deviceId: deviceId,
            jobId: payload.jobId,
            executionNonce: payload.executionNonce,
            reconcileToken: payload.reconcileToken,
            libraryId: libraryId,
            checkedAtMs: checkedAtMs,
            confirmedDeletedIds: confirmedDeletedIds,
            remainingIds: remainingIds,
            verifiedSentinelIds: verifiedSentinelIds,
            exp: exp,
            secret: bridgeSecret
        )

        return HTTPResponseData.json(
            [
                "deviceId": deviceId,
                "jobId": payload.jobId,
                "executionNonce": payload.executionNonce,
                "reconcileToken": payload.reconcileToken,
                "libraryId": libraryId,
                "checkedAtMs": checkedAtMs,
                "confirmedDeletedIds": confirmedDeletedIds,
                "remainingIds": remainingIds,
                "verifiedSentinelIds": verifiedSentinelIds,
                "exp": exp,
                "sig": sig,
            ],
            status: 200,
            extraHeaders: corsHeaders
        )
    }

    private struct AssetsExistsPayload: Decodable {
        let localIds: [String]
    }

    private func handleAssetsExists(_ request: HTTPRequestData, corsHeaders: [String: String]) -> HTTPResponseData {
        // P1-1: Refuse existence diff unless Apple Photos has full `.authorized` access.
        guard photoLibrary.authorizationStatus() == .authorized else {
            return HTTPResponseData.error(
                code: "FULL_PHOTOS_ACCESS_REQUIRED",
                message: "Full Apple Photos authorization is required before checking asset presence",
                status: 403,
                extraHeaders: corsHeaders
            )
        }
        guard let payload = try? JSONDecoder().decode(AssetsExistsPayload.self, from: request.body),
              payload.localIds.count <= 500
        else {
            return HTTPResponseData.error(
                code: "BAD_REQUEST",
                message: "Payload must include localIds array (<=500)",
                status: 400,
                extraHeaders: corsHeaders
            )
        }
        let uniqueIds = Array(Set(payload.localIds)).sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }
        let foundSet = Set(photoLibrary.fetchAssets(byLocalIds: uniqueIds).map(\.localId))
        let existingIds = uniqueIds.filter { foundSet.contains($0) }
        let missingIds = uniqueIds.filter { !foundSet.contains($0) }
        return HTTPResponseData.json(
            ["existingIds": existingIds, "missingIds": missingIds],
            status: 200,
            extraHeaders: corsHeaders
        )
    }
}
