import Foundation
import SQLite3
import Testing
@testable import BridgeCore

private final class SQLiteTestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var now: Date

    init(_ initial: Date) {
        self.now = initial
    }

    func get() -> Date {
        lock.withLock { now }
    }

    func advance(_ seconds: TimeInterval) {
        lock.withLock { now = now.addingTimeInterval(seconds) }
    }
}

private final class CountingGeocodeExecutor: ReverseGeocodeExecutor, @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    private let resolver: @Sendable (Double, Double) -> ResolvedPlacemark

    init(_ resolver: @escaping @Sendable (Double, Double) -> ResolvedPlacemark) {
        self.resolver = resolver
    }

    var calls: Int {
        lock.withLock { count }
    }

    func execute(lat: Double, lng: Double, locale: Locale, timeoutSec: Double) async -> GeocodeAttemptOutcome {
        lock.withLock { count += 1 }
        return .resolved(resolver(lat, lng))
    }
}

private actor GatedTwoGenExecutor: ReverseGeocodeExecutor {
    private var callCount = 0
    private var firstStarted = false
    private var released = false
    private var startWaiters: [CheckedContinuation<Void, Never>] = []
    private var releaseWaiters: [CheckedContinuation<Void, Never>] = []

    func waitForFirstStart() async {
        if firstStarted { return }
        await withCheckedContinuation { cont in
            startWaiters.append(cont)
        }
    }

    func releaseAll() {
        released = true
        let waiters = releaseWaiters
        releaseWaiters.removeAll()
        for w in waiters { w.resume() }
    }

    func execute(lat: Double, lng: Double, locale: Locale, timeoutSec: Double) async -> GeocodeAttemptOutcome {
        callCount += 1
        let myCall = callCount
        if myCall == 1 {
            firstStarted = true
            let sw = startWaiters
            startWaiters.removeAll()
            for w in sw { w.resume() }
            if !released {
                await withCheckedContinuation { cont in
                    releaseWaiters.append(cont)
                }
            }
            return .resolved(ResolvedPlacemark(locality: "上海市", subLocality: "STALE"))
        }
        return .resolved(ResolvedPlacemark(locality: "上海市", subLocality: "黄浦区"))
    }
}

private final class CountingWeatherTransport: OpenMeteoHTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    private var tempMax: Double = 8.0

    var calls: Int {
        lock.withLock { count }
    }

    func setTempMax(_ value: Double) {
        lock.withLock { tempMax = value }
    }

    func fetchDaily(url: URL) async -> (data: Data, statusCode: Int)? {
        let t: Double = lock.withLock {
            count += 1
            return tempMax
        }
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let dayKey = comps?.queryItems?.first(where: { $0.name == "start_date" })?.value ?? "2026-12-14"
        let json = """
        {"utc_offset_seconds":28800,"timezone":"Asia/Shanghai","daily":{"time":["\(dayKey)"],"weather_code":[0],"temperature_2m_max":[\(t)],"temperature_2m_min":[-2.0],"precipitation_sum":[0.0],"sunrise":["\(dayKey)T07:28"],"sunset":["\(dayKey)T16:51"]}}
        """
        return (Data(json.utf8), 200)
    }
}

@Suite("ContextSQLiteCache persistence, LRU eviction, TTL, concurrency, and corruption recovery")
struct ContextSQLiteCacheTests {
    private func makeTempDir() -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("picky-sqlite-cache-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    @Test("Persists geocode & weather across restarts in WAL mode with 0600 permissions, hit counts, and UPSERT")
    func persistenceWalAndPermissions() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let dbURL = dir.appendingPathComponent("context-cache.sqlite")

        let cache1 = ContextSQLiteCache(fileURL: dbURL)
        #expect(await cache1.isOpen)
        #expect(await cache1.journalMode() == "wal")

        let pm = ResolvedPlacemark(
            locality: "北京市",
            subLocality: "朝阳区",
            administrativeArea: "北京市",
            country: "中国",
            timeZoneIdentifier: "Asia/Shanghai"
        )
        let tMs: Int64 = 1_800_000_000_000
        await cache1.putGeocode(gridKey: "3994,11648", latBucket: 3994, lngBucket: 11648, placemark: pm, nowMs: tMs)

        let weather = WeatherLookupResult(
            weather: DayWeatherInfo(
                weatherCode: 2,
                condition: "多云",
                iconKey: "cloud-sun",
                tempMinC: -9.4,
                tempMaxC: -3.3,
                precipitationMm: 0.0
            ),
            sunrise: "07:27",
            sunset: "16:50",
            utcOffsetSeconds: 28800,
            timeZoneIdentifier: "Asia/Shanghai"
        )
        await cache1.putWeather(
            cacheKey: "2026-12-14|1989|5822",
            dayKey: "2026-12-14",
            latBucket: 1989,
            lngBucket: 5822,
            result: weather,
            isFinalized: true,
            expiresAtMs: nil,
            nowMs: tMs
        )

        // Verify strict 0600 permissions on SQLite DB and any existing WAL/SHM sidecars.
        for path in [dbURL.path, dbURL.path + "-wal", dbURL.path + "-shm"] {
            if FileManager.default.fileExists(atPath: path) {
                let attrs = try FileManager.default.attributesOfItem(atPath: path)
                let perms = (attrs[.posixPermissions] as? NSNumber)?.intValue ?? 0
                #expect((perms & 0o777) == 0o600)
            }
        }

        await cache1.close()

        // Re-open fresh instance (simulating Bridge restart).
        let cache2 = ContextSQLiteCache(fileURL: dbURL)
        let loadedPm = await cache2.getGeocode(gridKey: "3994,11648", nowMs: tMs + 100_000)
        #expect(loadedPm?.locality == "北京市")
        #expect(loadedPm?.subLocality == "朝阳区")
        #expect(loadedPm?.timeZoneIdentifier == "Asia/Shanghai")

        // Historical finalized weather remains valid even 10 years later!
        let loadedWeather = await cache2.getWeatherRecord(
            cacheKey: "2026-12-14|1989|5822",
            nowMs: tMs + 315_360_000_000
        )
        #expect(loadedWeather?.isFinalized == true)
        #expect(loadedWeather?.expiresAtMs == nil)
        #expect(loadedWeather?.result.weather.condition == "多云")
        #expect(loadedWeather?.result.sunrise == "07:27")

        let stats = await cache2.stats()
        #expect(stats.geocodeEntries == 1)
        #expect(stats.weatherEntries == 1)
        #expect(stats.totalGeocodeHits == 2)
        #expect(stats.totalWeatherHits == 2)
    }

