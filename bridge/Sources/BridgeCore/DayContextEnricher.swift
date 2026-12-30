import CoreLocation
import Foundation

public struct ResolvedPlacemark: Codable, Sendable, Equatable {
    public let locality: String?
    public let subLocality: String?
    public let administrativeArea: String?
    public let country: String?
    public let thoroughfare: String?
    public let areaOfInterest: String?
    public let name: String?
    public let timeZoneIdentifier: String?

    public init(
        locality: String? = nil,
        subLocality: String? = nil,
        administrativeArea: String? = nil,
        country: String? = nil,
        thoroughfare: String? = nil,
        areaOfInterest: String? = nil,
        name: String? = nil,
        timeZoneIdentifier: String? = nil
    ) {
        self.locality = locality
        self.subLocality = subLocality
        self.administrativeArea = administrativeArea
        self.country = country
        self.thoroughfare = thoroughfare
        self.areaOfInterest = areaOfInterest
        self.name = name
        self.timeZoneIdentifier = timeZoneIdentifier
    }

    public var cityLabel: String? {
        Self.cleaned(locality) ?? Self.cleaned(administrativeArea)
    }

    public var districtLabel: String? {
        Self.cleaned(subLocality)
    }

    /// City / district level stop label (intentionally ignores intra-city streets & POIs).
    /// Examples: "北京市 · 朝阳区", "杭州市 · 西湖区", "北京市".
    public var conciseStopLabel: String? {
        let city = cityLabel
        let district = districtLabel
        if let city, let district, city != district {
            return "\(city) · \(district)"
        }
        return district ?? city ?? Self.cleaned(country)
    }

    /// Compact per-photo tile label for single-city days (prefers district, else city/country).
    public var shortTileLabel: String? {
        districtLabel ?? cityLabel ?? Self.cleaned(country)
    }

    private static func cleaned(_ value: String?) -> String? {
        guard let trimmed = value?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}

public struct DayPlaceStop: Codable, Sendable, Equatable {
    public let id: String
    public let label: String
    public let locality: String?
    public let subLocality: String?
    public let areaOfInterest: String?
    public let lat: Double
    public let lng: Double
    public let firstTs: Double
    public let lastTs: Double
    public let tzOffsetSec: Int
    public let photoIds: [String]

    public init(
        id: String,
        label: String,
        locality: String?,
        subLocality: String?,
        areaOfInterest: String?,
        lat: Double,
        lng: Double,
        firstTs: Double,
        lastTs: Double,
        tzOffsetSec: Int = 28800,
        photoIds: [String]
    ) {
        self.id = id
        self.label = label
        self.locality = locality
        self.subLocality = subLocality
        self.areaOfInterest = areaOfInterest
        self.lat = lat
        self.lng = lng
        self.firstTs = firstTs
        self.lastTs = lastTs
        self.tzOffsetSec = tzOffsetSec
        self.photoIds = photoIds
    }

    private enum CodingKeys: String, CodingKey {
        case id, label, locality, subLocality, areaOfInterest
        case lat, lng, firstTs, lastTs, tzOffsetSec, photoIds
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try c.decode(String.self, forKey: .id)
        self.label = try c.decode(String.self, forKey: .label)
        self.locality = try c.decodeIfPresent(String.self, forKey: .locality)
        self.subLocality = try c.decodeIfPresent(String.self, forKey: .subLocality)
        self.areaOfInterest = try c.decodeIfPresent(String.self, forKey: .areaOfInterest)
        self.lat = try c.decode(Double.self, forKey: .lat)
        self.lng = try c.decode(Double.self, forKey: .lng)
        self.firstTs = try c.decode(Double.self, forKey: .firstTs)
        self.lastTs = try c.decode(Double.self, forKey: .lastTs)
        self.tzOffsetSec = try c.decodeIfPresent(Int.self, forKey: .tzOffsetSec) ?? 28800
        self.photoIds = try c.decode([String].self, forKey: .photoIds)
    }
}

public struct DaySolarInfo: Codable, Sendable, Equatable {
    public let sunrise: String
    public let sunset: String
    public let daylightMinutes: Int
    public let source: String // "open-meteo" | "noaa"

    public init(sunrise: String, sunset: String, daylightMinutes: Int, source: String) {
        self.sunrise = sunrise
        self.sunset = sunset
        self.daylightMinutes = daylightMinutes
        self.source = source
    }
}

public struct DayCalendarContext: Codable, Sendable, Equatable {
    public let weekday: String
    public let lunarDate: String
    public let lunarMonth: Int
    public let lunarDay: Int
    public let isLeapMonth: Bool
    public let solarTerm: String?
    public let festivals: [String]

    public init(
        weekday: String,
        lunarDate: String,
        lunarMonth: Int,
        lunarDay: Int,
        isLeapMonth: Bool,
        solarTerm: String?,
        festivals: [String]
    ) {
        self.weekday = weekday
        self.lunarDate = lunarDate
        self.lunarMonth = lunarMonth
        self.lunarDay = lunarDay
        self.isLeapMonth = isLeapMonth
        self.solarTerm = solarTerm
        self.festivals = festivals
    }
}

public struct DayWeatherInfo: Codable, Sendable, Equatable {
    public let weatherCode: Int
    public let condition: String
    public let iconKey: String // "sun" | "cloud-sun" | "cloud" | "fog" | "drizzle" | "rain" | "snow" | "storm"
    public let tempMinC: Double
    public let tempMaxC: Double
    public let precipitationMm: Double?

    public init(
        weatherCode: Int,
        condition: String,
        iconKey: String,
        tempMinC: Double,
        tempMaxC: Double,
        precipitationMm: Double?
    ) {
        self.weatherCode = weatherCode
        self.condition = condition
        self.iconKey = iconKey
        self.tempMinC = tempMinC
        self.tempMaxC = tempMaxC
        self.precipitationMm = precipitationMm
    }
}

public struct WeatherLookupResult: Sendable, Equatable {
    public let weather: DayWeatherInfo
    public let sunrise: String?
    public let sunset: String?
    public let utcOffsetSeconds: Int?
    public let timeZoneIdentifier: String?

    public init(
        weather: DayWeatherInfo,
        sunrise: String? = nil,
        sunset: String? = nil,
        utcOffsetSeconds: Int? = nil,
        timeZoneIdentifier: String? = nil
    ) {
        self.weather = weather
        self.sunrise = sunrise
        self.sunset = sunset
        self.utcOffsetSeconds = utcOffsetSeconds
        self.timeZoneIdentifier = timeZoneIdentifier
    }
}

public struct DayContextInfo: Codable, Sendable, Equatable {
    public let dayKey: String
    public let timezoneOffsetSec: Int
    public let gpsPhotoCount: Int
    public let primaryLat: Double?
    public let primaryLng: Double?
    public let placeSummary: String?
    public let places: [DayPlaceStop]
    public let photoPlaces: [String: String]
    public let photoTimeZones: [String: Int]
    public let calendar: DayCalendarContext
    public let solar: DaySolarInfo?
    public let weather: DayWeatherInfo?

    public init(
        dayKey: String,
        timezoneOffsetSec: Int,
        gpsPhotoCount: Int,
        primaryLat: Double?,
        primaryLng: Double?,
        placeSummary: String?,
        places: [DayPlaceStop],
        photoPlaces: [String: String],
        photoTimeZones: [String: Int] = [:],
        calendar: DayCalendarContext,
        solar: DaySolarInfo?,
        weather: DayWeatherInfo?
    ) {
        self.dayKey = dayKey
        self.timezoneOffsetSec = timezoneOffsetSec
        self.gpsPhotoCount = gpsPhotoCount
        self.primaryLat = primaryLat
        self.primaryLng = primaryLng
        self.placeSummary = placeSummary
        self.places = places
        self.photoPlaces = photoPlaces
        self.photoTimeZones = photoTimeZones
        self.calendar = calendar
        self.solar = solar
        self.weather = weather
    }

    private enum CodingKeys: String, CodingKey {
        case dayKey, timezoneOffsetSec, gpsPhotoCount, primaryLat, primaryLng
        case placeSummary, places, photoPlaces, photoTimeZones, calendar, solar, weather
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.dayKey = try c.decode(String.self, forKey: .dayKey)
        self.timezoneOffsetSec = try c.decode(Int.self, forKey: .timezoneOffsetSec)
        self.gpsPhotoCount = try c.decode(Int.self, forKey: .gpsPhotoCount)
        self.primaryLat = try c.decodeIfPresent(Double.self, forKey: .primaryLat)
        self.primaryLng = try c.decodeIfPresent(Double.self, forKey: .primaryLng)
        self.placeSummary = try c.decodeIfPresent(String.self, forKey: .placeSummary)
        self.places = try c.decode([DayPlaceStop].self, forKey: .places)
        self.photoPlaces = try c.decode([String: String].self, forKey: .photoPlaces)
        self.photoTimeZones = try c.decodeIfPresent([String: Int].self, forKey: .photoTimeZones) ?? [:]
        self.calendar = try c.decode(DayCalendarContext.self, forKey: .calendar)
        self.solar = try c.decodeIfPresent(DaySolarInfo.self, forKey: .solar)
        self.weather = try c.decodeIfPresent(DayWeatherInfo.self, forKey: .weather)
    }

