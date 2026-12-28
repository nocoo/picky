import Darwin
import Foundation
import Security

public struct BridgeState: Codable, Sendable, Equatable {
    public let deviceId: String
    public let bridgeSecret: String
    public let createdAt: Int64

    public init(deviceId: String, bridgeSecret: String, createdAt: Int64) {
        self.deviceId = deviceId
        self.bridgeSecret = bridgeSecret
        self.createdAt = createdAt
    }
}

public enum BridgeStateStore {
    public static func defaultStateURL() -> URL {
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return appSupport
            .appendingPathComponent("PickyBridge", isDirectory: true)
            .appendingPathComponent("state.json", isDirectory: false)
    }

    public static func loadOrCreate(at url: URL) throws -> BridgeState {
        let fm = FileManager.default
        let dir = url.deletingLastPathComponent()
        try fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)

        // Serialize both first-time creation and corrupted-file recovery across threads/processes.
        let lockURL = dir.appendingPathComponent(".\(url.lastPathComponent).lock")
        let lockFD = open(lockURL.path, O_CREAT | O_RDWR, 0o600)
        guard lockFD >= 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        defer {
            _ = flock(lockFD, LOCK_UN)
            _ = close(lockFD)
        }
        guard flock(lockFD, LOCK_EX) == 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }

        if let existing = try loadValidState(at: url, fileManager: fm) {
            return existing
        }

        let secret = try generateHexSecret(byteCount: 32)
        let host = Host.current().localizedName ?? "mac"
        let sanitizedHost = host.lowercased().filter { $0.isLetter || $0.isNumber || $0 == "-" }
        let deviceId = "\(sanitizedHost.isEmpty ? "mac" : sanitizedHost)-\(UUID().uuidString.prefix(8).lowercased())"
        let candidate = BridgeState(
            deviceId: deviceId,
            bridgeSecret: secret,
            createdAt: Int64(Date().timeIntervalSince1970)
        )

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let encoded = try encoder.encode(candidate)

        // Create private 0600 temp file directly with O_CREAT|O_EXCL so the secret never exists at 0644.
        let tmpURL = dir.appendingPathComponent(".state-\(UUID().uuidString).tmp")
        let fd = open(tmpURL.path, O_CREAT | O_EXCL | O_WRONLY, 0o600)
        guard fd >= 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        defer { try? fm.removeItem(at: tmpURL) }

        let writeOK: Bool = encoded.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return false }
            var written = 0
            while written < rawBuf.count {
                let n = write(fd, base.advanced(by: written), rawBuf.count - written)
                if n <= 0 { return false }
                written += n
            }
            return true
        }
        let syncErr = fsync(fd)
        let closeErr = close(fd)
        guard writeOK, syncErr == 0, closeErr == 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }

        guard rename(tmpURL.path, url.path) == 0 else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
        }
        return candidate
    }

    private static func isNoSuchFile(_ err: NSError) -> Bool {
        if err.domain == NSCocoaErrorDomain && err.code == NSFileReadNoSuchFileError {
            return true
        }
        if err.domain == NSPOSIXErrorDomain && err.code == Int(ENOENT) {
            return true
        }
        if let underlying = err.userInfo[NSUnderlyingErrorKey] as? NSError {
            return isNoSuchFile(underlying)
        }
        return false
    }

    private static func loadValidState(at url: URL, fileManager: FileManager) throws -> BridgeState? {
        let data: Data
        do {
            let attrs = try fileManager.attributesOfItem(atPath: url.path)
            let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue ?? 0
            if (perms & 0o077) != 0 {
                try fileManager.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
            }
            data = try Data(contentsOf: url)
        } catch let err as NSError {
            if isNoSuchFile(err) {
                return nil
            }
            throw err
        }
        guard let state = try? JSONDecoder().decode(BridgeState.self, from: data),
              state.bridgeSecret.count >= 32,
              !state.deviceId.isEmpty
        else {
            return nil
        }
        return state
    }

    private static func generateHexSecret(byteCount: Int) throws -> String {
        var bytes = [UInt8](repeating: 0, count: byteCount)
        let status = SecRandomCopyBytes(kSecRandomDefault, byteCount, &bytes)
        guard status == errSecSuccess else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(status))
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }
}
