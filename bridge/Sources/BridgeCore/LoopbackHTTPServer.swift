import Foundation
import Network

public enum HTTPParseResult: Sendable {
    case incomplete
    case parsed(HTTPRequestData)
    case invalid(status: Int, message: String)
}

public final class LoopbackHTTPServer: @unchecked Sendable {
    public static let maxRequestBytes = 4 * 1024 * 1024
    public static let maxHeaderBytes = 32 * 1024
    public static let readTimeoutSec: TimeInterval = 5.0

    private let port: UInt16
    private let router: BridgeRouter
    private let queue = DispatchQueue(label: "ai.hexly.picky.bridge.http", qos: .userInitiated)
    private let lifecycleLock = NSLock()
    private var listener: NWListener?
    private var stopResult: Result<Void, Error>?
    private var stopWaiters: [CheckedContinuation<Void, Error>] = []

    public init(port: UInt16 = 7073, router: BridgeRouter) {
        self.port = port
        self.router = router
    }

    public enum StartError: Error, Sendable {
        case invalidPort
        case listenerFailed(String)
        case listenerCancelled
    }

    public func start() async throws -> UInt16 {
        let params = NWParameters.tcp
        if port > 0 {
            guard let nwPort = NWEndpoint.Port(rawValue: port) else {
                throw StartError.invalidPort
            }
            params.requiredLocalEndpoint = NWEndpoint.hostPort(
                host: .ipv4(.loopback),
                port: nwPort
            )
        } else {
            params.requiredLocalEndpoint = NWEndpoint.hostPort(
                host: .ipv4(.loopback),
                port: .any
            )
        }
        let listener = try NWListener(using: params)
        listener.newConnectionHandler = { [weak self] conn in
            self?.handleConnection(conn)
        }
        lifecycleLock.withLock {
            self.listener = listener
            self.stopResult = nil
        }

        return try await withCheckedThrowingContinuation { cont in
            final class OnceGate: @unchecked Sendable {
                private let lock = NSLock()
                private var settled = false
                func claim() -> Bool {
                    lock.withLock {
                        if settled { return false }
                        settled = true
                        return true
                    }
                }
            }
            let gate = OnceGate()
            listener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    if gate.claim() {
                        let bound = listener.port?.rawValue ?? self?.port ?? 0
                        cont.resume(returning: bound)
                    }
                case .failed(let err):
                    let failure = StartError.listenerFailed(err.localizedDescription)
                    if gate.claim() {
                        listener.cancel()
                        cont.resume(throwing: failure)
                    } else {
                        listener.cancel()
                        self?.signalStopped(.failure(failure))
                    }
                case .cancelled:
                    if gate.claim() {
                        cont.resume(throwing: StartError.listenerCancelled)
                    } else {
                        self?.signalStopped(.success(()))
                    }
                default:
                    break
                }
            }
            listener.start(queue: queue)
        }
    }

    public func waitUntilStopped() async throws {
        try await withCheckedThrowingContinuation { cont in
            let immediate: Result<Void, Error>? = lifecycleLock.withLock {
                if let result = stopResult {
                    return result
                }
                stopWaiters.append(cont)
                return nil
            }
            if let immediate {
                cont.resume(with: immediate)
            }
        }
    }

    public func stop() {
        let activeListener = lifecycleLock.withLock { () -> NWListener? in
            let active = listener
            listener = nil
            return active
        }
        activeListener?.cancel()
        signalStopped(.success(()))
    }

    private func signalStopped(_ result: Result<Void, Error>) {
        let waiters = lifecycleLock.withLock { () -> [CheckedContinuation<Void, Error>] in
            if stopResult != nil {
                return []
            }
            stopResult = result
            let copy = stopWaiters
            stopWaiters.removeAll()
            return copy
        }
        for waiter in waiters {
            waiter.resume(with: result)
        }
    }

    private func handleConnection(_ connection: NWConnection) {
        connection.start(queue: queue)
        let timeoutTask = Task { [weak connection] in
            try? await Task.sleep(for: .seconds(Self.readTimeoutSec))
            guard !Task.isCancelled else { return }
            connection?.cancel()
        }
        receiveHTTPRequest(connection: connection, buffer: Data(), timeoutTask: timeoutTask)
    }

    private func receiveHTTPRequest(connection: NWConnection, buffer: Data, timeoutTask: Task<Void, Never>) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
            guard let self else {
                timeoutTask.cancel()
                connection.cancel()
                return
            }
            if error != nil {
                timeoutTask.cancel()
                connection.cancel()
                return
            }
            var accumulated = buffer
            if let data {
                accumulated.append(data)
            }

            switch Self.parseHTTPRequest(accumulated) {
            case .parsed(let parsed):
                timeoutTask.cancel()
                let handlerTask = Task {
                    let response = await self.router.handle(parsed)
                    guard !Task.isCancelled else {
                        connection.cancel()
                        return
                    }
                    self.send(response: response, over: connection)
                }
                // Cancel in-flight work (e.g. long AI organize analysis) if the client aborts/closes
                // the HTTP connection before the response is sent.
                connection.stateUpdateHandler = { state in
                    switch state {
                    case .cancelled, .failed:
                        handlerTask.cancel()
                    default:
                        break
                    }
                }
                connection.receive(minimumIncompleteLength: 1, maximumLength: 1) { _, _, eof, recvErr in
                    if eof || recvErr != nil {
                        handlerTask.cancel()
                    }
                }
            case .invalid(let status, let message):
                timeoutTask.cancel()
                self.send(
                    response: HTTPResponseData.error(code: "HTTP_ERROR", message: message, status: status),
                    over: connection
                )
            case .incomplete:
                if isComplete {
                    timeoutTask.cancel()
                    self.send(
                        response: HTTPResponseData.error(code: "BAD_REQUEST", message: "Incomplete HTTP request", status: 400),
                        over: connection
                    )
                    return
                }
                self.receiveHTTPRequest(connection: connection, buffer: accumulated, timeoutTask: timeoutTask)
            }
        }
    }

    private func send(response: HTTPResponseData, over connection: NWConnection) {
        let wire = Self.serializeHTTPResponse(response)
        connection.send(content: wire, completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    public static func parseHTTPRequest(_ raw: Data) -> HTTPParseResult {
        if raw.count > maxRequestBytes {
            return .invalid(status: 413, message: "Request exceeds 4 MB limit")
        }
        let separator = Data("\r\n\r\n".utf8)
        guard let headerEndRange = raw.range(of: separator) else {
            if raw.count > maxHeaderBytes {
                return .invalid(status: 431, message: "Request headers too large")
            }
            return .incomplete
        }
        if headerEndRange.lowerBound > maxHeaderBytes {
            return .invalid(status: 431, message: "Request headers too large")
        }
        let headerData = raw.subdata(in: 0..<headerEndRange.lowerBound)
        guard let headerStr = String(data: headerData, encoding: .utf8) else {
            return .invalid(status: 400, message: "Non-UTF8 request headers")
        }

        let lines = headerStr.components(separatedBy: "\r\n")
        guard let requestLine = lines.first else {
            return .invalid(status: 400, message: "Missing request line")
        }
        let parts = requestLine.split(separator: " ", omittingEmptySubsequences: false)
        guard parts.count == 3 else {
            return .invalid(status: 400, message: "Malformed HTTP request line")
        }
        let method = String(parts[0])
        let rawTarget = String(parts[1])
        let httpVersion = String(parts[2])
        guard !method.isEmpty, rawTarget.hasPrefix("/"), httpVersion == "HTTP/1.1" || httpVersion == "HTTP/1.0" else {
            return .invalid(status: 400, message: "Unsupported HTTP request line or version")
        }

        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else {
                return .invalid(status: 400, message: "Malformed HTTP header")
            }
            let name = String(line[..<colon]).trimmingCharacters(in: .whitespaces).lowercased()
            let value = String(line[line.index(after: colon)...]).trimmingCharacters(in: .whitespaces)
            guard !name.isEmpty else {
                return .invalid(status: 400, message: "Empty HTTP header name")
            }
            headers[name] = value
        }

        if headers["transfer-encoding"] != nil {
            return .invalid(status: 501, message: "Transfer-Encoding is not supported")
        }

        var contentLength = 0
        if let rawLen = headers["content-length"] {
            guard let parsedLen = Int(rawLen), parsedLen >= 0 else {
                return .invalid(status: 400, message: "Invalid Content-Length")
            }
            if parsedLen > maxRequestBytes {
                return .invalid(status: 413, message: "Content-Length exceeds 4 MB limit")
            }
            contentLength = parsedLen
        }

        let bodyStart = headerEndRange.upperBound
        let availableBodyCount = raw.count - bodyStart
        guard availableBodyCount >= contentLength else {
            return .incomplete
        }
        let body = contentLength > 0 ? raw.subdata(in: bodyStart..<(bodyStart + contentLength)) : Data()

        guard let (path, query) = splitPathAndQuery(rawTarget) else {
            return .invalid(status: 400, message: "Malformed percent encoding in query")
        }
        return .parsed(HTTPRequestData(method: method, path: path, query: query, headers: headers, body: body))
    }

    private static func splitPathAndQuery(_ target: String) -> (String, [String: String])? {
        guard let qIndex = target.firstIndex(of: "?") else {
            return (target, [:])
        }
        let path = String(target[..<qIndex])
        let rawQuery = String(target[target.index(after: qIndex)...])
        var query: [String: String] = [:]
        for pair in rawQuery.split(separator: "&") {
            let kv = pair.split(separator: "=", maxSplits: 1)
            guard let k = String(kv[0]).removingPercentEncoding else { return nil }
            let v: String
            if kv.count > 1 {
                guard let decodedV = String(kv[1]).removingPercentEncoding else { return nil }
                v = decodedV
            } else {
                v = ""
            }
            query[k] = v
        }
        return (path, query)
    }

    public static func serializeHTTPResponse(_ response: HTTPResponseData) -> Data {
        let reason: String
        switch response.status {
        case 200: reason = "OK"
        case 204: reason = "No Content"
        case 400: reason = "Bad Request"
        case 401: reason = "Unauthorized"
        case 403: reason = "Forbidden"
        case 404: reason = "Not Found"
        case 405: reason = "Method Not Allowed"
        case 409: reason = "Conflict"
        case 413: reason = "Payload Too Large"
        case 431: reason = "Request Header Fields Too Large"
        case 501: reason = "Not Implemented"
        default: reason = "Internal Server Error"
        }

        var lines = ["HTTP/1.1 \(response.status) \(reason)"]
        var merged = response.headers
        if response.status == 204 {
            merged.removeValue(forKey: "Content-Length")
        } else {
            merged["Content-Length"] = "\(response.body.count)"
        }
        merged["Connection"] = "close"
        for key in merged.keys.sorted() {
            if let value = merged[key] {
                lines.append("\(key): \(value)")
            }
        }
        var data = Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
        if response.status != 204 {
            data.append(response.body)
        }
        return data
    }
}
