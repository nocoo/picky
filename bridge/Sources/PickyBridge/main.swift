import BridgeCore
import Foundation

private final class TestIsolatedPhotoLibrary: PhotoLibraryPort, @unchecked Sendable {
    func authorizationStatus() -> PhotoAuthStatus { .authorized }
    func libraryIdentifier() -> String? { "TEST-ISOLATED-LIB/L0/040" }
    func totalAssetCount() -> Int { 0 }
    func fetchAssets(byLocalIds ids: [String]) -> [PhotoAssetRecord] { [] }
    func fetchRecentAssets(days: Int) -> [PhotoAssetRecord] { [] }
    func fetchAssetFeed(offset: Int, limit: Int, snapshotId: String?, untilDay: String? = nil) throws -> AssetFeedPage {
        AssetFeedPage(totalCount: 0, snapshotId: "", items: [])
    }
    func fetchAssets(forDay dayKey: String) -> [PhotoAssetRecord] { [] }
    func fetchDayCalendar(offset: Int, limit: Int, around: String? = nil, year: Int? = nil, month: String? = nil) -> DayCalendarPage {
        DayCalendarPage(totalDays: 0, items: [])
    }
    func renderImage(localId: String, size: BridgeImageSize, allowNetwork: Bool) async throws -> RenderedMedia {
        throw BridgeMediaError.notFound
    }
    func deleteAssets(localIds: [String], protectedIds: Set<String>) async throws -> DeleteExecutionResult {
        DeleteExecutionResult(deletedIds: [], skippedIds: localIds)
    }
}

private final class NoRedirectSessionDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        // P0-3: Strictly refuse 3xx redirects (e.g. Cloudflare Access login redirects) so a redirect
        // to a 200 HTML login page can NEVER be misclassified as a consume-grant approval.
        completionHandler(nil)
    }
}

private final class CloudDeleteGrantVerifier: DeleteGrantVerifier, @unchecked Sendable {
    private let config: CloudRegistrationConfig
    private let delegate = NoRedirectSessionDelegate()
    private let session: URLSession

    init(config: CloudRegistrationConfig) {
        self.config = config
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 10
        cfg.timeoutIntervalForResource = 12
        self.session = URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
    }