    /// Concise factual briefing injected into the Magpie daily story prompt.
    public func promptSummary() -> String {
        var lines: [String] = []
        var calParts: [String] = [dayKey, calendar.weekday, "农历\(calendar.lunarDate)"]
        if let term = calendar.solarTerm {
            calParts.append("节气：\(term)")
        }
        if !calendar.festivals.isEmpty {
            calParts.append("节日：\(calendar.festivals.joined(separator: "、"))")
        }
        lines.append("- 日期历法：\(calParts.joined(separator: " · "))")

        if let weather {
            let precipPart: String
            if let mm = weather.precipitationMm, mm >= 0.1 {
                precipPart = String(format: "，降水 %.1fmm", mm)
            } else {
                precipPart = ""
            }
            lines.append(String(format: "- 当天天气：%@，%.0f°C ~ %.0f°C%@", weather.condition, weather.tempMinC, weather.tempMaxC, precipPart))
        }

        if let solar {
            let h = solar.daylightMinutes / 60
            let m = solar.daylightMinutes % 60
            lines.append("- 日出日落：日出 \(solar.sunrise) · 日落 \(solar.sunset)（日照 \(h)小时\(m)分）")
        }

        if !places.isEmpty {
            let stopsText = places.map { stop in
                let localTime = DayContextMath.formatTimeHM(unixTs: stop.firstTs, tzOffsetSec: stop.tzOffsetSec)
                return "\(localTime) \(stop.label)（\(stop.photoIds.count)张）"
            }.joined(separator: " → ")
            lines.append("- GPS 轨迹地点：\(stopsText)")
        } else {
            lines.append("- GPS 轨迹地点：当天照片无 GPS 定位")
        }

        return lines.joined(separator: "\n")
    }
}

public protocol ReverseGeocoderPort: Sendable {
    func reverseGeocode(lat: Double, lng: Double) async -> ResolvedPlacemark?
}

public protocol WeatherProviderPort: Sendable {
    func fetchWeather(dayKey: String, lat: Double, lng: Double) async -> WeatherLookupResult?
}

public struct NoopReverseGeocoder: ReverseGeocoderPort, Sendable {
    public init() {}
    public func reverseGeocode(lat: Double, lng: Double) async -> ResolvedPlacemark? { nil }
}

public struct NoopWeatherProvider: WeatherProviderPort, Sendable {
    public init() {}
    public func fetchWeather(dayKey: String, lat: Double, lng: Double) async -> WeatherLookupResult? { nil }
}

public enum GeocodeAttemptOutcome: Sendable, Equatable {
    case resolved(ResolvedPlacemark)
    case empty
    case failed
    case timedOut
    case cancelled
}

public protocol ReverseGeocodeExecutor: Sendable {
    func execute(lat: Double, lng: Double, locale: Locale, timeoutSec: Double) async -> GeocodeAttemptOutcome
}

/// Non-blocking CoreLocation reverse-geocode executor.
/// Uses an explicit DispatchSourceTimer + CLGeocoder.cancelGeocode() guarded by a one-shot NSLock box
/// so a stuck or slow CoreLocation callback NEVER hangs Swift structured concurrency or task cancellation.
public struct CoreLocationGeocodeExecutor: ReverseGeocodeExecutor, Sendable {
    public init() {}

    public func execute(lat: Double, lng: Double, locale: Locale, timeoutSec: Double) async -> GeocodeAttemptOutcome {
        if Task.isCancelled {
            return .cancelled
        }

        final class AttemptState: @unchecked Sendable {
            private let lock = NSLock()
            private var continuation: CheckedContinuation<GeocodeAttemptOutcome, Never>?
            private var timer: DispatchSourceTimer?
            private var geocoder: CLGeocoder?
            private var completed = false
            private var started = false
            private var pendingCancelAfterStart = false

            /// Registers continuation & timeout before starting CoreLocation.
            /// Returns `false` if already cancelled/completed so the caller NEVER launches CoreLocation (P2-3).
            func arm(
                continuation: CheckedContinuation<GeocodeAttemptOutcome, Never>,
                geocoder: CLGeocoder,
                timeoutSec: Double
            ) -> Bool {
                let canStart: Bool = lock.withLock {
                    if completed || Task.isCancelled {
                        completed = true
                        return false
                    }
                    self.continuation = continuation
                    self.geocoder = geocoder
                    let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
                    timer.schedule(deadline: .now() + max(0.05, timeoutSec))
                    timer.setEventHandler { [weak self] in
                        self?.finish(outcome: .timedOut, shouldCancelGeocoder: true)
                    }
                    self.timer = timer
                    timer.resume()
                    return true
                }
                if !canStart {
                    continuation.resume(returning: .cancelled)
                }
                return canStart
            }

            func markStarted(geocoder: CLGeocoder) {
                let shouldCancelNow: Bool = lock.withLock {
                    started = true
                    if pendingCancelAfterStart {
                        pendingCancelAfterStart = false
                        return true
                    }
                    return false
                }
                if shouldCancelNow {
                    geocoder.cancelGeocode()
                }
            }

            func finish(outcome: GeocodeAttemptOutcome, shouldCancelGeocoder: Bool) {
                let (cont, timerToCancel, geocoderToCancel): (
                    CheckedContinuation<GeocodeAttemptOutcome, Never>?,
                    DispatchSourceTimer?,
                    CLGeocoder?
                ) = lock.withLock {
                    guard !completed else { return (nil, nil, nil) }
                    completed = true
                    let c = continuation
                    continuation = nil
                    let t = timer
                    timer = nil
                    let g: CLGeocoder?
                    if shouldCancelGeocoder {
                        if started {
                            g = geocoder
                        } else {
                            pendingCancelAfterStart = true
                            g = nil
                        }
                    } else {
                        g = nil
                    }
                    geocoder = nil
                    return (c, t, g)
                }
                timerToCancel?.cancel()
                geocoderToCancel?.cancelGeocode()
                cont?.resume(returning: outcome)
            }
        }

        let state = AttemptState()
        let location = CLLocation(latitude: lat, longitude: lng)

        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let geocoder = CLGeocoder()
                guard state.arm(continuation: continuation, geocoder: geocoder, timeoutSec: timeoutSec) else {
                    return
                }
                geocoder.reverseGeocodeLocation(location, preferredLocale: locale) { placemarks, error in
                    if error != nil {
                        state.finish(outcome: .failed, shouldCancelGeocoder: false)
                        return
                    }
                    guard let pm = placemarks?.first else {
                        state.finish(outcome: .empty, shouldCancelGeocoder: false)
                        return
                    }
                    let resolved = ResolvedPlacemark(
                        locality: pm.locality,
                        subLocality: pm.subLocality,
                        administrativeArea: pm.administrativeArea,
                        country: pm.country,
                        thoroughfare: pm.thoroughfare,
                        areaOfInterest: pm.areasOfInterest?.first,
                        name: pm.name,
                        timeZoneIdentifier: pm.timeZone?.identifier
                    )
                    state.finish(outcome: .resolved(resolved), shouldCancelGeocoder: false)
                }
                state.markStarted(geocoder: geocoder)
            }
        } onCancel: {
            state.finish(outcome: .cancelled, shouldCancelGeocoder: true)
        }
    }
}

/// True FIFO non-reentrant serial gate inside Swift concurrency so at most one upstream call runs at once.
private actor AsyncSerialGate {
    private var locked = false
    private var waiters: [(id: UUID, continuation: CheckedContinuation<Bool, Never>)] = []

    func acquire() async -> Bool {
        if Task.isCancelled { return false }
        if !locked {
            locked = true
            return true
        }
        let waiterId = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { cont in
                if Task.isCancelled {
                    cont.resume(returning: false)
                    return
                }
                if !locked {
                    locked = true
                    cont.resume(returning: true)
                } else {
                    waiters.append((waiterId, cont))
                }
            }
        } onCancel: {
            Task { await self.cancelWaiter(waiterId) }
        }
    }

    private func cancelWaiter(_ id: UUID) {
        guard let idx = waiters.firstIndex(where: { $0.id == id }) else { return }
        let entry = waiters.remove(at: idx)
        entry.continuation.resume(returning: false)
    }

    func release() {
        while !waiters.isEmpty {
            let next = waiters.removeFirst()
            next.continuation.resume(returning: true)
            return
        }
        locked = false
    }
}

