import CryptoKit
import Foundation

public struct BridgeSessionClaims: Codable, Sendable, Equatable {
    public let sub: String
    public let deviceId: String
    public let exp: Int64

    public init(sub: String, deviceId: String, exp: Int64) {
        self.sub = sub
        self.deviceId = deviceId
        self.exp = exp
    }
}

public enum BridgeAuth {
    public static let allowedOrigins: Set<String> = [
        "https://picky.hexly.ai",
        "https://picky.dev.hexly.ai",
    ]

    public static func isAllowedOrigin(_ origin: String) -> Bool {
        allowedOrigins.contains(origin)
    }

    public static func base64UrlEncode(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    public static func base64UrlDecode(_ string: String) -> Data? {
        var base64 = string
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        let remainder = base64.count % 4
        if remainder != 0 {
            base64.append(String(repeating: "=", count: 4 - remainder))
        }
        return Data(base64Encoded: base64)
    }

    public static func constantTimeEqual(_ a: String, _ b: String) -> Bool {
        let digestA = Array(SHA256.hash(data: Data(a.utf8)))
        let digestB = Array(SHA256.hash(data: Data(b.utf8)))
        var diff: UInt8 = 0
        for i in 0..<digestA.count {
            diff |= digestA[i] ^ digestB[i]
        }
        return diff == 0
    }

    public static func hmacSha256Base64Url(message: String, secret: String) -> String {
        let key = SymmetricKey(data: Data(secret.utf8))
        let mac = HMAC<SHA256>.authenticationCode(for: Data(message.utf8), using: key)
        return base64UrlEncode(Data(mac))
    }

    public static func mintSessionToken(claims: BridgeSessionClaims, secret: String) throws -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let payload = base64UrlEncode(try encoder.encode(claims))
        let sig = hmacSha256Base64Url(message: payload, secret: secret)
        return "\(payload).\(sig)"
    }

    public static func verifySessionToken(
        _ token: String,
        secret: String,
        nowSec: Int64 = Int64(Date().timeIntervalSince1970)
    ) -> BridgeSessionClaims? {
        let parts = token.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        let payload = String(parts[0])
        let sig = String(parts[1])
        guard !payload.isEmpty, !sig.isEmpty else { return nil }

        let expected = hmacSha256Base64Url(message: payload, secret: secret)
        guard constantTimeEqual(sig, expected) else { return nil }
        guard let decoded = base64UrlDecode(payload),
              let claims = try? JSONDecoder().decode(BridgeSessionClaims.self, from: decoded)
        else {
            return nil
        }
        guard !claims.sub.isEmpty, !claims.deviceId.isEmpty, claims.exp > nowSec else {
            return nil
        }
        return claims
    }

    public static func signMediaURL(
        localId: String,
        size: String,
        allowNetwork: Bool,
        exp: Int64,
        secret: String
    ) -> String {
        let canonical = "\(localId)|\(size)|\(allowNetwork ? 1 : 0)|\(exp)"
        return hmacSha256Base64Url(message: canonical, secret: secret)
    }

    public static func verifyMediaURL(
        localId: String,
        size: String,
        allowNetwork: Bool,
        exp: Int64,
        signature: String,
        secret: String,
        nowSec: Int64 = Int64(Date().timeIntervalSince1970)
    ) -> Bool {
        guard exp > nowSec, !signature.isEmpty else { return false }
        let expected = signMediaURL(
            localId: localId,
            size: size,
            allowNetwork: allowNetwork,
            exp: exp,
            secret: secret
        )
        return constantTimeEqual(signature, expected)
    }

    public static func sha256Base64Url(_ text: String) -> String {
        base64UrlEncode(Data(SHA256.hash(data: Data(text.utf8))))
    }