    @Test("Enforces deterministic LRU eviction, same-millisecond continuity across restart, multi-connection capacity cap, and expired-first pruning")
    func deterministicLruAndExpiredFirstPruning() async {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let dbURL = dir.appendingPathComponent("lru.sqlite")

        let cache1 = ContextSQLiteCache(fileURL: dbURL, maxGeocodeEntries: 3, maxWeatherEntries: 2)
        let tMs: Int64 = 1_800_000_000_000

        // Insert k1, k2, k3 at the SAME millisecond, then CLOSE and REOPEN before touching k1 at the SAME millisecond.
        await cache1.putGeocode(gridKey: "k1", latBucket: 1, lngBucket: 1, placemark: ResolvedPlacemark(locality: "C1"), nowMs: tMs)
        await cache1.putGeocode(gridKey: "k2", latBucket: 2, lngBucket: 2, placemark: ResolvedPlacemark(locality: "C2"), nowMs: tMs)
        await cache1.putGeocode(gridKey: "k3", latBucket: 3, lngBucket: 3, placemark: ResolvedPlacemark(locality: "C3"), nowMs: tMs)
        await cache1.close()

        let cache = ContextSQLiteCache(fileURL: dbURL, maxGeocodeEntries: 3, maxWeatherEntries: 2)
        _ = await cache.getGeocode(gridKey: "k1", nowMs: tMs)

        // Inserting k4 at the SAME millisecond after restart MUST evict k2 (proving loadMaxAccessOrder continuity).
        await cache.putGeocode(gridKey: "k4", latBucket: 4, lngBucket: 4, placemark: ResolvedPlacemark(locality: "C4"), nowMs: tMs)
        #expect(await cache.getGeocode(gridKey: "k2", nowMs: tMs) == nil)
        #expect(await cache.getGeocode(gridKey: "k1", nowMs: tMs)?.locality == "C1")
        #expect(await cache.getGeocode(gridKey: "k3", nowMs: tMs)?.locality == "C3")
        #expect(await cache.getGeocode(gridKey: "k4", nowMs: tMs)?.locality == "C4")

        // Weather table (maxWeatherEntries = 2):
        // Insert an older finalized historical row (w_hist) AND a newer forecast (w_exp) that expires at tMs + 100.
        // At tMs + 200, inserting w_new MUST purge the expired forecast first instead of evicting w_hist!
        let w = WeatherLookupResult(
            weather: DayWeatherInfo(weatherCode: 0, condition: "晴", iconKey: "sun", tempMinC: 0, tempMaxC: 10, precipitationMm: 0),
            sunrise: "07:00",
            sunset: "17:00"
        )
        await cache.putWeather(cacheKey: "w_hist", dayKey: "2026-11-01", latBucket: 1, lngBucket: 1, result: w, isFinalized: true, expiresAtMs: nil, nowMs: tMs)
        await cache.putWeather(cacheKey: "w_exp", dayKey: "2026-12-29", latBucket: 1, lngBucket: 1, result: w, isFinalized: false, expiresAtMs: tMs + 100, nowMs: tMs + 50)
        await cache.putWeather(cacheKey: "w_new", dayKey: "2026-11-02", latBucket: 1, lngBucket: 1, result: w, isFinalized: true, expiresAtMs: nil, nowMs: tMs + 200)

        #expect(await cache.getWeather(cacheKey: "w_exp", nowMs: tMs + 200) == nil)
        #expect(await cache.getWeather(cacheKey: "w_hist", nowMs: tMs + 200) != nil)
        #expect(await cache.getWeather(cacheKey: "w_new", nowMs: tMs + 200) != nil)
        await cache.close()

        // Deterministic multi-connection capacity cap & cross-connection same-ms LRU ordering (PRAGMA data_version).
        let capURL = dir.appendingPathComponent("multi-cap.sqlite")
        let connA = ContextSQLiteCache(fileURL: capURL, maxGeocodeEntries: 2, maxWeatherEntries: 2)
        let connB = ContextSQLiteCache(fileURL: capURL, maxGeocodeEntries: 2, maxWeatherEntries: 2)
        await connA.putGeocode(gridKey: "k1", latBucket: 1, lngBucket: 1, placemark: ResolvedPlacemark(locality: "C1"), nowMs: tMs)
        await connA.putGeocode(gridKey: "k2", latBucket: 2, lngBucket: 2, placemark: ResolvedPlacemark(locality: "C2"), nowMs: tMs)
        await connB.putGeocode(gridKey: "k3", latBucket: 3, lngBucket: 3, placemark: ResolvedPlacemark(locality: "C3"), nowMs: tMs)
        await connB.putGeocode(gridKey: "k4", latBucket: 4, lngBucket: 4, placemark: ResolvedPlacemark(locality: "C4"), nowMs: tMs)

        let statsA = await connA.stats()
        let statsB = await connB.stats()
        #expect(statsA.geocodeEntries == 2)
        #expect(statsB.geocodeEntries == 2)
        #expect(await connA.getGeocode(gridKey: "k1", nowMs: tMs) == nil)
        #expect(await connA.getGeocode(gridKey: "k2", nowMs: tMs) == nil)
        #expect(await connB.getGeocode(gridKey: "k3", nowMs: tMs)?.locality == "C3")
        #expect(await connB.getGeocode(gridKey: "k4", nowMs: tMs)?.locality == "C4")
        await connA.close()
        await connB.close()
    }