/// Serialized reverse geocoder with:
/// - L1 in-memory LRU cache + L2 SQLite persistent cache (~1.1km spatial grid, city/district reuse).
/// - In-flight coalescing per spatial grid key (concurrent requests for same zone share 1 lookup).
/// - Strict FIFO serial execution across distinct coordinates (preventing CoreLocation rate-limit bursts).
/// - Non-blocking timeout & parent task cancellation without poisoning negative cache.
public actor LiveReverseGeocoder: ReverseGeocoderPort {
    private enum CacheValue {
        case hit(ResolvedPlacemark)
        case miss(expiresAt: TimeInterval)
    }

    private struct CacheRecord {
        var value: CacheValue
        var lastUsedSeq: UInt64
    }

    private struct InFlightEntry {
        let generation: UUID
        var waiters: [UUID: CheckedContinuation<GeocodeAttemptOutcome, Never>]
        let task: Task<Void, Never>
    }

    private var cache: [String: CacheRecord] = [:]
    private var inFlight: [String: InFlightEntry] = [:]
    private var accessSeq: UInt64 = 0
    private let maxCacheEntries: Int
    private let locale: Locale
    private let timeoutSec: Double
    private let missTTLSec: TimeInterval
    private let persistentCache: ContextSQLiteCache?
    private let executor: ReverseGeocodeExecutor
    private let clock: @Sendable () -> Date
    private let serialGate = AsyncSerialGate()

    public init(
        locale: Locale = Locale(identifier: "zh_CN"),
        timeoutSec: Double = 2.0,
        maxCacheEntries: Int = 5_000,
        missTTLSec: TimeInterval = 60,
        persistentCache: ContextSQLiteCache? = nil,
        executor: ReverseGeocodeExecutor = CoreLocationGeocodeExecutor(),
        clock: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.locale = locale
        self.timeoutSec = max(0.05, timeoutSec)
        self.maxCacheEntries = max(1, maxCacheEntries)
        self.missTTLSec = max(1, missTTLSec)
        self.persistentCache = persistentCache
        self.executor = executor
        self.clock = clock
    }

    public func reverseGeocode(lat: Double, lng: Double) async -> ResolvedPlacemark? {
        guard !Task.isCancelled, lat.isFinite, lng.isFinite, abs(lat) <= 90, abs(lng) <= 180 else {
            return nil
        }
        let buckets = Self.gridBuckets(lat: lat, lng: lng)
        let key = buckets.key
        let now = clock().timeIntervalSince1970

        if let hit = lookupMemoryCache(key: key, now: now) {
            return hit
        }

        if let persistentCache {
            let nowMs = ContextSQLiteCache.clampedEpochMs(from: now)
            let diskHit = await persistentCache.getGeocode(gridKey: key, nowMs: nowMs)
            if Task.isCancelled { return nil }
            if let diskHit {
                writeCache(key: key, value: .hit(diskHit))
                return diskHit
            }
            // Re-check L1 after suspension in case another caller resolved the same zone.
            if let hit = lookupMemoryCache(key: key, now: clock().timeIntervalSince1970) {
                return hit
            }
        }

        let waiterId = UUID()
        let outcome = await withTaskCancellationHandler {
            await withCheckedContinuation { (cont: CheckedContinuation<GeocodeAttemptOutcome, Never>) in
                if Task.isCancelled {
                    cont.resume(returning: .cancelled)
                    return
                }
                if var existing = inFlight[key] {
                    existing.waiters[waiterId] = cont
                    inFlight[key] = existing
                    return
                }
                let generation = UUID()
                let task = Task { [executor, locale, timeoutSec, serialGate, persistentCache, clock] in
                    let acquired = await serialGate.acquire()
                    guard acquired else {
                        self.finishInFlight(key: key, generation: generation, outcome: .cancelled)
                        return
                    }
                    let res = await executor.execute(lat: lat, lng: lng, locale: locale, timeoutSec: timeoutSec)
                    await serialGate.release()
                    if case .resolved(let pm) = res,
                       !Task.isCancelled,
                       let persistentCache,
                       self.isActiveGeneration(key: key, generation: generation)
                    {
                        let finishNowMs = ContextSQLiteCache.clampedEpochMs(from: clock().timeIntervalSince1970)
                        await persistentCache.putGeocode(
                            gridKey: key,
                            latBucket: buckets.lat,
                            lngBucket: buckets.lng,
                            placemark: pm,
                            nowMs: finishNowMs
                        )
                    }
                    self.finishInFlight(key: key, generation: generation, outcome: res)
                }
                inFlight[key] = InFlightEntry(generation: generation, waiters: [waiterId: cont], task: task)
            }
        } onCancel: {
            Task { await self.cancelWaiter(key: key, waiterId: waiterId) }
        }

        if case .resolved(let pm) = outcome {
            return pm
        }
        return nil
    }

    private func lookupMemoryCache(key: String, now: TimeInterval) -> ResolvedPlacemark?? {
        guard var rec = cache[key] else { return nil }
        switch rec.value {
        case .hit(let placemark):
            accessSeq &+= 1
            rec.lastUsedSeq = accessSeq
            cache[key] = rec
            return .some(placemark)
        case .miss(let expiresAt) where now < expiresAt:
            accessSeq &+= 1
            rec.lastUsedSeq = accessSeq
            cache[key] = rec
            return .some(nil)
        case .miss:
            cache.removeValue(forKey: key)
            return nil
        }
    }

    private func isActiveGeneration(key: String, generation: UUID) -> Bool {
        inFlight[key]?.generation == generation
    }

    private func cancelWaiter(key: String, waiterId: UUID) {
        guard var entry = inFlight[key], let cont = entry.waiters.removeValue(forKey: waiterId) else {
            return
        }
        if entry.waiters.isEmpty {
            inFlight.removeValue(forKey: key)
            entry.task.cancel()
        } else {
            inFlight[key] = entry
        }
        cont.resume(returning: .cancelled)
    }

    private func finishInFlight(key: String, generation: UUID, outcome: GeocodeAttemptOutcome) {
        // P2-1: Verify generation identity before touching cache or removing inFlight[key] so a
        // cancelled older task can NEVER evict, poison, or complete a newer same-key retry!
        guard let current = inFlight[key], current.generation == generation else {
            return
        }
        inFlight.removeValue(forKey: key)

        let now = clock().timeIntervalSince1970
        switch outcome {
        case .resolved(let placemark):
            writeCache(key: key, value: .hit(placemark))
        case .empty, .failed, .timedOut:
            if case .hit = cache[key]?.value {
                break
            }
            writeCache(key: key, value: .miss(expiresAt: now + missTTLSec))
        case .cancelled:
            break
        }

        for cont in current.waiters.values {
            cont.resume(returning: outcome)
        }
    }

    private func writeCache(key: String, value: CacheValue) {
        accessSeq &+= 1
        if cache[key] == nil, cache.count >= maxCacheEntries {
            if let lruKey = cache.min(by: { $0.value.lastUsedSeq < $1.value.lastUsedSeq })?.key {
                cache.removeValue(forKey: lruKey)
            }
        }
        cache[key] = CacheRecord(value: value, lastUsedSeq: accessSeq)
    }

    private static func gridBuckets(lat: Double, lng: Double) -> (lat: Int, lng: Int, key: String) {
        // ~0.01 deg ~= 1.1km grid for district/city resolution
        let latBucket = Int((lat * 100.0).rounded())
        var lngBucket = Int((lng * 100.0).rounded())
        // Wrap ±180° identically across the antimeridian.
        if lngBucket == -18_000 { lngBucket = 18_000 }
        return (latBucket, lngBucket, "\(latBucket),\(lngBucket)")
    }
}

public protocol OpenMeteoHTTPTransport: Sendable {
    func fetchDaily(url: URL) async -> (data: Data, statusCode: Int)?
}

public struct LiveOpenMeteoHTTPTransport: OpenMeteoHTTPTransport, Sendable {
    private let session: URLSession

    public init(timeoutSec: Double = 3.5) {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = timeoutSec
        cfg.timeoutIntervalForResource = timeoutSec + 0.5
        self.session = URLSession(configuration: cfg)
    }

    public func fetchDaily(url: URL) async -> (data: Data, statusCode: Int)? {
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        do {
            let (data, resp) = try await session.data(for: req)
            guard let http = resp as? HTTPURLResponse else { return nil }
            return (data, http.statusCode)
        } catch {
            return nil
        }
    }
}