    public static func signDeleteGrant(
        deviceId: String,
        jobId: Int,
        executionToken: String,
        localIds: [String],
        protectedIds: [String],
        exp: Int64,
        secret: String
    ) -> String {
        let localHash = sha256Base64Url(
            localIds.sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }.joined(separator: "\n")
        )
        let protectedHash = sha256Base64Url(
            protectedIds.sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }.joined(separator: "\n")
        )
        let canonical = "delete-grant-v3|\(deviceId)|\(jobId)|\(executionToken)|\(localHash)|\(protectedHash)|\(exp)"
        return hmacSha256Base64Url(message: canonical, secret: secret)
    }

    public static func verifyDeleteGrant(
        deviceId: String,
        jobId: Int,
        executionToken: String,
        localIds: [String],
        protectedIds: [String],
        exp: Int64,
        signature: String,
        secret: String,
        nowSec: Int64 = Int64(Date().timeIntervalSince1970)
    ) -> Bool {
        guard !deviceId.isEmpty, jobId > 0, !executionToken.isEmpty, !signature.isEmpty, exp > nowSec else {
            return false
        }
        let expected = signDeleteGrant(
            deviceId: deviceId,
            jobId: jobId,
            executionToken: executionToken,
            localIds: localIds,
            protectedIds: protectedIds,
            exp: exp,
            secret: secret
        )
        return constantTimeEqual(signature, expected)
    }

    public static func signCompletionProof(
        deviceId: String,
        jobId: Int,
        executionToken: String,
        executionNonce: String,
        status: String,
        executedAtMs: Int64,
        deletedIds: [String],
        skippedIds: [String],
        secret: String
    ) -> String {
        let deletedHash = sha256Base64Url(
            deletedIds.sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }.joined(separator: "\n")
        )
        let skippedHash = sha256Base64Url(
            skippedIds.sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }.joined(separator: "\n")
        )
        let canonical = "completion-proof-v3|\(deviceId)|\(jobId)|\(executionToken)|\(executionNonce)|\(status)|\(executedAtMs)|\(deletedHash)|\(skippedHash)"
        return hmacSha256Base64Url(message: canonical, secret: secret)
    }

    public static func signReconcileProof(
        deviceId: String,
        jobId: Int,
        executionNonce: String,
        reconcileToken: String,
        libraryId: String,
        checkedAtMs: Int64,
        confirmedDeletedIds: [String],
        remainingIds: [String],
        verifiedSentinelIds: [String] = [],
        exp: Int64,
        secret: String
    ) -> String {
        let deletedHash = sha256Base64Url(
            confirmedDeletedIds.sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }.joined(separator: "\n")
        )
        let remainingHash = sha256Base64Url(
            remainingIds.sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }.joined(separator: "\n")
        )
        let sentinelHash = sha256Base64Url(
            verifiedSentinelIds.sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }.joined(separator: "\n")
        )
        let canonical = "reconcile-proof-v3|\(deviceId)|\(jobId)|\(executionNonce)|\(reconcileToken)|\(libraryId)|\(checkedAtMs)|\(exp)|\(deletedHash)|\(remainingHash)|\(sentinelHash)"
        return hmacSha256Base64Url(message: canonical, secret: secret)
    }

    public static func verifyReconcileProof(
        deviceId: String,
        jobId: Int,
        executionNonce: String,
        reconcileToken: String,
        libraryId: String,
        checkedAtMs: Int64,
        confirmedDeletedIds: [String],
        remainingIds: [String],
        verifiedSentinelIds: [String] = [],
        exp: Int64,
        signature: String,
        secret: String,
        nowSec: Int64 = Int64(Date().timeIntervalSince1970)
    ) -> Bool {
        guard !deviceId.isEmpty,
              jobId > 0,
              !executionNonce.isEmpty,
              !reconcileToken.isEmpty,
              !libraryId.isEmpty,
              checkedAtMs > 0,
              !signature.isEmpty,
              exp > nowSec
        else {
            return false
        }
        let expected = signReconcileProof(
            deviceId: deviceId,
            jobId: jobId,
            executionNonce: executionNonce,
            reconcileToken: reconcileToken,
            libraryId: libraryId,
            checkedAtMs: checkedAtMs,
            confirmedDeletedIds: confirmedDeletedIds,
            remainingIds: remainingIds,
            verifiedSentinelIds: verifiedSentinelIds,
            exp: exp,
            secret: secret
        )
        return constantTimeEqual(signature, expected)
    }

    public struct OrganizePrepareStagedClaim: Sendable, Equatable {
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

    public struct OrganizePrepareSeedPhotoClaim: Sendable, Equatable {
        public let localId: String
        public let assetHash: String
        public let dayKey: String
        public let isFavorite: Int
        public let adjustmentsState: Int
        public let canDelete: Int
        public let syncedAt: Int64

        public init(
            localId: String,
            assetHash: String,
            dayKey: String,
            isFavorite: Int,
            adjustmentsState: Int,
            canDelete: Int,
            syncedAt: Int64
        ) {
            self.localId = localId
            self.assetHash = assetHash
            self.dayKey = dayKey
            self.isFavorite = isFavorite
            self.adjustmentsState = adjustmentsState
            self.canDelete = canDelete
            self.syncedAt = syncedAt
        }
    }

    public static func signOrganizePrepareProof(
        prepareId: String,
        deviceId: String,
        libraryId: String,
        dayKey: String,
        exp: Int64,
        stagedMedia: [OrganizePrepareStagedClaim],
        seedPhotos: [OrganizePrepareSeedPhotoClaim],
        secret: String
    ) -> String {
        let sortedStaged = stagedMedia
            .map { "\($0.photoId)|\($0.thumbKey ?? "")|\($0.previewKey ?? "")|\($0.preserveThumb ? 1 : 0)|\($0.preservePreview ? 1 : 0)" }
            .sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }
            .joined(separator: "\n")
        let sortedSeed = seedPhotos
            .map { "\($0.localId)|\($0.assetHash)|\($0.dayKey)|\($0.isFavorite)|\($0.adjustmentsState)|\($0.canDelete)|\($0.syncedAt)" }
            .sorted { $0.utf8.lexicographicallyPrecedes($1.utf8) }
            .joined(separator: "\n")
        let stagedHash = sha256Base64Url(sortedStaged)
        let seedHash = sha256Base64Url(sortedSeed)
        let canonical = "organize-prepare-v1|\(prepareId)|\(deviceId)|\(libraryId)|\(dayKey)|\(exp)|\(stagedHash)|\(seedHash)"
        return hmacSha256Base64Url(message: canonical, secret: secret)
    }

    public static func verifyOrganizePrepareProof(
        prepareId: String,
        deviceId: String,
        libraryId: String,
        dayKey: String,
        exp: Int64,
        stagedMedia: [OrganizePrepareStagedClaim],
        seedPhotos: [OrganizePrepareSeedPhotoClaim],
        signature: String,
        secret: String,
        nowSec: Int64 = Int64(Date().timeIntervalSince1970)
    ) -> Bool {
        guard !prepareId.isEmpty,
              !deviceId.isEmpty,
              !libraryId.isEmpty,
              !dayKey.isEmpty,
              !signature.isEmpty,
              exp > nowSec
        else {
            return false
        }
        let expected = signOrganizePrepareProof(
            prepareId: prepareId,
            deviceId: deviceId,
            libraryId: libraryId,
            dayKey: dayKey,
            exp: exp,
            stagedMedia: stagedMedia,
            seedPhotos: seedPhotos,
            secret: secret
        )
        return constantTimeEqual(signature, expected)
    }
}