    @Test("Enforces unidirectional forecast -> finalized upgrade (P2-4), rejects non-finalized nil expiry (P2-3), and preserves sub-second TTL across restarts (P3-1)")
    func weatherFinalizedInvariantsAndSubSecondTtl() async {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let dbURL = dir.appendingPathComponent("weather-invariants.sqlite")

        let cache = ContextSQLiteCache(fileURL: dbURL)
        let tMs: Int64 = 1_800_000_000_000
        let forecast = WeatherLookupResult(
            weather: DayWeatherInfo(weatherCode: 2, condition: "多云", iconKey: "cloud-sun", tempMinC: 1, tempMaxC: 9, precipitationMm: 0),
            sunrise: "07:00",
            sunset: "17:00"
        )
        let finalized = WeatherLookupResult(
            weather: DayWeatherInfo(weatherCode: 0, condition: "晴", iconKey: "sun", tempMinC: -1, tempMaxC: 11, precipitationMm: 0),
            sunrise: "07:00",
            sunset: "17:00"
        )

        // P2-3: Non-finalized weather without expiresAtMs is rejected on write.
        await cache.putWeather(cacheKey: "invalid", dayKey: "2026-12-29", latBucket: 1, lngBucket: 1, result: forecast, isFinalized: false, expiresAtMs: nil, nowMs: tMs)
        #expect(await cache.getWeatherRecord(cacheKey: "invalid", nowMs: tMs) == nil)

        // P2-4: forecast -> finalized -> forecast MUST remain finalized with finalized data!
        await cache.putWeather(cacheKey: "upgrade_key", dayKey: "2026-12-20", latBucket: 1, lngBucket: 1, result: forecast, isFinalized: false, expiresAtMs: tMs + 60_000, nowMs: tMs)
        #expect(await cache.getWeatherRecord(cacheKey: "upgrade_key", nowMs: tMs)?.isFinalized == false)

        await cache.putWeather(cacheKey: "upgrade_key", dayKey: "2026-12-20", latBucket: 1, lngBucket: 1, result: finalized, isFinalized: true, expiresAtMs: nil, nowMs: tMs + 70_000)
        #expect(await cache.getWeatherRecord(cacheKey: "upgrade_key", nowMs: tMs + 70_000)?.isFinalized == true)
        #expect(await cache.getWeatherRecord(cacheKey: "upgrade_key", nowMs: tMs + 70_000)?.result.weather.condition == "晴")

        // Attempting to downgrade finalized back to forecast MUST be ignored!
        await cache.putWeather(cacheKey: "upgrade_key", dayKey: "2026-12-20", latBucket: 1, lngBucket: 1, result: forecast, isFinalized: false, expiresAtMs: tMs + 120_000, nowMs: tMs + 80_000)
        let afterDowngrade = await cache.getWeatherRecord(cacheKey: "upgrade_key", nowMs: tMs + 90_000)
        #expect(afterDowngrade?.isFinalized == true)
        #expect(afterDowngrade?.expiresAtMs == nil)
        #expect(afterDowngrade?.result.weather.condition == "晴")
        await cache.close()

        // P3-1: Sub-second fractional clock (starts at .900s) preserves exact millisecond TTL across restart,
        // AND day ages from <=7d (forecast) to >7d (finalized)!
        let startTs = ISO8601DateFormatter().date(from: "2026-12-30T02:00:00Z")!.timeIntervalSince1970 + 0.9
        let clock = SQLiteTestClock(Date(timeIntervalSince1970: startTs))
        let transport1 = CountingWeatherTransport()
        let db1 = ContextSQLiteCache(fileURL: dir.appendingPathComponent("frac-ttl.sqlite"))
        let provider1 = LiveOpenMeteoWeatherProvider(
            recentHitTTLSec: 900,
            persistentCache: db1,
            transport: transport1,
            clock: { clock.get() }
        )

        let r1 = await provider1.fetchWeather(dayKey: "2026-12-29", lat: 39.90, lng: 116.40)
        #expect(r1?.weather.tempMaxC == 8.0)
        #expect(transport1.calls == 1)
        await db1.close()

        // Advance 899.6s (now = start + 899.6s -> 0.4s BEFORE exact 900.0s expiry; second-truncation would have failed!).
        clock.advance(899.6)
        let transport2 = CountingWeatherTransport()
        transport2.setTempMax(15.0)
        let db2 = ContextSQLiteCache(fileURL: dir.appendingPathComponent("frac-ttl.sqlite"))
        let provider2 = LiveOpenMeteoWeatherProvider(
            recentHitTTLSec: 900,
            persistentCache: db2,
            transport: transport2,
            clock: { clock.get() }
        )
        let r2 = await provider2.fetchWeather(dayKey: "2026-12-29", lat: 39.90, lng: 116.40)
        #expect(r2?.weather.tempMaxC == 8.0)
        #expect(transport2.calls == 0)

        // Advance 0.5s (total 900.1s > 900.0s) -> expires accurately and refreshes!
        clock.advance(0.5)
        let r3 = await provider2.fetchWeather(dayKey: "2026-12-29", lat: 39.90, lng: 116.40)
        #expect(r3?.weather.tempMaxC == 15.0)
        #expect(transport2.calls == 1)

        // Advance 10 days: 2026-12-29 is now >7 days old -> expires old forecast, fetches archive, upgrades to finalized!
        clock.advance(10 * 86_400)
        transport2.setTempMax(12.0)
        let r4 = await provider2.fetchWeather(dayKey: "2026-12-29", lat: 39.90, lng: 116.40)
        #expect(r4?.weather.tempMaxC == 12.0)
        #expect(transport2.calls == 2)
        let finalRec = await db2.getWeatherRecord(
            cacheKey: "2026-12-29|1995|5820",
            nowMs: Int64((clock.get().timeIntervalSince1970 * 1000.0).rounded())
        )
        #expect(finalRec?.isFinalized == true)
        #expect(finalRec?.expiresAtMs == nil)
    }