/// Open-Meteo historical weather & solar fetcher with L1 LRU + L2 SQLite persistence, in-flight
/// coalescing, and separate policies for recent forecasts (15m TTL) vs finalized archive dates (permanent in SQLite).
public actor LiveOpenMeteoWeatherProvider: WeatherProviderPort {
    private enum WeatherOutcome: Sendable {
        case hit(WeatherLookupResult, expiresAt: TimeInterval)
        case miss
        case cancelled
    }

    private enum CacheValue {
        case hit(WeatherLookupResult, expiresAt: TimeInterval)
        case miss(expiresAt: TimeInterval)
    }

    private struct CacheRecord {
        var value: CacheValue
        var lastUsedSeq: UInt64
    }

    private struct InFlightEntry {
        let generation: UUID
        var waiters: [UUID: CheckedContinuation<WeatherOutcome, Never>]
        let task: Task<Void, Never>
    }

    private var cache: [String: CacheRecord] = [:]
    private var inFlight: [String: InFlightEntry] = [:]
    private var accessSeq: UInt64 = 0
    private let maxCacheEntries: Int
    private let recentHitTTLSec: TimeInterval
    private let archiveHitTTLSec: TimeInterval
    private let missTTLSec: TimeInterval
    private let persistentCache: ContextSQLiteCache?
    private let transport: OpenMeteoHTTPTransport
    private let clock: @Sendable () -> Date

    public init(
        timeoutSec: Double = 3.5,
        maxCacheEntries: Int = 500,
        recentHitTTLSec: TimeInterval = 900,
        archiveHitTTLSec: TimeInterval = 86_400,
        missTTLSec: TimeInterval = 90,
        persistentCache: ContextSQLiteCache? = nil,
        transport: OpenMeteoHTTPTransport? = nil,
        clock: @escaping @Sendable () -> Date = { Date() }
    ) {
        self.maxCacheEntries = max(1, maxCacheEntries)
        self.recentHitTTLSec = max(1, recentHitTTLSec)
        self.archiveHitTTLSec = max(1, archiveHitTTLSec)
        self.missTTLSec = max(1, missTTLSec)
        self.persistentCache = persistentCache
        self.transport = transport ?? LiveOpenMeteoHTTPTransport(timeoutSec: timeoutSec)
        self.clock = clock
    }

    public func fetchWeather(dayKey: String, lat: Double, lng: Double) async -> WeatherLookupResult? {
        guard !Task.isCancelled,
              LiveDayOrganizer.isValidDayKey(dayKey),
              lat.isFinite, lng.isFinite, abs(lat) <= 90, abs(lng) <= 180
        else {
            return nil
        }

        let buckets = Self.cacheKeyBuckets(dayKey: dayKey, lat: lat, lng: lng)
        let key = buckets.key
        let now = clock().timeIntervalSince1970

        if let hit = lookupMemoryCache(key: key, now: now) {
            return hit
        }

        guard let targetDate = DayContextMath.parseDayKeyUTCNoon(dayKey) else {
            return nil
        }
        let ageDays = (now - targetDate.timeIntervalSince1970) / 86_400.0
        if ageDays < -1.0 {
            return nil
        }

        let isRecent = ageDays <= 7.0
        if let persistentCache {
            let nowMs = ContextSQLiteCache.clampedEpochMs(from: now)
            let rec = await persistentCache.getWeatherRecord(cacheKey: key, nowMs: nowMs)
            if Task.isCancelled { return nil }
            if let rec {
                let l1Exp: TimeInterval
                if rec.isFinalized {
                    l1Exp = now + archiveHitTTLSec
                } else if let expMs = rec.expiresAtMs {
                    l1Exp = TimeInterval(expMs) / 1000.0
                } else {
                    l1Exp = now + recentHitTTLSec
                }
                writeCache(key: key, value: .hit(rec.result, expiresAt: l1Exp))
                return rec.result
            }
            if let hit = lookupMemoryCache(key: key, now: clock().timeIntervalSince1970) {
                return hit
            }
        }

        let hitTTL = isRecent ? recentHitTTLSec : archiveHitTTLSec
        let waiterId = UUID()

        let outcome = await withTaskCancellationHandler {
            await withCheckedContinuation { (cont: CheckedContinuation<WeatherOutcome, Never>) in
                if Task.isCancelled {
                    cont.resume(returning: .cancelled)
                    return
                }
                if var existing = inFlight[key] {
                    existing.waiters[waiterId] = cont
                    inFlight[key] = existing
                    return
                }
                let generation = UUID()
                let task = Task { [transport, persistentCache, clock] in
                    let res = await Self.performLookup(
                        transport: transport,
                        isRecent: isRecent,
                        dayKey: dayKey,
                        lat: lat,
                        lng: lng
                    )
                    if Task.isCancelled {
                        self.finishInFlight(key: key, generation: generation, outcome: .cancelled)
                    } else if let res {
                        let finishNow = clock().timeIntervalSince1970
                        let expiresAt = finishNow + hitTTL
                        if !Task.isCancelled,
                           let persistentCache,
                           self.isActiveGeneration(key: key, generation: generation)
                        {
                            let finishNowMs = ContextSQLiteCache.clampedEpochMs(from: finishNow)
                            let expiresAtMs: Int64? = isRecent ? ContextSQLiteCache.epochMs(from: expiresAt) : nil
                            await persistentCache.putWeather(
                                cacheKey: key,
                                dayKey: dayKey,
                                latBucket: buckets.lat,
                                lngBucket: buckets.lng,
                                result: res,
                                isFinalized: !isRecent,
                                expiresAtMs: expiresAtMs,
                                nowMs: finishNowMs
                            )
                        }
                        self.finishInFlight(key: key, generation: generation, outcome: .hit(res, expiresAt: expiresAt))
                    } else {
                        self.finishInFlight(key: key, generation: generation, outcome: .miss)
                    }
                }
                inFlight[key] = InFlightEntry(generation: generation, waiters: [waiterId: cont], task: task)
            }
        } onCancel: {
            Task { await self.cancelWaiter(key: key, waiterId: waiterId) }
        }

        if case .hit(let res, _) = outcome {
            return res
        }
        return nil
    }

    private func lookupMemoryCache(key: String, now: TimeInterval) -> WeatherLookupResult?? {
        guard var rec = cache[key] else { return nil }
        switch rec.value {
        case .hit(let res, let expiresAt) where now < expiresAt:
            accessSeq &+= 1
            rec.lastUsedSeq = accessSeq
            cache[key] = rec
            return .some(res)
        case .miss(let expiresAt) where now < expiresAt:
            accessSeq &+= 1
            rec.lastUsedSeq = accessSeq
            cache[key] = rec
            return .some(nil)
        default:
            cache.removeValue(forKey: key)
            return nil
        }
    }

    private func isActiveGeneration(key: String, generation: UUID) -> Bool {
        inFlight[key]?.generation == generation
    }

    private func cancelWaiter(key: String, waiterId: UUID) {
        guard var entry = inFlight[key], let cont = entry.waiters.removeValue(forKey: waiterId) else {
            return
        }
        if entry.waiters.isEmpty {
            inFlight.removeValue(forKey: key)
            entry.task.cancel()
        } else {
            inFlight[key] = entry
        }
        cont.resume(returning: .cancelled)
    }

    private func finishInFlight(key: String, generation: UUID, outcome: WeatherOutcome) {
        // P2-1: Generation check prevents a cancelled older task from removing or poisoning a newer retry!
        guard let current = inFlight[key], current.generation == generation else {
            return
        }
        inFlight.removeValue(forKey: key)

        let now = clock().timeIntervalSince1970
        switch outcome {
        case .hit(let res, let expiresAt):
            writeCache(key: key, value: .hit(res, expiresAt: expiresAt))
        case .miss:
            if case .hit(_, let expiresAt) = cache[key]?.value, now < expiresAt {
                break
            }
            writeCache(key: key, value: .miss(expiresAt: now + missTTLSec))
        case .cancelled:
            break
        }

        for cont in current.waiters.values {
            cont.resume(returning: outcome)
        }
    }

    private func writeCache(key: String, value: CacheValue) {
        accessSeq &+= 1
        if cache[key] == nil, cache.count >= maxCacheEntries {
            if let lruKey = cache.min(by: { $0.value.lastUsedSeq < $1.value.lastUsedSeq })?.key {
                cache.removeValue(forKey: lruKey)
            }
        }
        cache[key] = CacheRecord(value: value, lastUsedSeq: accessSeq)
    }

    private static func cacheKeyBuckets(dayKey: String, lat: Double, lng: Double) -> (lat: Int, lng: Int, key: String) {
        let latBucket = Int((lat * 50.0).rounded())
        var lngBucket = Int((lng * 50.0).rounded())
        if lngBucket == -9_000 { lngBucket = 9_000 }
        return (latBucket, lngBucket, "\(dayKey)|\(latBucket)|\(lngBucket)")
    }

    private static func performLookup(
        transport: OpenMeteoHTTPTransport,
        isRecent: Bool,
        dayKey: String,
        lat: Double,
        lng: Double
    ) async -> WeatherLookupResult? {
        if isRecent {
            if let forecast = await query(
                transport: transport,
                base: "https://api.open-meteo.com/v1/forecast",
                dayKey: dayKey,
                lat: lat,
                lng: lng
            ) {
                return forecast
            }
            if Task.isCancelled { return nil }
            return await query(
                transport: transport,
                base: "https://archive-api.open-meteo.com/v1/archive",
                dayKey: dayKey,
                lat: lat,
                lng: lng
            )
        }
        return await query(
            transport: transport,
            base: "https://archive-api.open-meteo.com/v1/archive",
            dayKey: dayKey,
            lat: lat,
            lng: lng
        )
    }

    private static func query(
        transport: OpenMeteoHTTPTransport,
        base: String,
        dayKey: String,
        lat: Double,
        lng: Double
    ) async -> WeatherLookupResult? {
        let latStr = String(format: "%.4f", lat)
        let lngStr = String(format: "%.4f", lng)
        let urlStr = "\(base)?latitude=\(latStr)&longitude=\(lngStr)&start_date=\(dayKey)&end_date=\(dayKey)&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,sunrise,sunset&timezone=auto"
        guard let url = URL(string: urlStr) else { return nil }
        guard let (data, status) = await transport.fetchDaily(url: url), (200..<300).contains(status) else {
            return nil
        }
        return DayContextMath.parseOpenMeteoDailyResponse(data)
    }
}

/// Pure deterministic astronomy (VSOP87D Earth longitude + Delta-T + nutation + aberration),
/// Chinese lunar/festival, 24 solar term, spherical centroid, and Open-Meteo WMO parsing.
public enum DayContextMath {
    private static let solarTermsBySector: [String] = [
        "春分", "清明", "谷雨", "立夏", "小满", "芒种",
        "夏至", "小暑", "大暑", "立秋", "处暑", "白露",
        "秋分", "寒露", "霜降", "立冬", "小雪", "大雪",
        "冬至", "小寒", "大寒", "立春", "雨水", "惊蛰",
    ]

    private static let weekdayLabels = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"]

    private static let lunarMonthNames = [
        "正月", "二月", "三月", "四月", "五月", "六月",
        "七月", "八月", "九月", "十月", "冬月", "腊月",
    ]

    private static let lunarDayNames = [
        "初一", "初二", "初三", "初四", "初五", "初六", "初七", "初八", "初九", "初十",
        "十一", "十二", "十三", "十四", "十五", "十六", "十七", "十八", "十九", "二十",
        "廿一", "廿二", "廿三", "廿四", "廿五", "廿六", "廿七", "廿八", "廿九", "三十",
    ]

    // Meeus Astronomical Algorithms 2nd Ed., Appendix III (VSOP87D Earth Heliocentric Longitude L0..L5).
    // Accurate to < 1 arcsecond (< 25 seconds of time) across 1900-2100.
    private static let vsopL0: [(Double, Double, Double)] = [
        (175347046, 0, 0), (3341656, 4.6692568, 6283.0758500), (34894, 4.62610, 12566.15170),
        (3497, 2.7441, 5753.3849), (3418, 2.8289, 3.5231), (3136, 3.6277, 77713.7715),
        (2676, 4.4181, 7860.4194), (2343, 6.1352, 3930.2097), (1324, 0.7425, 11506.7698),
        (1273, 2.0371, 529.6910), (1199, 1.1096, 1577.3435), (990, 5.233, 5884.927),
        (902, 2.045, 26.298), (857, 3.508, 398.149), (780, 1.179, 5223.694),
        (753, 2.533, 5507.553), (505, 4.583, 18849.228), (492, 4.205, 775.523),
        (357, 2.920, 0.067), (317, 5.849, 11790.629), (284, 1.899, 796.298),
        (271, 0.315, 10977.079), (243, 0.345, 5486.778), (206, 4.806, 2544.314),
        (205, 1.869, 5573.143), (202, 2.458, 6069.777), (156, 0.833, 213.299),
        (132, 3.411, 2942.463), (126, 1.083, 20.775), (115, 0.645, 0.980),
        (103, 0.636, 4694.003), (102, 0.976, 15720.839), (102, 4.267, 7.114),
        (99, 6.21, 2146.17), (98, 0.68, 155.42), (86, 5.98, 161000.69),
        (85, 1.30, 6275.96), (85, 3.67, 71430.70), (80, 1.81, 17260.15),
        (79, 3.04, 12036.46), (75, 1.76, 5088.63), (74, 3.50, 3154.69),
        (74, 4.68, 801.82), (70, 0.83, 9437.76), (62, 3.98, 8827.39),
        (61, 1.82, 7084.90), (57, 2.78, 6286.60), (56, 4.39, 14143.50),
        (56, 3.47, 6279.55), (52, 0.19, 12139.55), (52, 1.33, 1748.02),
        (51, 0.28, 5856.48), (49, 0.49, 1194.45), (41, 5.37, 8429.24),
        (41, 2.40, 19651.05), (39, 6.17, 10447.39), (37, 6.04, 10213.29),
        (37, 2.57, 1059.38), (36, 1.71, 2352.87), (36, 1.78, 6812.77),
        (33, 0.59, 17789.85), (30, 0.44, 83996.85), (30, 2.74, 1349.87),
        (25, 3.16, 4690.48),
    ]

    private static let vsopL1: [(Double, Double, Double)] = [
        (628331966747, 0, 0), (206059, 2.678235, 6283.075850), (4303, 2.6351, 12566.1517),
        (425, 1.590, 3.523), (119, 5.796, 26.298), (109, 2.966, 1577.344),
        (93, 2.59, 18849.23), (72, 1.14, 529.69), (68, 1.87, 398.15),
        (67, 4.41, 5507.55), (59, 2.89, 5223.69), (56, 2.17, 155.42),
        (45, 0.40, 796.30), (36, 0.47, 775.52), (29, 2.65, 7.11),
        (21, 5.34, 0.98), (19, 1.85, 5486.78), (19, 4.97, 213.30),
        (17, 2.99, 6275.96), (16, 0.03, 2544.31), (16, 1.43, 2146.17),
        (15, 1.21, 10977.08), (12, 2.83, 1748.02), (12, 3.26, 5088.63),
        (12, 5.27, 1194.45), (12, 2.08, 4694.00),
    ]

