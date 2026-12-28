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
        return HTTPResponseData(status: status, headers: headers, body: data)
    }

    public static func error(code: String, message: String, status: Int, extraHeaders: [String: String] = [:]) -> HTTPResponseData {
        json(["error": ["code": code, "message": message]], status: status, extraHeaders: extraHeaders)
    }
}

public final class BridgeRouter: Sendable {
    public static let version = "0.1.0"
    public static let mediaUrlTTLSec: Int64 = 300

    private let deviceId: String
    private let bridgeSecret: String
    private let photoLibrary: PhotoLibraryPort
    private let clock: @Sendable () -> Int64

    public init(
        deviceId: String,
        bridgeSecret: String,
        photoLibrary: PhotoLibraryPort,
        clock: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970) }
    ) {
        self.deviceId = deviceId
        self.bridgeSecret = bridgeSecret
        self.photoLibrary = photoLibrary
        self.clock = clock
    }

    public func handle(_ request: HTTPRequestData) async -> HTTPResponseData {
        let origin = request.headers["origin"]
        if let origin, !BridgeAuth.isAllowedOrigin(origin) {
            return HTTPResponseData.error(code: "FORBIDDEN", message: "Disallowed Origin", status: 403)
        }

        let corsHeaders = makeCORSHeaders(origin: origin)

        if request.method == "OPTIONS" {
            guard origin != nil else {
                return HTTPResponseData.error(code: "FORBIDDEN", message: "Missing Origin on preflight", status: 403)
            }
            var preflight = corsHeaders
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
            return HTTPResponseData.json(
                [
                    "online": true,
                    "version": Self.version,
                    "deviceId": deviceId,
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

        if request.path.hasPrefix("/assets/"), request.path.hasSuffix("/image") {
            guard request.method == "GET" else {
                var h = corsHeaders
                h["Allow"] = "GET"
                return HTTPResponseData.error(code: "METHOD_NOT_ALLOWED", message: "Method not allowed", status: 405, extraHeaders: h)
            }
            return await handleImage(request, corsHeaders: corsHeaders)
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

        return HTTPResponseData.error(code: "NOT_FOUND", message: "No route for \(request.path)", status: 404, extraHeaders: corsHeaders)
    }

    private func makeCORSHeaders(origin: String?) -> [String: String] {
        guard let origin, BridgeAuth.isAllowedOrigin(origin) else {
            return ["Vary": "Origin"]
        }
        return [
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Private-Network": "true",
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
            let sig = BridgeAuth.signMediaURL(
                localId: item.localId,
                size: size.rawValue,
                allowNetwork: allowNet,
                exp: exp,
                secret: bridgeSecret
            )
            let encodedId = item.localId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed)?
                .replacingOccurrences(of: "/", with: "%2F") ?? item.localId
            let relativeUrl = "/assets/\(encodedId)/image?size=\(size.rawValue)&network=\(allowNet ? 1 : 0)&exp=\(exp)&sig=\(sig)"
            signedItems.append([
                "localId": item.localId,
                "size": size.rawValue,
                "allowNetwork": allowNet,
                "exp": exp,
                "sig": sig,
                "path": relativeUrl,
            ])
        }

        return HTTPResponseData.json(
            ["exp": exp, "items": signedItems],
            status: 200,
            extraHeaders: corsHeaders
        )
    }

    private func handleImage(_ request: HTTPRequestData, corsHeaders: [String: String]) async -> HTTPResponseData {
        let prefix = "/assets/"
        let suffix = "/image"
        let encodedId = String(request.path.dropFirst(prefix.count).dropLast(suffix.count))
        guard let localId = encodedId.removingPercentEncoding, !localId.isEmpty else {
            return HTTPResponseData.error(code: "BAD_REQUEST", message: "Invalid asset id", status: 400, extraHeaders: corsHeaders)
        }
        let sizeStr = request.query["size"] ?? "1024"
        guard let size = BridgeImageSize(rawValue: sizeStr) else {
            return HTTPResponseData.error(code: "BAD_REQUEST", message: "Unsupported size", status: 400, extraHeaders: corsHeaders)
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
            return HTTPResponseData.error(code: "UNAUTHORIZED", message: "Invalid or expired media signature", status: 401, extraHeaders: corsHeaders)
        }

        do {
            let media = try await photoLibrary.renderImage(localId: localId, size: size, allowNetwork: allowNetwork)
            let remainingTTL = max(0, exp - clock())
            var h = corsHeaders
            h["Content-Type"] = media.contentType
            h["Cache-Control"] = "private, max-age=\(remainingTTL)"
            return HTTPResponseData(status: 200, headers: h, body: media.data)
        } catch BridgeMediaError.notFound {
            return HTTPResponseData.error(code: "NOT_FOUND", message: "Asset not found", status: 404, extraHeaders: corsHeaders)
        } catch BridgeMediaError.inCloudRequiresNetwork {
            return HTTPResponseData.error(code: "IN_CLOUD", message: "Asset original requires iCloud download", status: 409, extraHeaders: corsHeaders)
        } catch BridgeMediaError.permissionDenied {
            return HTTPResponseData.error(code: "FORBIDDEN", message: "Photos access denied", status: 403, extraHeaders: corsHeaders)
        } catch {
            return HTTPResponseData.error(code: "INTERNAL_ERROR", message: "Failed to render media", status: 500, extraHeaders: corsHeaders)
        }
    }

    private struct DeleteExecutePayload: Decodable {
        let localIds: [String]
        let protectedIds: [String]
    }

    private func handleDeleteExecute(_ request: HTTPRequestData, corsHeaders: [String: String]) async -> HTTPResponseData {
        guard let payload = try? JSONDecoder().decode(DeleteExecutePayload.self, from: request.body) else {
            return HTTPResponseData.error(
                code: "BAD_REQUEST",
                message: "Payload must include localIds and explicit protectedIds array",
                status: 400,
                extraHeaders: corsHeaders
            )
        }
        if payload.localIds.isEmpty {
            return HTTPResponseData.json(
                ["deletedIds": [String](), "skippedIds": [String]()],
                status: 200,
                extraHeaders: corsHeaders
            )
        }
        do {
            let result = try await photoLibrary.deleteAssets(
                localIds: payload.localIds,
                protectedIds: Set(payload.protectedIds)
            )
            return HTTPResponseData.json(
                ["deletedIds": result.deletedIds, "skippedIds": result.skippedIds],
                status: 200,
                extraHeaders: corsHeaders
            )
        } catch {
            return HTTPResponseData.error(code: "DELETE_FAILED", message: "PhotoKit delete failed or cancelled", status: 500, extraHeaders: corsHeaders)
        }
    }
}