    @Test("Quarantines confirmed-corrupt SQLite file, preserves healthy DB on transient SQLITE_BUSY (P1-1), and survives Int64.max access order (P2-2)")
    func corruptionBusySafetyAndOverflowCompaction() async throws {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }

        // 1. Confirmed corruption: invalid non-SQLite bytes -> quarantined to .corrupt.*.bak and recreated cleanly.
        let corruptURL = dir.appendingPathComponent("corrupt.sqlite")
        try Data("NOT A VALID SQLITE DATABASE FILE!!!".utf8).write(to: corruptURL)
        let recovered = ContextSQLiteCache(fileURL: corruptURL)
        #expect(await recovered.isOpen)
        await recovered.putGeocode(
            gridKey: "3025,12015",
            latBucket: 3025,
            lngBucket: 12015,
            placemark: ResolvedPlacemark(locality: "杭州市", subLocality: "西湖区")
        )
        #expect(await recovered.getGeocode(gridKey: "3025,12015")?.conciseStopLabel == "杭州市 · 西湖区")
        let files = try FileManager.default.contentsOfDirectory(atPath: dir.path)
        #expect(files.contains(where: { $0.contains("corrupt.sqlite.corrupt.") && $0.hasSuffix(".bak") }))
        await recovered.close()

        // 2. P1-1: Transient SQLITE_BUSY on a healthy DB MUST degrade to closed/L1 WITHOUT quarantining or deleting!
        let healthyURL = dir.appendingPathComponent("healthy.sqlite")
        let seedCache = ContextSQLiteCache(fileURL: healthyURL)
        await seedCache.putGeocode(
            gridKey: "3990,11640",
            latBucket: 3990,
            lngBucket: 11640,
            placemark: ResolvedPlacemark(locality: "北京市", subLocality: "东城区")
        )
        await seedCache.close()