    private static let vsopL2: [(Double, Double, Double)] = [
        (52919, 0, 0), (8720, 1.0721, 6283.0758), (309, 0.867, 12566.152),
        (27, 0.05, 3.52), (16, 5.19, 26.30), (16, 3.68, 155.42),
        (10, 0.76, 18849.23), (9, 2.06, 77713.77), (7, 0.83, 775.52),
        (5, 4.66, 1577.34), (4, 1.03, 7.11), (4, 3.44, 5573.14),
        (3, 5.14, 796.30), (3, 6.05, 5507.55), (3, 1.19, 242.73),
        (3, 6.12, 529.69), (3, 0.31, 398.15), (3, 2.28, 553.57),
        (2, 4.38, 5223.69), (2, 3.75, 0.98),
    ]

    private static let vsopL3: [(Double, Double, Double)] = [
        (289, 5.844, 6283.076), (35, 0, 0), (17, 5.49, 12566.15),
        (3, 5.20, 155.42), (1, 4.72, 3.52), (1, 5.30, 18849.23),
        (1, 5.97, 242.73),
    ]

    private static let vsopL4: [(Double, Double, Double)] = [
        (114, 3.142, 0), (8, 4.13, 6283.08), (1, 3.84, 12566.15),
    ]

    private static let vsopL5: [(Double, Double, Double)] = [(1, 3.14, 0)]

    private static func sumVsop(_ terms: [(Double, Double, Double)], tau: Double) -> Double {
        var total = 0.0
        for (a, b, c) in terms {
            total += a * cos(b + c * tau)
        }
        return total
    }

    private static func deltaTSeconds(year: Double) -> Double {
        if year >= 2005 && year <= 2050 {
            let t = year - 2000.0
            return 62.92 + 0.32217 * t + 0.005589 * t * t
        }
        if year >= 1986 && year < 2005 {
            let t = year - 2000.0
            let t2 = t * t
            let t3 = t2 * t
            let t4 = t3 * t
            let t5 = t4 * t
            return 63.86 + 0.3345 * t - 0.060374 * t2 + 0.0017275 * t3 + 0.000651814 * t4 + 0.00002373599 * t5
        }
        if year >= 1961 && year < 1986 {
            let t = year - 1975.0
            return 45.45 + 1.067 * t - (t * t) / 260.0 - (t * t * t) / 718.0
        }
        if year >= 1941 && year < 1961 {
            let t = year - 1950.0
            return 29.07 + 0.407 * t - (t * t) / 233.0 + (t * t * t) / 2547.0
        }
        if year >= 1920 && year < 1941 {
            let t = year - 1920.0
            return 21.20 + 0.84493 * t - 0.076100 * t * t + 0.0020936 * t * t * t
        }
        if year >= 1900 && year < 1920 {
            let t = year - 1900.0
            let t2 = t * t
            return -2.79 + 1.494119 * t - 0.0598939 * t2 + 0.0061966 * t2 * t - 0.000197 * t2 * t2
        }
        let u = (year - 1820.0) / 100.0
        return -20.0 + 32.0 * u * u
    }

    public static func parseDayKeyParts(_ dayKey: String) -> (year: Int, month: Int, day: Int)? {
        guard LiveDayOrganizer.isValidDayKey(dayKey) else { return nil }
        let parts = dayKey.split(separator: "-")
        guard parts.count == 3,
              let y = Int(parts[0]),
              let m = Int(parts[1]),
              let d = Int(parts[2])
        else { return nil }
        return (y, m, d)
    }

    public static func parseDayKeyUTCNoon(_ dayKey: String) -> Date? {
        guard let p = parseDayKeyParts(dayKey) else { return nil }
        var comps = DateComponents()
        comps.calendar = Calendar(identifier: .gregorian)
        comps.timeZone = TimeZone(secondsFromGMT: 0)
        comps.year = p.year
        comps.month = p.month
        comps.day = p.day
        comps.hour = 12
        return comps.date
    }

    /// High-precision apparent solar ecliptic longitude in [0, 360) degrees via VSOP87D + Delta-T + nutation + aberration.
    public static func solarApparentLongitude(unixSeconds: Double) -> Double {
        let yearApprox = 1970.0 + unixSeconds / 31_557_600.0
        let dt = deltaTSeconds(year: yearApprox)
        let jde = (unixSeconds + dt) / 86_400.0 + 2_440_587.5
        let tau = (jde - 2_451_545.0) / 365_250.0
        let t = tau * 10.0

        let lRad = (
            sumVsop(vsopL0, tau: tau)
                + tau * (
                    sumVsop(vsopL1, tau: tau)
                        + tau * (
                            sumVsop(vsopL2, tau: tau)
                                + tau * (
                                    sumVsop(vsopL3, tau: tau)
                                        + tau * (
                                            sumVsop(vsopL4, tau: tau)
                                                + tau * sumVsop(vsopL5, tau: tau)
                                        )
                                )
                        )
                )
        ) / 1e8

        let sunGeoLon = normalizeDegrees(lRad * 180.0 / .pi + 180.0)
        let dFk5 = -0.09033 / 3600.0

        let omega = (125.04452 - 1934.136261 * t) * .pi / 180.0
        let lSun = (280.4665 + 36000.7698 * t) * .pi / 180.0
        let lMoon = (218.3165 + 481267.8813 * t) * .pi / 180.0
        let dPsi = (
            -17.20 * sin(omega)
                - 1.32 * sin(2.0 * lSun)
                - 0.23 * sin(2.0 * lMoon)
                + 0.21 * sin(2.0 * omega)
        ) / 3600.0

        let mRad = (357.52911 + 35999.05029 * t) * .pi / 180.0
        let earthRadius = 1.00014 - 0.01671 * cos(mRad) - 0.00014 * cos(2.0 * mRad)
        let aberration = -(20.4898 / earthRadius) / 3600.0

        return normalizeDegrees(sunGeoLon + dFk5 + dPsi + aberration)
    }

    /// Exact Chinese 24 solar term (二十四节气) falling on `dayKey` in UTC+8 (Beijing civil date).
    public static func computeSolarTerm(dayKey: String) -> String? {
        guard let p = parseDayKeyParts(dayKey) else { return nil }
        var comps = DateComponents()
        comps.calendar = Calendar(identifier: .gregorian)
        comps.timeZone = TimeZone(secondsFromGMT: 8 * 3600)
        comps.year = p.year
        comps.month = p.month
        comps.day = p.day
        comps.hour = 0
        comps.minute = 0
        comps.second = 0
        guard let startOfDay = comps.date else { return nil }
        let startTs = startOfDay.timeIntervalSince1970
        let endTs = startTs + 86_400.0

        let lonStart = solarApparentLongitude(unixSeconds: startTs)
        let lonEnd = solarApparentLongitude(unixSeconds: endTs)
        let sectorStart = Int(floor(lonStart / 15.0)) % 24
        let sectorEnd = Int(floor(lonEnd / 15.0)) % 24
        guard sectorStart != sectorEnd else { return nil }
        return solarTermsBySector[sectorEnd]
    }

    /// Deterministic weekday, Chinese lunar date, 24 solar term, and traditional/Gregorian festivals.
    public static func computeCalendarContext(dayKey: String) -> DayCalendarContext {
        guard let p = parseDayKeyParts(dayKey) else {
            return DayCalendarContext(
                weekday: "",
                lunarDate: "",
                lunarMonth: 1,
                lunarDay: 1,
                isLeapMonth: false,
                solarTerm: nil,
                festivals: []
            )
        }
        let cnTz = TimeZone(secondsFromGMT: 8 * 3600)!
        var greg = Calendar(identifier: .gregorian)
        greg.timeZone = cnTz
        var comps = DateComponents()
        comps.year = p.year
        comps.month = p.month
        comps.day = p.day
        comps.hour = 12
        let noonDate = greg.date(from: comps) ?? Date()

        let weekdayIdx = max(0, min(6, greg.component(.weekday, from: noonDate) - 1))
        let weekday = weekdayLabels[weekdayIdx]

        var lunarCal = Calendar(identifier: .chinese)
        lunarCal.timeZone = cnTz
        let lunarComps = lunarCal.dateComponents([.month, .day, .isLeapMonth], from: noonDate)
        let lMonth = max(1, min(12, lunarComps.month ?? 1))
        let lDay = max(1, min(30, lunarComps.day ?? 1))
        let isLeap = lunarComps.isLeapMonth ?? false
        let monthStr = (isLeap ? "闰" : "") + lunarMonthNames[lMonth - 1]
        let dayStr = lunarDayNames[lDay - 1]
        let lunarDate = "\(monthStr)\(dayStr)"

        let solarTerm = computeSolarTerm(dayKey: dayKey)

        var festivals: [String] = []
        if !isLeap {
            switch (lMonth, lDay) {
            case (1, 1): festivals.append("春节")
            case (1, 15): festivals.append("元宵节")
            case (2, 2): festivals.append("龙抬头")
            case (5, 5): festivals.append("端午节")
            case (7, 7): festivals.append("七夕")
            case (7, 15): festivals.append("中元节")
            case (8, 15): festivals.append("中秋节")
            case (9, 9): festivals.append("重阳节")
            case (12, 8): festivals.append("腊八节")
            default: break
            }
            if let tomorrow = greg.date(byAdding: .day, value: 1, to: noonDate) {
                let tComps = lunarCal.dateComponents([.month, .day, .isLeapMonth], from: tomorrow)
                if tComps.month == 1 && tComps.day == 1 && (tComps.isLeapMonth ?? false) == false {
                    festivals.append("除夕")
                }
            }
        }
        if solarTerm == "清明" {
            festivals.append("清明节")
        }

        switch (p.month, p.day) {
        case (1, 1): festivals.append("元旦")
        case (2, 14): festivals.append("情人节")
        case (5, 1): festivals.append("劳动节")
        case (6, 1): festivals.append("儿童节")
        case (10, 1): festivals.append("国庆节")
        case (12, 25): festivals.append("圣诞节")
        default: break
        }

        return DayCalendarContext(
            weekday: weekday,
            lunarDate: lunarDate,
            lunarMonth: lMonth,
            lunarDay: lDay,
            isLeapMonth: isLeap,
            solarTerm: solarTerm,
            festivals: festivals
        )
    }