public struct CloudRegistrationConfig: Sendable, Equatable {
    public let cloudBaseUrl: String
    public let bridgeKey: String
    public let bridgeUrl: String
    public let deviceId: String
    public let bridgeSecret: String
    public let libraryId: String?
    public let cfAccessClientId: String?
    public let cfAccessClientSecret: String?

    public init(
        cloudBaseUrl: String,
        bridgeKey: String,
        bridgeUrl: String,
        deviceId: String,
        bridgeSecret: String,
        libraryId: String? = nil,
        cfAccessClientId: String? = nil,
        cfAccessClientSecret: String? = nil
    ) {
        self.cloudBaseUrl = cloudBaseUrl
        self.bridgeKey = bridgeKey
        self.bridgeUrl = bridgeUrl
        self.deviceId = deviceId
        self.bridgeSecret = bridgeSecret
        self.libraryId = libraryId
        self.cfAccessClientId = cfAccessClientId
        self.cfAccessClientSecret = cfAccessClientSecret
    }
}

public enum CloudRegistrationError: Error, Sendable, Equatable {
    case invalidCloudUrl
    case incompleteServiceToken
    case missingProductionServiceToken
    case nonSuccessStatus(status: Int, body: String)
}

public enum CloudRegistrar {
    public static func buildRequest(config: CloudRegistrationConfig) throws -> URLRequest {
        let trimmedBase = config.cloudBaseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let base = URL(string: trimmedBase),
              let scheme = base.scheme?.lowercased(),
              scheme == "https",
              let host = base.host?.lowercased(),
              let endpoint = URL(string: "\(trimmedBase)/api/bridge/register")
        else {
            throw CloudRegistrationError.invalidCloudUrl
        }

        let cid = config.cfAccessClientId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let csec = config.cfAccessClientSecret?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if cid.isEmpty != csec.isEmpty {
            throw CloudRegistrationError.incompleteServiceToken
        }

        let isLocalDevCloud = host.hasSuffix(".dev.hexly.ai")
        if !isLocalDevCloud && cid.isEmpty {
            throw CloudRegistrationError.missingProductionServiceToken
        }

        var req = URLRequest(url: endpoint)
        req.httpMethod = "PUT"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(config.bridgeKey, forHTTPHeaderField: "X-Picky-Bridge-Key")
        if !cid.isEmpty {
            req.setValue(cid, forHTTPHeaderField: "CF-Access-Client-Id")
            req.setValue(csec, forHTTPHeaderField: "CF-Access-Client-Secret")
        }
        var payload: [String: String] = [
            "device_id": config.deviceId,
            "bridge_url": config.bridgeUrl,
            "bridge_secret": config.bridgeSecret,
        ]
        if let libraryId = config.libraryId, !libraryId.isEmpty {
            payload["library_id"] = libraryId
        }
        req.httpBody = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
        return req
    }

    public static func validateResponse(status: Int, body: Data) throws {
        guard (200..<300).contains(status) else {
            let text = String(decoding: body.prefix(512), as: UTF8.self)
            throw CloudRegistrationError.nonSuccessStatus(status: status, body: text)
        }
    }
}