        // Hold an EXCLUSIVE locking_mode write transaction on the healthy DB from a raw sqlite3 handle
        // so SQLite returns SQLITE_BUSY even against WAL-mode setup/quick_check.
        var locker: OpaquePointer?
        #expect(sqlite3_open_v2(healthyURL.path, &locker, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
        #expect(
            sqlite3_exec(
                locker,
                "PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE geocode_cache SET hit_count = hit_count + 1;",
                nil,
                nil,
                nil
            ) == SQLITE_OK
        )

        let busyCache = ContextSQLiteCache(fileURL: healthyURL, busyTimeoutMs: 30)
        #expect(await busyCache.isOpen == false)

        // Release exclusive lock -> healthy DB MUST still exist untouched (NO .corrupt backup!) with data intact!
        _ = sqlite3_exec(locker, "ROLLBACK;", nil, nil, nil)
        sqlite3_close_v2(locker)

        let afterBusyFiles = try FileManager.default.contentsOfDirectory(atPath: dir.path)
        #expect(!afterBusyFiles.contains(where: { $0.contains("healthy.sqlite.corrupt.") }))
        let reopenedHealthy = ContextSQLiteCache(fileURL: healthyURL)
        #expect(await reopenedHealthy.isOpen)
        #expect(await reopenedHealthy.getGeocode(gridKey: "3990,11640")?.conciseStopLabel == "北京市 · 东城区")
        await reopenedHealthy.close()

        // 3. P2-2: DB containing Int64.max in last_accessed_at + caller passing Int64.max MUST NOT overflow/crash!
        var rawDb: OpaquePointer?
        #expect(sqlite3_open_v2(healthyURL.path, &rawDb, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
        #expect(sqlite3_exec(rawDb, "UPDATE geocode_cache SET last_accessed_at = 9223372036854775807;", nil, nil, nil) == SQLITE_OK)
        sqlite3_close_v2(rawDb)

        let overflowCache = ContextSQLiteCache(fileURL: healthyURL)
        #expect(await overflowCache.isOpen)
        let hit = await overflowCache.getGeocode(gridKey: "3990,11640", nowMs: Int64.max)
        #expect(hit?.conciseStopLabel == "北京市 · 东城区")
        await overflowCache.putGeocode(
            gridKey: "3123,12147",
            latBucket: 3123,
            lngBucket: 12147,
            placemark: ResolvedPlacemark(locality: "上海市", subLocality: "黄浦区"),
            nowMs: Int64.max
        )
        #expect(await overflowCache.getGeocode(gridKey: "3123,12147", nowMs: Int64.max)?.conciseStopLabel == "上海市 · 黄浦区")

        // 4. deferOpen must not touch disk until openIfNeeded(), and cancelled Tasks must skip L2 writes.
        let deferredURL = dir.appendingPathComponent("deferred.sqlite")
        let deferredCache = ContextSQLiteCache(fileURL: deferredURL, deferOpen: true)
        #expect(await deferredCache.isOpen == false)
        #expect(!FileManager.default.fileExists(atPath: deferredURL.path))
        await deferredCache.openIfNeeded()
        #expect(await deferredCache.isOpen == true)
        #expect(FileManager.default.fileExists(atPath: deferredURL.path))

        let cancelledTask = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            await deferredCache.putGeocode(
                gridKey: "cancelled_geo",
                latBucket: 1,
                lngBucket: 1,
                placemark: ResolvedPlacemark(locality: "北京市")
            )
            await deferredCache.putWeather(
                cacheKey: "cancelled_weather",
                dayKey: "2026-12-10",
                latBucket: 1,
                lngBucket: 1,
                result: WeatherLookupResult(
                    weather: DayWeatherInfo(weatherCode: 0, condition: "晴", iconKey: "sun", tempMinC: 0, tempMaxC: 5, precipitationMm: 0),
                    sunrise: "07:00",
                    sunset: "17:00"
                ),
                isFinalized: true,
                expiresAtMs: nil
            )
        }
        await cancelledTask.value
        let deferredStats = await deferredCache.stats()
        #expect(deferredStats.geocodeEntries == 0)
        #expect(deferredStats.weatherEntries == 0)
        await deferredCache.close()
    }

    @Test("Handles multi-connection WAL same-key contention with zero lost touches, capacity caps, extreme TTL safety, and L2 cancel/generation guards")
    func multiConnectionWalConcurrency() async {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let dbURL = dir.appendingPathComponent("multi-conn.sqlite")

        // 1. Seed 4 keys, then hammer the SAME 4 keys from BOTH connections concurrently (no odd/even split)
        // and verify exact hit count (4 initial inserts + 40 concurrent touches = 44, proving zero SQLITE_BUSY_SNAPSHOT drops).
        let cacheA = ContextSQLiteCache(fileURL: dbURL)
        let cacheB = ContextSQLiteCache(fileURL: dbURL)
        #expect(await cacheA.isOpen)
        #expect(await cacheB.isOpen)

        let seedWeather = WeatherLookupResult(
            weather: DayWeatherInfo(weatherCode: 0, condition: "晴", iconKey: "sun", tempMinC: 0, tempMaxC: 8, precipitationMm: 0),
            sunrise: "07:10",
            sunset: "17:00"
        )
        for k in 0..<4 {
            let gKey = "\(3990 + k),11640"
            await cacheA.putGeocode(gridKey: gKey, latBucket: 3990 + k, lngBucket: 11640, placemark: ResolvedPlacemark(locality: "北京市", subLocality: "区\(k)"))
            let dayKey = String(format: "2026-11-%02d", 1 + k)
            await cacheA.putWeather(cacheKey: "\(dayKey)|1995|5820", dayKey: dayKey, latBucket: 1995, lngBucket: 5820, result: seedWeather, isFinalized: true, expiresAtMs: nil)
        }

        await withTaskGroup(of: Void.self) { group in
            for i in 0..<40 {
                let target = i.isMultiple(of: 2) ? cacheA : cacheB
                // (i / 2) % 4 ensures both A and B hit all 4 identical keys concurrently.
                let slot = (i / 2) % 4
                group.addTask {
                    let gKey = "\(3990 + slot),11640"
                    await target.putGeocode(
                        gridKey: gKey,
                        latBucket: 3990 + slot,
                        lngBucket: 11640,
                        placemark: ResolvedPlacemark(locality: "北京市", subLocality: "区\(slot)")
                    )
                    let pm = await target.getGeocode(gridKey: gKey)
                    #expect(pm?.locality == "北京市")

                    let dayKey = String(format: "2026-11-%02d", 1 + slot)
                    let wKey = "\(dayKey)|1995|5820"
                    let weather = WeatherLookupResult(
                        weather: DayWeatherInfo(weatherCode: 0, condition: "晴", iconKey: "sun", tempMinC: 0, tempMaxC: Double(slot), precipitationMm: 0),
                        sunrise: "07:10",
                        sunset: "17:00"
                    )
                    await target.putWeather(
                        cacheKey: wKey,
                        dayKey: dayKey,
                        latBucket: 1995,
                        lngBucket: 5820,
                        result: weather,
                        isFinalized: true,
                        expiresAtMs: nil
                    )
                    let got = await target.getWeather(cacheKey: wKey)
                    #expect(got != nil)
                }
            }
        }

        let statsA = await cacheA.stats()
        let statsB = await cacheB.stats()
        #expect(statsA.geocodeEntries == 4)
        #expect(statsB.geocodeEntries == 4)
        #expect(statsA.weatherEntries == 4)
        #expect(statsB.weatherEntries == 4)
        #expect(statsA.totalGeocodeHits == 44)
        #expect(statsA.totalWeatherHits == 44)
        await cacheA.close()
        await cacheB.close()

        // 2. Concurrent multi-connection capacity enforcement across both connections.
        let boundedURL = dir.appendingPathComponent("bounded-multi.sqlite")
        let boundedA = ContextSQLiteCache(fileURL: boundedURL, maxGeocodeEntries: 5, maxWeatherEntries: 5)
        let boundedB = ContextSQLiteCache(fileURL: boundedURL, maxGeocodeEntries: 5, maxWeatherEntries: 5)
        await withTaskGroup(of: Void.self) { group in
            for i in 0..<24 {
                let target = i.isMultiple(of: 2) ? boundedA : boundedB
                group.addTask {
                    await target.putGeocode(
                        gridKey: "cap_\(i)",
                        latBucket: i,
                        lngBucket: i,
                        placemark: ResolvedPlacemark(locality: "C\(i)")
                    )
                }
            }
        }
        #expect(await boundedA.stats().geocodeEntries == 5)
        #expect(await boundedB.stats().geocodeEntries == 5)
        await boundedA.close()
        await boundedB.close()

        // 3. Extreme TTL / non-finite clock conversion MUST NOT trap (archiveHitTTLSec: .infinity, .nan, 1e308).
        #expect(ContextSQLiteCache.epochMs(from: .infinity) == nil)
        #expect(ContextSQLiteCache.epochMs(from: -.infinity) == nil)
        #expect(ContextSQLiteCache.epochMs(from: .nan) == nil)
        #expect(ContextSQLiteCache.epochMs(from: 1e308) == nil)
        #expect(ContextSQLiteCache.clampedEpochMs(from: .infinity) == Int64.max - 1_000_000)
        #expect(ContextSQLiteCache.clampedEpochMs(from: 1e308) == Int64.max - 1_000_000)
        #expect(ContextSQLiteCache.clampedEpochMs(from: .nan) == 0)

        let infURL = dir.appendingPathComponent("infinity-ttl.sqlite")
        let infDb = ContextSQLiteCache(fileURL: infURL)
        let infTransport = CountingWeatherTransport()
        let infProvider = LiveOpenMeteoWeatherProvider(
            recentHitTTLSec: .infinity,
            archiveHitTTLSec: .infinity,
            persistentCache: infDb,
            transport: infTransport,
            clock: { ISO8601DateFormatter().date(from: "2026-12-30T02:00:00Z")! }
        )
        // Historical day (finalized) with archiveHitTTLSec: .infinity persists cleanly without trapping.
        let histRes = await infProvider.fetchWeather(dayKey: "2026-11-10", lat: 39.90, lng: 116.40)
        #expect(histRes?.weather.condition == "晴")
        #expect(await infDb.stats().weatherEntries == 1)
        // Recent day with recentHitTTLSec: .infinity returns L1 result without trapping and refuses nil-expiry L2 write.
        let recentRes = await infProvider.fetchWeather(dayKey: "2026-12-29", lat: 39.90, lng: 116.40)
        #expect(recentRes?.weather.condition == "晴")
        #expect(await infDb.stats().weatherEntries == 1)
        await infDb.close()

        // 4. Provider cancellation:
        // (a) pre-cancelled entry guard AND
        // (b) cancellation occurring DURING the L2 getGeocode suspension (blocked on WAL write lock during touch)
        // must return nil AND must NOT pollute L1 memory cache!
        let cancelURL = dir.appendingPathComponent("cancel-l2.sqlite")
        let cancelDb = ContextSQLiteCache(fileURL: cancelURL, busyTimeoutMs: 2_000)
        await cancelDb.putGeocode(
            gridKey: "3990,11640",
            latBucket: 3990,
            lngBucket: 11640,
            placemark: ResolvedPlacemark(locality: "北京市", subLocality: "东城区")
        )
        let cancelGeoExec = CountingGeocodeExecutor { _, _ in
            ResolvedPlacemark(locality: "北京市", subLocality: "上游兜底")
        }
        let cancelGeocoder = LiveReverseGeocoder(persistentCache: cancelDb, executor: cancelGeoExec)
        let preCancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return await cancelGeocoder.reverseGeocode(lat: 39.90, lng: 116.40)
        }
        #expect(await preCancelled.value == nil)
        #expect(cancelGeoExec.calls == 0)

        // Hold a WAL write transaction so cancelDb.getGeocode finishes SELECT ("东城区") and blocks inside
        // touchGeocode's BEGIN IMMEDIATE busy_timeout -> cancel while suspended inside L2 await!
        var cancelLocker: OpaquePointer?
        #expect(sqlite3_open_v2(cancelURL.path, &cancelLocker, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
        #expect(sqlite3_exec(cancelLocker, "BEGIN IMMEDIATE; UPDATE geocode_cache SET hit_count = hit_count;", nil, nil, nil) == SQLITE_OK)
        let midFlightRead = Task {
            await cancelGeocoder.reverseGeocode(lat: 39.90, lng: 116.40)
        }
        try? await Task.sleep(nanoseconds: 40_000_000)
        midFlightRead.cancel()
        _ = sqlite3_exec(cancelLocker, "ROLLBACK;", nil, nil, nil)
        sqlite3_close_v2(cancelLocker)
        #expect(await midFlightRead.value == nil)

        // Close L2 so any subsequent hit could ONLY come from L1; upstream MUST be invoked, proving L1 was NOT polluted!
        await cancelDb.close()
        let freshRead = await cancelGeocoder.reverseGeocode(lat: 39.90, lng: 116.40)
        #expect(freshRead?.subLocality == "上游兜底")
        #expect(cancelGeoExec.calls == 1)

        // 5. Atomic rollback when pruning fails mid-transaction (BEFORE DELETE trigger RAISE(ABORT)).
        let rollbackURL = dir.appendingPathComponent("prune-rollback.sqlite")
        let rollbackDb = ContextSQLiteCache(fileURL: rollbackURL, maxGeocodeEntries: 2, maxWeatherEntries: 2)
        let rbNow: Int64 = 1_800_000_000_000
        await rollbackDb.putGeocode(gridKey: "r1", latBucket: 1, lngBucket: 1, placemark: ResolvedPlacemark(locality: "R1"), nowMs: rbNow)
        await rollbackDb.putGeocode(gridKey: "r2", latBucket: 2, lngBucket: 2, placemark: ResolvedPlacemark(locality: "R2"), nowMs: rbNow)

        var trigDb: OpaquePointer?
        #expect(sqlite3_open_v2(rollbackURL.path, &trigDb, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK)
        #expect(
            sqlite3_exec(
                trigDb,
                "CREATE TRIGGER fail_geo_delete BEFORE DELETE ON geocode_cache BEGIN SELECT RAISE(ABORT, 'simulated_delete_failure'); END;",
                nil,
                nil,
                nil
            ) == SQLITE_OK
        )
        // Attempting to insert r3 (requiring prune) MUST roll back the entire UPSERT atomically!
        await rollbackDb.putGeocode(gridKey: "r3", latBucket: 3, lngBucket: 3, placemark: ResolvedPlacemark(locality: "R3"), nowMs: rbNow)
        #expect(await rollbackDb.stats().geocodeEntries == 2)
        #expect(await rollbackDb.getGeocode(gridKey: "r3", nowMs: rbNow) == nil)
        #expect(await rollbackDb.getGeocode(gridKey: "r1", nowMs: rbNow)?.locality == "R1")

        // Drop the trigger -> subsequent insert succeeds and stateDirty recovers exact cap=2.
        #expect(sqlite3_exec(trigDb, "DROP TRIGGER fail_geo_delete;", nil, nil, nil) == SQLITE_OK)
        sqlite3_close_v2(trigDb)
        await rollbackDb.putGeocode(gridKey: "r3", latBucket: 3, lngBucket: 3, placemark: ResolvedPlacemark(locality: "R3"), nowMs: rbNow)
        #expect(await rollbackDb.stats().geocodeEntries == 2)
        #expect(await rollbackDb.getGeocode(gridKey: "r3", nowMs: rbNow)?.locality == "R3")
        await rollbackDb.close()

        let genDb = ContextSQLiteCache(fileURL: dir.appendingPathComponent("gen-l2.sqlite"))
        let genExec = GatedTwoGenExecutor()
        let genGeocoder = LiveReverseGeocoder(persistentCache: genDb, executor: genExec)

        let firstCaller = Task { await genGeocoder.reverseGeocode(lat: 31.23, lng: 121.47) }
        await genExec.waitForFirstStart()
        firstCaller.cancel()
        #expect(await firstCaller.value == nil)

        // Start a brand-new generation on the SAME key while the cancelled generation is finishing.
        let secondCaller = Task { await genGeocoder.reverseGeocode(lat: 31.23, lng: 121.47) }
        await genExec.releaseAll()
        let secondResult = await secondCaller.value
        #expect(secondResult?.subLocality == "黄浦区")
        #expect(await genDb.getGeocode(gridKey: "3123,12147")?.subLocality == "黄浦区")
        await genDb.close()
    }

    @Test("End-to-end DayContextEnricher reuses repeated GPS points across different days and restarts with 0 upstream calls")
    func endToEndCrossDaySqliteReuse() async {
        let dir = makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let dbURL = dir.appendingPathComponent("e2e-context.sqlite")
        let clock = SQLiteTestClock(ISO8601DateFormatter().date(from: "2026-12-30T02:00:00Z")!)

        // Run 1: Enrich 3 different historical days all photographed around the SAME Chaoyang district (~200m jitter).
        let geoExec1 = CountingGeocodeExecutor { _, _ in
            ResolvedPlacemark(locality: "北京市", subLocality: "朝阳区", timeZoneIdentifier: "Asia/Shanghai")
        }
        let weatherHttp1 = CountingWeatherTransport()
        let db1 = ContextSQLiteCache(fileURL: dbURL)
        let enricher1 = DayContextEnricher(
            geocoder: LiveReverseGeocoder(persistentCache: db1, executor: geoExec1, clock: { clock.get() }),
            weatherProvider: LiveOpenMeteoWeatherProvider(persistentCache: db1, transport: weatherHttp1, clock: { clock.get() })
        )

        let baseTs: Double = 1_796_860_800 // 2026-12-10
        let days: [(String, Double, Double, Double)] = [
            ("2026-12-10", baseTs, 39.9401, 116.4801),
            ("2026-12-11", baseTs + 86_400, 39.9412, 116.4809),
            ("2026-12-12", baseTs + 172_800, 39.9396, 116.4798),
        ]
        for (dayKey, ts, lat, lng) in days {
            let asset = PhotoAssetRecord(
                localId: "A-\(dayKey)",
                filename: "IMG.HEIC",
                creationTs: ts,
                dayKey: dayKey,
                captureTzOffset: 28800,
                pixelWidth: 4000,
                pixelHeight: 3000,
                isFavorite: false,
                isScreenshot: false,
                isLivePhoto: false,
                isUserAdjusted: false,
                canDelete: true,
                lat: lat,
                lng: lng,
                burstId: nil
            )
            let ctx = await enricher1.enrich(dayKey: dayKey, assets: [asset])
            #expect(ctx.placeSummary == "北京市 · 朝阳区")
            #expect(ctx.weather?.condition == "晴")
        }
        #expect(geoExec1.calls == 1)
        #expect(weatherHttp1.calls == 3)
        await db1.close()

        // Run 2: Full Bridge restart (fresh SQLite handle, empty L1 caches) -> replay all 3 days!
        let geoExec2 = CountingGeocodeExecutor { _, _ in
            ResolvedPlacemark(locality: "NEVER", subLocality: "CALLED")
        }
        let weatherHttp2 = CountingWeatherTransport()
        let db2 = ContextSQLiteCache(fileURL: dbURL)
        let enricher2 = DayContextEnricher(
            geocoder: LiveReverseGeocoder(persistentCache: db2, executor: geoExec2, clock: { clock.get() }),
            weatherProvider: LiveOpenMeteoWeatherProvider(persistentCache: db2, transport: weatherHttp2, clock: { clock.get() })
        )

        for (dayKey, ts, lat, lng) in days {
            let asset = PhotoAssetRecord(
                localId: "A-\(dayKey)",
                filename: "IMG.HEIC",
                creationTs: ts,
                dayKey: dayKey,
                captureTzOffset: 28800,
                pixelWidth: 4000,
                pixelHeight: 3000,
                isFavorite: false,
                isScreenshot: false,
                isLivePhoto: false,
                isUserAdjusted: false,
                canDelete: true,
                lat: lat,
                lng: lng,
                burstId: nil
            )
            let ctx = await enricher2.enrich(dayKey: dayKey, assets: [asset])
            #expect(ctx.placeSummary == "北京市 · 朝阳区")
            #expect(ctx.photoPlaces["A-\(dayKey)"] == "朝阳区")
            #expect(ctx.weather?.condition == "晴")
        }
        #expect(geoExec2.calls == 0)
        #expect(weatherHttp2.calls == 0)
    }
}