    /// Deterministic offline NOAA sunrise/sunset calculation (accurate to ~1-2 minutes).
    /// When `timeZone` is provided, resolves DST offsets independently at the exact sunrise and
    /// sunset instants so DST transition days (e.g. US spring-forward) stay exact (P2-4).
    public static func computeNoaaSolarTimes(
        dayKey: String,
        lat: Double,
        lng: Double,
        tzOffsetSec: Int,
        timeZone: TimeZone? = nil
    ) -> DaySolarInfo? {
        guard let p = parseDayKeyParts(dayKey),
              lat.isFinite, lng.isFinite, abs(lat) <= 89.9, abs(lng) <= 180
        else { return nil }

        var comps = DateComponents()
        comps.calendar = Calendar(identifier: .gregorian)
        comps.timeZone = TimeZone(secondsFromGMT: 0)
        comps.year = p.year
        comps.month = p.month
        comps.day = p.day
        comps.hour = 0
        guard let utcMidnight = comps.date else { return nil }
        let utcMidnightTs = utcMidnight.timeIntervalSince1970

        let noonTzSec: Int
        if let timeZone {
            // Evaluate midday offset using longitude-approximated local noon so morning/night DST
            // transitions at 02:00 never skew the reference solar noon!
            let approxLocalNoonTs = utcMidnightTs + 43_200.0 - (lng / 15.0) * 3600.0
            noonTzSec = timeZone.secondsFromGMT(for: Date(timeIntervalSince1970: approxLocalNoonTs))
        } else {
            noonTzSec = tzOffsetSec
        }

        let tzHours = Double(noonTzSec) / 3600.0
        let jdNoon = utcMidnightTs / 86_400.0 + 2_440_587.5 + 0.5 - tzHours / 24.0
        let t = (jdNoon - 2_451_545.0) / 36_525.0

        let l0Deg = normalizeDegrees(280.46646 + t * (36_000.76983 + 0.0003032 * t))
        let mDeg = normalizeDegrees(357.52911 + t * (35_999.05029 - 0.0001537 * t))
        let e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t)
        let l0Rad = l0Deg * .pi / 180.0
        let mRad = mDeg * .pi / 180.0

        let c = (1.914602 - t * (0.004817 + 0.000014 * t)) * sin(mRad)
            + (0.019993 - 0.000101 * t) * sin(2.0 * mRad)
            + 0.000289 * sin(3.0 * mRad)
        let trueLong = l0Deg + c
        let omegaRad = (125.04 - 1934.136 * t) * .pi / 180.0
        let appLongRad = (trueLong - 0.00569 - 0.00478 * sin(omegaRad)) * .pi / 180.0

        let meanObliqDeg = 23.0 + (26.0 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60.0) / 60.0
        let obliqCorrRad = (meanObliqDeg + 0.00256 * cos(omegaRad)) * .pi / 180.0

        let sinDecl = sin(obliqCorrRad) * sin(appLongRad)
        let decl = asin(max(-1.0, min(1.0, sinDecl)))

        let tanHalf = tan(obliqCorrRad / 2.0)
        let y = tanHalf * tanHalf
        let eotRad = y * sin(2.0 * l0Rad)
            - 2.0 * e * sin(mRad)
            + 4.0 * e * y * sin(mRad) * cos(2.0 * l0Rad)
            - 0.5 * y * y * sin(4.0 * l0Rad)
            - 1.25 * e * e * sin(2.0 * mRad)
        let eotMin = 4.0 * eotRad * 180.0 / .pi

        let latRad = lat * .pi / 180.0
        let zenithRad = 90.833 * .pi / 180.0
        let cosH = (cos(zenithRad) / (cos(latRad) * cos(decl))) - tan(latRad) * tan(decl)
        guard cosH >= -1.0, cosH <= 1.0 else {
            return nil
        }
        let haDeg = acos(cosH) * 180.0 / .pi

        // Compute UTC minutes from 00:00 UTC of `dayKey` first, then convert each event to its
        // exact event-time local timezone offset!
        let solarNoonUtcMin = 720.0 - 4.0 * lng - eotMin
        let sunriseUtcMin = solarNoonUtcMin - 4.0 * haDeg
        let sunsetUtcMin = solarNoonUtcMin + 4.0 * haDeg
        let daylight = max(0, Int((sunsetUtcMin - sunriseUtcMin).rounded()))

        let sunriseOffsetSec: Int
        let sunsetOffsetSec: Int
        if let timeZone {
            sunriseOffsetSec = timeZone.secondsFromGMT(for: Date(timeIntervalSince1970: utcMidnightTs + sunriseUtcMin * 60.0))
            sunsetOffsetSec = timeZone.secondsFromGMT(for: Date(timeIntervalSince1970: utcMidnightTs + sunsetUtcMin * 60.0))
        } else {
            sunriseOffsetSec = tzOffsetSec
            sunsetOffsetSec = tzOffsetSec
        }

        let sunriseLocalMin = sunriseUtcMin + Double(sunriseOffsetSec) / 60.0
        let sunsetLocalMin = sunsetUtcMin + Double(sunsetOffsetSec) / 60.0

        return DaySolarInfo(
            sunrise: formatMinutesHM(sunriseLocalMin),
            sunset: formatMinutesHM(sunsetLocalMin),
            daylightMinutes: daylight,
            source: "noaa"
        )
    }

    public static func parseOpenMeteoDailyResponse(_ data: Data) -> WeatherLookupResult? {
        guard let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let daily = root["daily"] as? [String: Any],
              let codes = daily["weather_code"] as? [Any],
              let maxArr = daily["temperature_2m_max"] as? [Any],
              let minArr = daily["temperature_2m_min"] as? [Any],
              let codeNum = codes.first as? NSNumber,
              let maxNum = maxArr.first as? NSNumber,
              let minNum = minArr.first as? NSNumber
        else {
            return nil
        }
        let code = codeNum.intValue
        let (condition, iconKey) = describeWmoWeatherCode(code)
        let precipArr = daily["precipitation_sum"] as? [Any]
        let precip = (precipArr?.first as? NSNumber)?.doubleValue
        let sunriseRaw = (daily["sunrise"] as? [String])?.first
        let sunsetRaw = (daily["sunset"] as? [String])?.first
        let utcOffset = (root["utc_offset_seconds"] as? NSNumber)?.intValue
        let tzId = (root["timezone"] as? String).flatMap { $0.isEmpty ? nil : $0 }

        return WeatherLookupResult(
            weather: DayWeatherInfo(
                weatherCode: code,
                condition: condition,
                iconKey: iconKey,
                tempMinC: (minNum.doubleValue * 10.0).rounded() / 10.0,
                tempMaxC: (maxNum.doubleValue * 10.0).rounded() / 10.0,
                precipitationMm: precip.map { ($0 * 10.0).rounded() / 10.0 }
            ),
            sunrise: extractIsoTimeHM(sunriseRaw),
            sunset: extractIsoTimeHM(sunsetRaw),
            utcOffsetSeconds: utcOffset,
            timeZoneIdentifier: tzId
        )
    }

    public static func describeWmoWeatherCode(_ code: Int) -> (condition: String, iconKey: String) {
        switch code {
        case 0: return ("晴", "sun")
        case 1: return ("大部晴朗", "sun")
        case 2: return ("多云", "cloud-sun")
        case 3: return ("阴", "cloud")
        case 45, 48: return ("雾", "fog")
        case 51, 53, 55: return ("毛毛雨", "drizzle")
        case 56, 57: return ("冻毛毛雨", "drizzle")
        case 61: return ("小雨", "rain")
        case 63: return ("中雨", "rain")
        case 65: return ("大雨", "rain")
        case 66, 67: return ("冻雨", "rain")
        case 71: return ("小雪", "snow")
        case 73: return ("中雪", "snow")
        case 75, 77: return ("大雪", "snow")
        case 80, 81: return ("阵雨", "rain")
        case 82: return ("强阵雨", "rain")
        case 85, 86: return ("阵雪", "snow")
        case 95: return ("雷阵雨", "storm")
        case 96, 99: return ("强雷阵雨", "storm")
        default: return ("多云", "cloud")
        }
    }

    public static func haversineMeters(lat1: Double, lng1: Double, lat2: Double, lng2: Double) -> Double {
        let r = 6_371_000.0
        let dLat = (lat2 - lat1) * .pi / 180.0
        let dLng = (lng2 - lng1) * .pi / 180.0
        let a = sin(dLat / 2.0) * sin(dLat / 2.0)
            + cos(lat1 * .pi / 180.0) * cos(lat2 * .pi / 180.0) * sin(dLng / 2.0) * sin(dLng / 2.0)
        return 2.0 * r * atan2(sqrt(a), sqrt(max(0.0, 1.0 - a)))
    }

    /// Antimeridian-safe 3D unit-vector spherical centroid (handles ±180° crossings accurately).
    public static func sphericalCentroid(_ coords: [(lat: Double, lng: Double)]) -> (lat: Double, lng: Double) {
        guard !coords.isEmpty else { return (0, 0) }
        if coords.count == 1 { return coords[0] }
        var x = 0.0
        var y = 0.0
        var z = 0.0
        for c in coords {
            let latRad = c.lat * .pi / 180.0
            let lngRad = c.lng * .pi / 180.0
            let cosLat = cos(latRad)
            x += cosLat * cos(lngRad)
            y += cosLat * sin(lngRad)
            z += sin(latRad)
        }
        let hyp = sqrt(x * x + y * y)
        if hyp < 1e-12 && abs(z) < 1e-12 {
            return coords[0]
        }
        let latDeg = atan2(z, hyp) * 180.0 / .pi
        let lngDeg = atan2(y, x) * 180.0 / .pi
        return (latDeg, lngDeg)
    }

    public static func formatTimeHMS(unixTs: Double, tzOffsetSec: Int) -> String {
        let shifted = Date(timeIntervalSince1970: unixTs + Double(tzOffsetSec))
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        let c = cal.dateComponents([.hour, .minute, .second], from: shifted)
        return String(format: "%02d:%02d:%02d", c.hour ?? 0, c.minute ?? 0, c.second ?? 0)
    }

    public static func formatTimeHM(unixTs: Double, tzOffsetSec: Int) -> String {
        let shifted = Date(timeIntervalSince1970: unixTs + Double(tzOffsetSec))
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        let c = cal.dateComponents([.hour, .minute], from: shifted)
        return String(format: "%02d:%02d", c.hour ?? 0, c.minute ?? 0)
    }

    public static func daylightMinutesBetween(sunrise: String, sunset: String) -> Int? {
        guard let sr = parseHM(sunrise), let ss = parseHM(sunset), ss >= sr else { return nil }
        return ss - sr
    }

    private static func parseHM(_ hm: String) -> Int? {
        let parts = hm.split(separator: ":")
        guard parts.count == 2, let h = Int(parts[0]), let m = Int(parts[1]) else { return nil }
        return h * 60 + m
    }

    private static func extractIsoTimeHM(_ iso: String?) -> String? {
        guard let iso, let tIdx = iso.firstIndex(of: "T") else { return nil }
        let afterT = iso[iso.index(after: tIdx)...]
        guard afterT.count >= 5 else { return nil }
        let hm = String(afterT.prefix(5))
        return parseHM(hm) != nil ? hm : nil
    }

    private static func normalizeDegrees(_ value: Double) -> Double {
        let mod = value.truncatingRemainder(dividingBy: 360.0)
        return mod < 0 ? mod + 360.0 : mod
    }

    private static func formatMinutesHM(_ minutes: Double) -> String {
        let wrapped = Int(minutes.rounded())
        let normalized = ((wrapped % 1440) + 1440) % 1440
        return String(format: "%02d:%02d", normalized / 60, normalized % 60)
    }
}

