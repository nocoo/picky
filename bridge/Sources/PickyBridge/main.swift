import BridgeCore
import Foundation

private final class TestIsolatedPhotoLibrary: PhotoLibraryPort, @unchecked Sendable {
    func authorizationStatus() -> PhotoAuthStatus { .authorized }
    func totalAssetCount() -> Int { 0 }
    func fetchAssets(byLocalIds ids: [String]) -> [PhotoAssetRecord] { [] }
    func fetchRecentAssets(days: Int) -> [PhotoAssetRecord] { [] }
    func renderImage(localId: String, size: BridgeImageSize, allowNetwork: Bool) async throws -> RenderedMedia {
        throw BridgeMediaError.notFound
    }
    func deleteAssets(localIds: [String], protectedIds: Set<String>) async throws -> DeleteExecutionResult {
        DeleteExecutionResult(deletedIds: [], skippedIds: localIds)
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

            let port = UInt16(env["PICKY_BRIDGE_PORT"] ?? "7073") ?? 7073
            let router = BridgeRouter(
                deviceId: state.deviceId,
                bridgeSecret: state.bridgeSecret,
                photoLibrary: adapter
            )
            let server = LoopbackHTTPServer(port: port, router: router)
            let boundPort = try await server.start()
            defer { server.stop() }
            print("[PickyBridge] listening on http://127.0.0.1:\(boundPort) (device=\(state.deviceId), auth=\(auth.rawValue), testMode=\(isTestMode))")
            fflush(stdout)

            if !isTestMode,
               let cloudUrl = env["PICKY_CLOUD_URL"],
               let bridgeKey = env["PICKY_BRIDGE_KEY"],
               !cloudUrl.isEmpty,
               !bridgeKey.isEmpty
            {
                let regConfig = CloudRegistrationConfig(
                    cloudBaseUrl: cloudUrl,
                    bridgeKey: bridgeKey,
                    bridgeUrl: env["PICKY_BRIDGE_PUBLIC_URL"] ?? "https://picky-bridge.dev.hexly.ai",
                    deviceId: state.deviceId,
                    bridgeSecret: state.bridgeSecret,
                    cfAccessClientId: env["CF_ACCESS_CLIENT_ID"],
                    cfAccessClientSecret: env["CF_ACCESS_CLIENT_SECRET"]
                )
                try await registerWithCloud(config: regConfig)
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