    func consumeGrant(
        jobId: Int,
        deviceId: String,
        libraryId: String,
        executionToken: String,
        localIds: [String],
        protectedIds: [String]
    ) async -> GrantConsumeResult {
        let base = config.cloudBaseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let url = URL(string: "\(base)/api/bridge/delete-jobs/\(jobId)/consume-grant") else {
            return .unreachable(message: "Invalid cloud base URL")
        }

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 10
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(config.bridgeKey, forHTTPHeaderField: "X-Picky-Bridge-Key")
        if let cid = config.cfAccessClientId, !cid.isEmpty,
           let csec = config.cfAccessClientSecret, !csec.isEmpty
        {
            req.setValue(cid, forHTTPHeaderField: "CF-Access-Client-Id")
            req.setValue(csec, forHTTPHeaderField: "CF-Access-Client-Secret")
        }

        let bodyObj: [String: Any] = [
            "protocol_version": BridgeRouter.deleteProtocolVersion,
            "execution_token": executionToken,
            "device_id": deviceId,
            "library_id": libraryId,
            "local_ids": localIds,
            "protected_ids": protectedIds,
        ]
        guard let bodyData = try? JSONSerialization.data(withJSONObject: bodyObj, options: [.sortedKeys]) else {
            return .unreachable(message: "Failed to encode consume-grant payload")
        }
        req.httpBody = bodyData

        let protectedSet = Set(protectedIds)
        let expectedApprovedCount = Set(localIds).filter { !protectedSet.contains($0) }.count

        do {
            let (data, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse else {
                return .unreachable(message: "Non-HTTP response from cloud consume-grant")
            }
            return CloudConsumeResponseValidator.validate(
                statusCode: http.statusCode,
                contentType: http.value(forHTTPHeaderField: "Content-Type"),
                body: data,
                expectedJobId: jobId,
                expectedDeviceId: deviceId,
                expectedExecutionToken: executionToken,
                expectedApprovedCount: expectedApprovedCount
            )
        } catch {
            return .unreachable(message: "Failed to reach cloud consume-grant: \(error.localizedDescription)")
        }
    }
}

@main
enum PickyBridgeMain {
    static func main() async {
        let args = CommandLine.arguments
        if args.contains("--version") {
            print("PickyBridge \(BridgeRouter.version)")
            return
        }

        let env = ProcessInfo.processInfo.environment
        let isTestMode = env["PICKY_TEST_MODE"] == "1"

        do {
            let stateURL: URL
            let adapter: PhotoLibraryPort
            let auth: PhotoAuthStatus

            if isTestMode {
                let tmpDir = FileManager.default.temporaryDirectory
                    .appendingPathComponent("picky-bridge-test-runtime-\(ProcessInfo.processInfo.processIdentifier)", isDirectory: true)
                stateURL = tmpDir.appendingPathComponent("state.json")
                adapter = TestIsolatedPhotoLibrary()
                auth = .authorized
            } else {
                stateURL = BridgeStateStore.defaultStateURL()
                let liveAdapter = LivePhotoKitAdapter()
                auth = await liveAdapter.requestAccessIfNeeded()
                if auth != .authorized && auth != .limited {
                    fputs("[PickyBridge] Warning: Apple Photos authorization is \(auth.rawValue)\n", stderr)
                }
                adapter = liveAdapter
            }

            let state = try BridgeStateStore.loadOrCreate(at: stateURL)

            if let idx = args.firstIndex(of: "--probe-recent"), idx + 1 < args.count {
                let days = Int(args[idx + 1]) ?? 30
                let assets = adapter.fetchRecentAssets(days: days)
                print("PickyBridge probe: auth=\(auth.rawValue) total=\(adapter.totalAssetCount()) recent(\(days)d)=\(assets.count)")
                return
            }

            var regConfig: CloudRegistrationConfig? = nil
            if !isTestMode,
               let cloudUrl = env["PICKY_CLOUD_URL"],
               let bridgeKey = env["PICKY_BRIDGE_KEY"],
               !cloudUrl.isEmpty,
               !bridgeKey.isEmpty
            {
                regConfig = CloudRegistrationConfig(
                    cloudBaseUrl: cloudUrl,
                    bridgeKey: bridgeKey,
                    bridgeUrl: env["PICKY_BRIDGE_PUBLIC_URL"] ?? "https://picky-bridge.dev.hexly.ai",
                    deviceId: state.deviceId,
                    bridgeSecret: state.bridgeSecret,
                    libraryId: adapter.libraryIdentifier(),
                    cfAccessClientId: env["CF_ACCESS_CLIENT_ID"],
                    cfAccessClientSecret: env["CF_ACCESS_CLIENT_SECRET"]
                )
            }

            let ledgerURL = stateURL.deletingLastPathComponent().appendingPathComponent("delete-ledger.json")
            let prepareLedgerURL = stateURL.deletingLastPathComponent().appendingPathComponent("staged-prepare-ledger.json")
            let contextCacheURL = stateURL.deletingLastPathComponent().appendingPathComponent("context-cache.sqlite")
            let port = UInt16(env["PICKY_BRIDGE_PORT"] ?? "7073") ?? 7073
            let magpieBase = env["PICKY_MAGPIE_URL"] ?? "http://127.0.0.1:3425/v1"
            let prepareLedger: StagedPrepareLedger? = isTestMode
                ? nil
                : try StagedPrepareLedger(fileURL: prepareLedgerURL)
            let contextSQLiteCache: ContextSQLiteCache? = isTestMode
                ? nil
                : ContextSQLiteCache(fileURL: contextCacheURL, deferOpen: true)
            let dayContextEnricher = isTestMode
                ? DayContextEnricher(geocoder: NoopReverseGeocoder(), weatherProvider: NoopWeatherProvider())
                : DayContextEnricher(
                    geocoder: LiveReverseGeocoder(persistentCache: contextSQLiteCache),
                    weatherProvider: LiveOpenMeteoWeatherProvider(persistentCache: contextSQLiteCache)
                )
            let liveOrganizer: LiveDayOrganizer? = isTestMode
                ? nil
                : LiveDayOrganizer(
                    decision2: LiveDecision2Transport(),
                    magpie: LiveMagpieChatTransport(baseUrl: magpieBase),
                    cloudSync: regConfig.map { LiveCloudIngestTransport(config: $0) },
                    contextEnricher: dayContextEnricher,
                    prepareLedger: prepareLedger
                )
            let dayOrganizer: DayOrganizerService? = liveOrganizer
            let router = BridgeRouter(
                deviceId: state.deviceId,
                bridgeSecret: state.bridgeSecret,
                photoLibrary: adapter,
                grantVerifier: regConfig.map { CloudDeleteGrantVerifier(config: $0) },
                dayOrganizer: dayOrganizer,
                dayContextEnricher: dayContextEnricher,
                ledgerURL: ledgerURL
            )
            guard router.hasExclusiveLedgerLock else {
                fputs("[PickyBridge] Fatal: Another live PickyBridge instance already holds the execution ledger lock for \(stateURL.deletingLastPathComponent().path)\n", stderr)
                exit(2)
            }
            // P1-1: Open SQLite context cache ONLY after acquiring exclusive process lock!
            if let contextSQLiteCache {
                await contextSQLiteCache.openIfNeeded()
            }
            let server = LoopbackHTTPServer(port: port, router: router)
            let boundPort = try await server.start()
            defer { server.stop() }
            print("[PickyBridge] listening on http://127.0.0.1:\(boundPort) (device=\(state.deviceId), auth=\(auth.rawValue), testMode=\(isTestMode))")
            fflush(stdout)

            if let regConfig {
                try await registerWithCloud(config: regConfig)
            }
            if let liveOrganizer {
                Task.detached(priority: .utility) {
                    await liveOrganizer.sweepExpiredPreparedMedia(includeCrashedUploads: true)
                }
            }

            try await server.waitUntilStopped()
        } catch {
            fputs("[PickyBridge] Fatal: \(error)\n", stderr)
            exit(1)
        }
    }

    private static func registerWithCloud(config: CloudRegistrationConfig) async throws {
        let req = try CloudRegistrar.buildRequest(config: config)
        let (data, resp) = try await URLSession.shared.data(for: req)
        guard let http = resp as? HTTPURLResponse else {
            throw CloudRegistrationError.nonSuccessStatus(status: 0, body: "Non-HTTP response")
        }
        try CloudRegistrar.validateResponse(status: http.statusCode, body: data)
        print("[PickyBridge] cloud register ok (status=\(http.statusCode))")
        fflush(stdout)
    }
}