/// Orchestrates antimeridian-safe city/district GPS clustering (2km radius, up to 24 zones/day),
/// budget-bounded deduplicated reverse geocoding, unified location-timezone solar/lunar/solar-term
/// enrichment, and best-effort Open-Meteo weather.
public final class DayContextEnricher: Sendable {
    private static let stopClusterRadiusMeters: Double = 2_000.0
    private static let maxGeocodeLookupsPerDay = 24

    private let geocoder: ReverseGeocoderPort
    private let weatherProvider: WeatherProviderPort
    private let totalGeocodeBudgetSec: Double

    public init(
        geocoder: ReverseGeocoderPort = LiveReverseGeocoder(),
        weatherProvider: WeatherProviderPort = LiveOpenMeteoWeatherProvider(),
        totalGeocodeBudgetSec: Double = 8.0
    ) {
        self.geocoder = geocoder
        self.weatherProvider = weatherProvider
        self.totalGeocodeBudgetSec = max(0.05, totalGeocodeBudgetSec)
    }

    public func enrich(dayKey: String, assets: [PhotoAssetRecord]) async -> DayContextInfo {
        let sorted = assets.sorted { lhs, rhs in
            if lhs.creationTs != rhs.creationTs { return lhs.creationTs < rhs.creationTs }
            return lhs.localId < rhs.localId
        }
        let fallbackTzOffsetSec = sorted.first?.captureTzOffset ?? TimeZone.autoupdatingCurrent.secondsFromGMT()
        let calendar = DayContextMath.computeCalendarContext(dayKey: dayKey)

        let gpsAssets = sorted.filter { a in
            guard let lat = a.lat, let lng = a.lng else { return false }
            return lat.isFinite && lng.isFinite && abs(lat) <= 90 && abs(lng) <= 180
                && !(abs(lat) < 0.0001 && abs(lng) < 0.0001)
        }

        guard !gpsAssets.isEmpty else {
            return DayContextInfo(
                dayKey: dayKey,
                timezoneOffsetSec: fallbackTzOffsetSec,
                gpsPhotoCount: 0,
                primaryLat: nil,
                primaryLng: nil,
                placeSummary: nil,
                places: [],
                photoPlaces: [:],
                calendar: calendar,
                solar: nil,
                weather: nil
            )
        }

        // 1. Cluster consecutive GPS photos within 250m using O(1) incremental 3D unit-vector sums (P3-1).
        struct RawStop {
            var photoIds: [String]
            var xSum: Double
            var ySum: Double
            var zSum: Double
            var firstLat: Double
            var firstLng: Double
            var firstTs: Double
            var lastTs: Double
            var fallbackTzOffsetSec: Int

            init(photoId: String, lat: Double, lng: Double, ts: Double, fallbackTzOffsetSec: Int) {
                let latRad = lat * .pi / 180.0
                let lngRad = lng * .pi / 180.0
                let cosLat = cos(latRad)
                self.photoIds = [photoId]
                self.xSum = cosLat * cos(lngRad)
                self.ySum = cosLat * sin(lngRad)
                self.zSum = sin(latRad)
                self.firstLat = lat
                self.firstLng = lng
                self.firstTs = ts
                self.lastTs = ts
                self.fallbackTzOffsetSec = fallbackTzOffsetSec
            }

            mutating func append(photoId: String, lat: Double, lng: Double, ts: Double) {
                let latRad = lat * .pi / 180.0
                let lngRad = lng * .pi / 180.0
                let cosLat = cos(latRad)
                photoIds.append(photoId)
                xSum += cosLat * cos(lngRad)
                ySum += cosLat * sin(lngRad)
                zSum += sin(latRad)
                if ts > lastTs { lastTs = ts }
            }

            var centroid: (lat: Double, lng: Double) {
                let hyp = sqrt(xSum * xSum + ySum * ySum)
                if hyp < 1e-12 && abs(zSum) < 1e-12 {
                    return (firstLat, firstLng)
                }
                return (atan2(zSum, hyp) * 180.0 / .pi, atan2(ySum, xSum) * 180.0 / .pi)
            }
        }

        let monotonicStart = ContinuousClock.now
        let totalBudget = Duration.seconds(totalGeocodeBudgetSec)

        func remainingBudgetSeconds() -> Double {
            let elapsed = ContinuousClock.now - monotonicStart
            let rem = totalBudget - elapsed
            let (s, atto) = rem.components
            return Double(s) + Double(atto) / 1e18
        }

        var rawStops: [RawStop] = []
        for asset in gpsAssets {
            if Task.isCancelled { break }
            let lat = asset.lat!
            let lng = asset.lng!
            if !rawStops.isEmpty {
                let lastIdx = rawStops.count - 1
                let c = rawStops[lastIdx].centroid
                if DayContextMath.haversineMeters(lat1: c.lat, lng1: c.lng, lat2: lat, lng2: lng) <= Self.stopClusterRadiusMeters {
                    rawStops[lastIdx].append(photoId: asset.localId, lat: lat, lng: lng, ts: asset.creationTs)
                    continue
                }
            }
            rawStops.append(RawStop(
                photoId: asset.localId,
                lat: lat,
                lng: lng,
                ts: asset.creationTs,
                fallbackTzOffsetSec: asset.captureTzOffset
            ))
        }

        guard !rawStops.isEmpty else {
            return DayContextInfo(
                dayKey: dayKey,
                timezoneOffsetSec: fallbackTzOffsetSec,
                gpsPhotoCount: gpsAssets.count,
                primaryLat: nil,
                primaryLng: nil,
                placeSummary: nil,
                places: [],
                photoPlaces: [:],
                photoTimeZones: [:],
                calendar: calendar,
                solar: nil,
                weather: nil
            )
        }

        // 2. Deduplicate spatially overlapping stops (e.g. return visit later in the day).
        var uniqueSpotCoords: [(lat: Double, lng: Double)] = []
        var stopToSpotIndex: [Int] = []
        for stop in rawStops {
            let c = stop.centroid
            if let existingIdx = uniqueSpotCoords.firstIndex(where: { spot in
                DayContextMath.haversineMeters(
                    lat1: spot.lat,
                    lng1: spot.lng,
                    lat2: c.lat,
                    lng2: c.lng
                ) <= Self.stopClusterRadiusMeters
            }) {
                stopToSpotIndex.append(existingIdx)
            } else {
                stopToSpotIndex.append(uniqueSpotCoords.count)
                uniqueSpotCoords.append(c)
            }
        }

        let primaryStopIdx = rawStops.indices.max { lhs, rhs in
            let l = rawStops[lhs]
            let r = rawStops[rhs]
            if l.photoIds.count != r.photoIds.count {
                return l.photoIds.count < r.photoIds.count
            }
            return l.firstTs > r.firstTs
        }!
        let primaryStop = rawStops[primaryStopIdx]
        let primaryCentroid = primaryStop.centroid
        let primaryLat = primaryCentroid.lat
        let primaryLng = primaryCentroid.lng

        // 3. Run historical weather lookup & reverse geocoding under ONE unified monotonic deadline (P3-3).
        let weatherStore = CompletedWeatherBox()
        let weatherTask = Task { [weatherProvider] in
            let res = await weatherProvider.fetchWeather(
                dayKey: dayKey,
                lat: primaryLat,
                lng: primaryLng
            )
            weatherStore.store(res)
            return res
        }
        defer { weatherTask.cancel() }

        let spotPhotoCounts: [Int: Int] = stopToSpotIndex.enumerated().reduce(into: [:]) { acc, pair in
            acc[pair.element, default: 0] += rawStops[pair.offset].photoIds.count
        }
        let spotsToResolve = Array(
            (0..<uniqueSpotCoords.count)
                .sorted { lhs, rhs in
                    let lc = spotPhotoCounts[lhs, default: 0]
                    let rc = spotPhotoCounts[rhs, default: 0]
                    if lc != rc { return lc > rc }
                    return lhs < rhs
                }
                .prefix(Self.maxGeocodeLookupsPerDay)
        )

        var resolvedBySpot: [Int: ResolvedPlacemark] = [:]
        for spotIdx in spotsToResolve {
            let remaining = remainingBudgetSeconds()
            if Task.isCancelled || remaining <= 0 {
                break
            }
            let coord = uniqueSpotCoords[spotIdx]
            if let pm = await Self.awaitWithDeadline(seconds: remaining, operation: { [geocoder] in
                await geocoder.reverseGeocode(lat: coord.lat, lng: coord.lng)
            }) {
                resolvedBySpot[spotIdx] = pm
            }
        }

        let weatherRemaining = remainingBudgetSeconds()
        let weatherRes: WeatherLookupResult?
        if let alreadyReady = weatherStore.read() {
            weatherRes = alreadyReady
        } else if Task.isCancelled || weatherRemaining <= 0 {
            weatherTask.cancel()
            weatherRes = nil
        } else {
            weatherRes = await Self.awaitWithDeadline(seconds: weatherRemaining, operation: {
                await weatherTask.value
            }) ?? weatherStore.read()
        }

        // 4. Unify location timezone across NOAA, Open-Meteo, per-stop & per-photo timestamps (travel + DST safe).
        let primarySpotIdx = stopToSpotIndex[primaryStopIdx]
        let primaryTimeZone: TimeZone? = resolvedBySpot[primarySpotIdx]?.timeZoneIdentifier.flatMap { TimeZone(identifier: $0) }
            ?? weatherRes?.timeZoneIdentifier.flatMap { TimeZone(identifier: $0) }
        let primaryOffsetSec: Int
        if let tz = primaryTimeZone {
            primaryOffsetSec = tz.secondsFromGMT(for: Date(timeIntervalSince1970: primaryStop.firstTs))
        } else if let apiOffset = weatherRes?.utcOffsetSeconds {
            primaryOffsetSec = apiOffset
        } else {
            primaryOffsetSec = primaryStop.fallbackTzOffsetSec
        }

        // 5. Build ordered city/district stops (each carrying its own DST-accurate tzOffsetSec),
        // photoPlaces, and photoTimeZones.
        let assetById = Dictionary(uniqueKeysWithValues: sorted.map { ($0.localId, $0) })
        var distinctCities: [String] = []
        var seenCities: Set<String> = []
        for idx in rawStops.indices {
            if let city = resolvedBySpot[stopToSpotIndex[idx]]?.cityLabel, seenCities.insert(city).inserted {
                distinctCities.append(city)
            }
        }
        let isMultiCityDay = distinctCities.count > 1

        var places: [DayPlaceStop] = []
        var photoPlaces: [String: String] = [:]
        var photoTimeZones: [String: Int] = [:]

        for (idx, stop) in rawStops.enumerated() {
            let spotIdx = stopToSpotIndex[idx]
            let pm = resolvedBySpot[spotIdx]
            let centroid = stop.centroid
            let fallbackCoord = Self.formatCoordLabel(lat: centroid.lat, lng: centroid.lng)
            let stopLabel = pm?.conciseStopLabel ?? fallbackCoord
            let tileLabel = (isMultiCityDay ? pm?.conciseStopLabel : pm?.shortTileLabel) ?? fallbackCoord

            let stopTz = pm?.timeZoneIdentifier.flatMap { TimeZone(identifier: $0) } ?? primaryTimeZone
            let stopTzOffsetSec = stopTz?.secondsFromGMT(for: Date(timeIntervalSince1970: stop.firstTs))
                ?? primaryOffsetSec

            if let last = places.last, last.label == stopLabel {
                places[places.count - 1] = DayPlaceStop(
                    id: last.id,
                    label: last.label,
                    locality: last.locality ?? pm?.cityLabel,
                    subLocality: last.subLocality ?? pm?.districtLabel,
                    areaOfInterest: nil,
                    lat: last.lat,
                    lng: last.lng,
                    firstTs: min(last.firstTs, stop.firstTs),
                    lastTs: max(last.lastTs, stop.lastTs),
                    tzOffsetSec: last.tzOffsetSec,
                    photoIds: last.photoIds + stop.photoIds
                )
            } else {
                places.append(DayPlaceStop(
                    id: "stop-\(places.count + 1)",
                    label: stopLabel,
                    locality: pm?.cityLabel,
                    subLocality: pm?.districtLabel,
                    areaOfInterest: nil,
                    lat: centroid.lat,
                    lng: centroid.lng,
                    firstTs: stop.firstTs,
                    lastTs: stop.lastTs,
                    tzOffsetSec: stopTzOffsetSec,
                    photoIds: stop.photoIds
                ))
            }

            for pid in stop.photoIds {
                photoPlaces[pid] = tileLabel
                if let ts = assetById[pid]?.creationTs, let stopTz {
                    photoTimeZones[pid] = stopTz.secondsFromGMT(for: Date(timeIntervalSince1970: ts))
                } else {
                    photoTimeZones[pid] = stopTzOffsetSec
                }
            }
        }
        // Populate resolved primary timezone for non-GPS photos on the same day so tile times match stops.
        for asset in sorted where photoTimeZones[asset.localId] == nil {
            if let primaryTimeZone {
                photoTimeZones[asset.localId] = primaryTimeZone.secondsFromGMT(for: Date(timeIntervalSince1970: asset.creationTs))
            } else {
                photoTimeZones[asset.localId] = primaryOffsetSec
            }
        }

        let placeSummary = Self.buildPlaceSummary(places: places, distinctCities: distinctCities)

        // 6. Solar times: pass `primaryTimeZone` so NOAA evaluates event-time DST offsets independently (P2-4).
        let noaaSolar = DayContextMath.computeNoaaSolarTimes(
            dayKey: dayKey,
            lat: primaryLat,
            lng: primaryLng,
            tzOffsetSec: primaryOffsetSec,
            timeZone: primaryTimeZone
        )
        let solar: DaySolarInfo?
        if let sr = weatherRes?.sunrise,
           let ss = weatherRes?.sunset,
           let mins = DayContextMath.daylightMinutesBetween(sunrise: sr, sunset: ss)
        {
            solar = DaySolarInfo(sunrise: sr, sunset: ss, daylightMinutes: mins, source: "open-meteo")
        } else {
            solar = noaaSolar
        }

        return DayContextInfo(
            dayKey: dayKey,
            timezoneOffsetSec: primaryOffsetSec,
            gpsPhotoCount: gpsAssets.count,
            primaryLat: primaryLat,
            primaryLng: primaryLng,
            placeSummary: placeSummary,
            places: places,
            photoPlaces: photoPlaces,
            photoTimeZones: photoTimeZones,
            calendar: calendar,
            solar: solar,
            weather: weatherRes?.weather
        )
    }

    private static func buildPlaceSummary(places: [DayPlaceStop], distinctCities: [String]) -> String? {
        guard !places.isEmpty else { return nil }
        if distinctCities.count == 1, let city = distinctCities.first {
            // Factor shared city prefix once: "北京市 · 朝阳区 → 海淀区" (or "北京市 · 大兴区").
            var districts: [String] = []
            var seen: Set<String> = []
            let prefix = "\(city) · "
            for stop in places {
                let short = stop.label.hasPrefix(prefix)
                    ? String(stop.label.dropFirst(prefix.count))
                    : (stop.subLocality ?? stop.label)
                if !short.isEmpty && short != city && seen.insert(short).inserted {
                    districts.append(short)
                }
            }
            if !districts.isEmpty {
                return "\(city) · \(districts.prefix(6).joined(separator: " → "))"
            }
            return city
        }
        var orderedUniqueLabels: [String] = []
        var seen: Set<String> = []
        for stop in places {
            if seen.insert(stop.label).inserted {
                orderedUniqueLabels.append(stop.label)
            }
        }
        return orderedUniqueLabels.prefix(6).joined(separator: " → ")
    }

    private static func formatCoordLabel(lat: Double, lng: Double) -> String {
        let ns = lat >= 0 ? "N" : "S"
        let ew = lng >= 0 ? "E" : "W"
        return String(format: "%.2f°%@, %.2f°%@", abs(lat), ns, abs(lng), ew)
    }

    private static func awaitWithDeadline<T: Sendable>(
        seconds: Double,
        operation: @escaping @Sendable () async -> T?
    ) async -> T? {
        if Task.isCancelled || seconds <= 0 { return nil }
        let box = DeadlineAttemptBox<T>()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { cont in
                // P2-2: Arm continuation + timer BEFORE launching opTask so a fast synchronous/cached
                // completion can NEVER finish before continuation registration and be dropped!
                guard box.armBeforeLaunch(cont: cont, seconds: seconds) else {
                    return
                }
                let opTask = Task {
                    let value = await operation()
                    box.complete(value: value, cancelTask: false)
                }
                box.attachTask(opTask)
            }
        } onCancel: {
            box.complete(value: nil, cancelTask: true)
        }
    }
}

private final class DeadlineAttemptBox<V: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var cont: CheckedContinuation<V?, Never>?
    private var timer: DispatchSourceTimer?
    private var task: Task<Void, Never>?
    private var done = false

    func armBeforeLaunch(cont: CheckedContinuation<V?, Never>, seconds: Double) -> Bool {
        let canLaunch: Bool = lock.withLock {
            if done || Task.isCancelled {
                done = true
                return false
            }
            self.cont = cont
            let t = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
            t.schedule(deadline: .now() + max(0.01, seconds))
            t.setEventHandler { [weak self] in
                self?.complete(value: nil, cancelTask: true)
            }
            self.timer = t
            t.resume()
            return true
        }
        if !canLaunch {
            cont.resume(returning: nil)
        }
        return canLaunch
    }

    func attachTask(_ task: Task<Void, Never>) {
        let shouldCancelNow: Bool = lock.withLock {
            if done {
                return true
            }
            self.task = task
            return false
        }
        if shouldCancelNow {
            task.cancel()
        }
    }

    func complete(value: V?, cancelTask: Bool) {
        let (c, t, taskToCancel): (CheckedContinuation<V?, Never>?, DispatchSourceTimer?, Task<Void, Never>?) = lock.withLock {
            guard !done else { return (nil, nil, nil) }
            done = true
            let c = cont
            cont = nil
            let t = timer
            timer = nil
            let tk = cancelTask ? task : nil
            task = nil
            return (c, t, tk)
        }
        t?.cancel()
        taskToCancel?.cancel()
        c?.resume(returning: value)
    }
}

private final class CompletedWeatherBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: WeatherLookupResult?

    func store(_ res: WeatherLookupResult?) {
        lock.withLock { value = res }
    }

    func read() -> WeatherLookupResult? {
        lock.withLock { value }
    }
}
