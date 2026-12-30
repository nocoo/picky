import Darwin
import Foundation
import SQLite3

private let sqliteTransient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

public struct CachedWeatherRecord: Sendable, Equatable {
    public let result: WeatherLookupResult
    public let isFinalized: Bool
    public let expiresAtMs: Int64?

    public init(result: WeatherLookupResult, isFinalized: Bool, expiresAtMs: Int64?) {
        self.result = result
        self.isFinalized = isFinalized
        self.expiresAtMs = expiresAtMs
    }
}

public struct ContextCacheStats: Sendable, Equatable {
    public let geocodeEntries: Int
    public let weatherEntries: Int
    public let totalGeocodeHits: Int
    public let totalWeatherHits: Int

    public init(geocodeEntries: Int, weatherEntries: Int, totalGeocodeHits: Int, totalWeatherHits: Int) {
        self.geocodeEntries = geocodeEntries
        self.weatherEntries = weatherEntries
        self.totalGeocodeHits = totalGeocodeHits
        self.totalWeatherHits = totalWeatherHits
    }
}

/// Persistent SQLite cache for Bridge reverse-geocoding and Open-Meteo weather results.
public actor ContextSQLiteCache {
    private enum OpenOutcome {
        case opened(OpaquePointer)
        case confirmedCorrupt
        case transientFailure
    }

    private nonisolated(unsafe) var db: OpaquePointer?
    private let fileURL: URL
    private let maxGeocodeEntries: Int
    private let maxWeatherEntries: Int
    private var accessCounter: Int64 = 0
    private var geocodeCount: Int = 0
    private var weatherCount: Int = 0
    private var lastDataVersion: Int64 = -1
    private var stateDirty: Bool = true
    private var sidecarsTightened: Bool = false

    public init(
        fileURL: URL,
        maxGeocodeEntries: Int = 50_000,
        maxWeatherEntries: Int = 50_000,
        busyTimeoutMs: Int32 = 3_000,
        deferOpen: Bool = false
    ) {
        self.fileURL = fileURL
        self.maxGeocodeEntries = max(1, maxGeocodeEntries)
        self.maxWeatherEntries = max(1, maxWeatherEntries)
        if !deferOpen {
            self.db = Self.openOrRecoverDatabase(at: fileURL, busyTimeoutMs: busyTimeoutMs)
            // Keep stateDirty = true so the first write transaction baselines counts and data_version under the write lock.
            self.lastDataVersion = -1
            self.stateDirty = true
        }
    }

    deinit {
        if let db {
            sqlite3_close_v2(db)
        }
    }

    public func openIfNeeded(busyTimeoutMs: Int32 = 3_000) {
        guard db == nil else { return }
        self.db = Self.openOrRecoverDatabase(at: fileURL, busyTimeoutMs: busyTimeoutMs)
        self.lastDataVersion = -1
        self.stateDirty = true
        self.sidecarsTightened = false
    }

    public var isOpen: Bool {
        db != nil
    }

    public func journalMode() -> String? {
        guard let db else { return nil }
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "PRAGMA journal_mode;", -1, &stmt, nil) == SQLITE_OK, let stmt else {
            return nil
        }
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        return columnText(stmt, index: 0)?.lowercased()
    }

    // MARK: - Geocode Cache

    public func getGeocode(
        gridKey: String,
        nowMs: Int64 = ContextSQLiteCache.currentEpochMs()
    ) -> ResolvedPlacemark? {
        guard !Task.isCancelled, let db else { return nil }
        // Finalize SELECT before touching so WAL never tries to upgrade a stale read snapshot (SQLITE_BUSY_SNAPSHOT).
        let pm: ResolvedPlacemark? = {
            let sql = """
            SELECT locality, sub_locality, administrative_area, country, time_zone_id
            FROM geocode_cache
            WHERE grid_key = ?1
            LIMIT 1;
            """
            var stmt: OpaquePointer?
            guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
                return nil
            }
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, index: 1, value: gridKey)
            guard sqlite3_step(stmt) == SQLITE_ROW else {
                return nil
            }
            return ResolvedPlacemark(
                locality: columnText(stmt, index: 0),
                subLocality: columnText(stmt, index: 1),
                administrativeArea: columnText(stmt, index: 2),
                country: columnText(stmt, index: 3),
                thoroughfare: nil,
                areaOfInterest: nil,
                name: nil,
                timeZoneIdentifier: columnText(stmt, index: 4)
            )
        }()
        guard let pm else { return nil }
        touchGeocode(gridKey: gridKey, nowMs: nowMs)
        return pm
    }

    public func putGeocode(
        gridKey: String,
        latBucket: Int,
        lngBucket: Int,
        placemark: ResolvedPlacemark,
        nowMs: Int64 = ContextSQLiteCache.currentEpochMs()
    ) {
        guard !Task.isCancelled, let db else { return }
        let safeNowMs = Self.clampedMs(nowMs)

        guard beginImmediate(db: db) else { return }
        guard syncStateIfExternalWriteDetected(db: db),
              let seq = nextAccessOrder(db: db, nowMs: safeNowMs),
              let existed = rowExists(db: db, table: "geocode_cache", keyColumn: "grid_key", key: gridKey)
        else {
            rollbackTransaction(db: db)
            return
        }

        let sql = """
        INSERT INTO geocode_cache (
            grid_key, lat_bucket, lng_bucket, locality, sub_locality,
            administrative_area, country, time_zone_id,
            created_at, last_accessed_at, hit_count
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1)
        ON CONFLICT(grid_key) DO UPDATE SET
            locality = excluded.locality,
            sub_locality = excluded.sub_locality,
            administrative_area = excluded.administrative_area,
            country = excluded.country,
            time_zone_id = excluded.time_zone_id,
            last_accessed_at = excluded.last_accessed_at;
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            rollbackTransaction(db: db)
            return
        }
        bindText(stmt, index: 1, value: gridKey)
        sqlite3_bind_int64(stmt, 2, Int64(latBucket))
        sqlite3_bind_int64(stmt, 3, Int64(lngBucket))
        bindOptionalText(stmt, index: 4, value: placemark.locality)
        bindOptionalText(stmt, index: 5, value: placemark.subLocality)
        bindOptionalText(stmt, index: 6, value: placemark.administrativeArea)
        bindOptionalText(stmt, index: 7, value: placemark.country)
        bindOptionalText(stmt, index: 8, value: placemark.timeZoneIdentifier)
        sqlite3_bind_int64(stmt, 9, safeNowMs)
        sqlite3_bind_int64(stmt, 10, seq)
        let stepRC = sqlite3_step(stmt)
        sqlite3_finalize(stmt)
        guard stepRC == SQLITE_DONE else {
            rollbackTransaction(db: db)
            return
        }

        if !existed {
            geocodeCount += 1
        }
        if geocodeCount > maxGeocodeEntries {
            guard pruneGeocodeInTransaction(db: db) else {
                rollbackTransaction(db: db)
                return
            }
        }
        if commitTransaction(db: db) {
            tightenSidecarsIfNeeded()
        }
    }

    private func touchGeocode(gridKey: String, nowMs: Int64) {
        guard let db, beginImmediate(db: db) else { return }
        guard syncStateIfExternalWriteDetected(db: db),
              let seq = nextAccessOrder(db: db, nowMs: Self.clampedMs(nowMs))
        else {
            rollbackTransaction(db: db)
            return
        }
        let sql = "UPDATE geocode_cache SET last_accessed_at = ?1, hit_count = hit_count + 1 WHERE grid_key = ?2;"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            rollbackTransaction(db: db)
            return
        }
        sqlite3_bind_int64(stmt, 1, seq)
        bindText(stmt, index: 2, value: gridKey)
        let stepRC = sqlite3_step(stmt)
        sqlite3_finalize(stmt)
        guard stepRC == SQLITE_DONE else {
            rollbackTransaction(db: db)
            return
        }
        _ = commitTransaction(db: db)
    }

    // MARK: - Weather Cache

    public func getWeather(
        cacheKey: String,
        nowMs: Int64 = ContextSQLiteCache.currentEpochMs()
    ) -> WeatherLookupResult? {
        getWeatherRecord(cacheKey: cacheKey, nowMs: nowMs)?.result
    }

    public func getWeatherRecord(
        cacheKey: String,
        nowMs: Int64 = ContextSQLiteCache.currentEpochMs()
    ) -> CachedWeatherRecord? {
        guard !Task.isCancelled, let db else { return nil }
        let safeNowMs = Self.clampedMs(nowMs)
        // Finalize SELECT before touching so WAL never tries to upgrade a stale read snapshot.
        let record: CachedWeatherRecord? = {
            let sql = """
            SELECT weather_code, condition, icon_key, temp_min_c, temp_max_c,
                   precipitation_mm, sunrise, sunset, utc_offset_seconds, time_zone_id,
                   is_finalized, expires_at_ms
            FROM weather_cache
            WHERE cache_key = ?1
            LIMIT 1;
            """
            var stmt: OpaquePointer?
            guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
                return nil
            }
            defer { sqlite3_finalize(stmt) }
            bindText(stmt, index: 1, value: cacheKey)
            guard sqlite3_step(stmt) == SQLITE_ROW else {
                return nil
            }

            let isFinalized = sqlite3_column_int64(stmt, 10) != 0
            let hasExpiresAt = sqlite3_column_type(stmt, 11) != SQLITE_NULL
            let storedExpiresAtMs: Int64? = hasExpiresAt ? sqlite3_column_int64(stmt, 11) : nil
            // Non-finalized records must carry an unexpired expires_at_ms.
            if !isFinalized {
                guard let expMs = storedExpiresAtMs, safeNowMs < expMs else {
                    return nil
                }
            }

            let weatherCode = Int(sqlite3_column_int64(stmt, 0))
            let condition = columnText(stmt, index: 1) ?? "多云"
            let iconKey = columnText(stmt, index: 2) ?? "cloud"
            let tempMinC = sqlite3_column_double(stmt, 3)
            let tempMaxC = sqlite3_column_double(stmt, 4)
            let precip: Double? = sqlite3_column_type(stmt, 5) == SQLITE_NULL ? nil : sqlite3_column_double(stmt, 5)
            let sunrise = columnText(stmt, index: 6)
            let sunset = columnText(stmt, index: 7)
            let utcOffset: Int? = sqlite3_column_type(stmt, 8) == SQLITE_NULL ? nil : Int(sqlite3_column_int64(stmt, 8))
            let tzId = columnText(stmt, index: 9)

            let lookup = WeatherLookupResult(
                weather: DayWeatherInfo(
                    weatherCode: weatherCode,
                    condition: condition,
                    iconKey: iconKey,
                    tempMinC: tempMinC,
                    tempMaxC: tempMaxC,
                    precipitationMm: precip
                ),
                sunrise: sunrise,
                sunset: sunset,
                utcOffsetSeconds: utcOffset,
                timeZoneIdentifier: tzId
            )
            return CachedWeatherRecord(
                result: lookup,
                isFinalized: isFinalized,
                expiresAtMs: isFinalized ? nil : storedExpiresAtMs
            )
        }()
        guard let record else { return nil }
        touchWeather(cacheKey: cacheKey, nowMs: safeNowMs)
        return record
    }

    public func putWeather(
        cacheKey: String,
        dayKey: String,
        latBucket: Int,
        lngBucket: Int,
        result: WeatherLookupResult,
        isFinalized: Bool,
        expiresAtMs: Int64?,
        nowMs: Int64 = ContextSQLiteCache.currentEpochMs()
    ) {
        guard !Task.isCancelled, let db else { return }
        if !isFinalized && expiresAtMs == nil {
            return
        }
        let safeNowMs = Self.clampedMs(nowMs)
        let safeExpiresAtMs = isFinalized ? nil : expiresAtMs.map { Self.clampedMs($0) }

        guard beginImmediate(db: db) else { return }
        guard syncStateIfExternalWriteDetected(db: db),
              let seq = nextAccessOrder(db: db, nowMs: safeNowMs),
              let existed = rowExists(db: db, table: "weather_cache", keyColumn: "cache_key", key: cacheKey)
        else {
            rollbackTransaction(db: db)
            return
        }

        // Never downgrade a finalized historical record back to a non-finalized forecast.
        let sql = """
        INSERT INTO weather_cache (
            cache_key, day_key, lat_bucket, lng_bucket,
            weather_code, condition, icon_key, temp_min_c, temp_max_c,
            precipitation_mm, sunrise, sunset, utc_offset_seconds, time_zone_id,
            is_finalized, expires_at_ms, created_at, last_accessed_at, hit_count
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, 1)
        ON CONFLICT(cache_key) DO UPDATE SET
            weather_code = excluded.weather_code,
            condition = excluded.condition,
            icon_key = excluded.icon_key,
            temp_min_c = excluded.temp_min_c,
            temp_max_c = excluded.temp_max_c,
            precipitation_mm = excluded.precipitation_mm,
            sunrise = excluded.sunrise,
            sunset = excluded.sunset,
            utc_offset_seconds = excluded.utc_offset_seconds,
            time_zone_id = excluded.time_zone_id,
            is_finalized = excluded.is_finalized,
            expires_at_ms = excluded.expires_at_ms,
            last_accessed_at = excluded.last_accessed_at
        WHERE weather_cache.is_finalized = 0 OR excluded.is_finalized = 1;
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            rollbackTransaction(db: db)
            return
        }
        bindText(stmt, index: 1, value: cacheKey)
        bindText(stmt, index: 2, value: dayKey)
        sqlite3_bind_int64(stmt, 3, Int64(latBucket))
        sqlite3_bind_int64(stmt, 4, Int64(lngBucket))
        sqlite3_bind_int64(stmt, 5, Int64(result.weather.weatherCode))
        bindText(stmt, index: 6, value: result.weather.condition)
        bindText(stmt, index: 7, value: result.weather.iconKey)
        sqlite3_bind_double(stmt, 8, result.weather.tempMinC)
        sqlite3_bind_double(stmt, 9, result.weather.tempMaxC)
        if let mm = result.weather.precipitationMm {
            sqlite3_bind_double(stmt, 10, mm)
        } else {
            sqlite3_bind_null(stmt, 10)
        }
        bindOptionalText(stmt, index: 11, value: result.sunrise)
        bindOptionalText(stmt, index: 12, value: result.sunset)
        if let utc = result.utcOffsetSeconds {
            sqlite3_bind_int64(stmt, 13, Int64(utc))
        } else {
            sqlite3_bind_null(stmt, 13)
        }
        bindOptionalText(stmt, index: 14, value: result.timeZoneIdentifier)
        sqlite3_bind_int64(stmt, 15, isFinalized ? 1 : 0)
        if let exp = safeExpiresAtMs {
            sqlite3_bind_int64(stmt, 16, exp)
        } else {
            sqlite3_bind_null(stmt, 16)
        }
        sqlite3_bind_int64(stmt, 17, safeNowMs)
        sqlite3_bind_int64(stmt, 18, seq)
        let stepRC = sqlite3_step(stmt)
        sqlite3_finalize(stmt)
        guard stepRC == SQLITE_DONE else {
            rollbackTransaction(db: db)
            return
        }

        if !existed {
            weatherCount += 1
        }
        if weatherCount > maxWeatherEntries {
            guard pruneWeatherInTransaction(db: db, nowMs: safeNowMs) else {
                rollbackTransaction(db: db)
                return
            }
        }
        if commitTransaction(db: db) {
            tightenSidecarsIfNeeded()
        }
    }

    private func touchWeather(cacheKey: String, nowMs: Int64) {
        guard let db, beginImmediate(db: db) else { return }
        guard syncStateIfExternalWriteDetected(db: db),
              let seq = nextAccessOrder(db: db, nowMs: Self.clampedMs(nowMs))
        else {
            rollbackTransaction(db: db)
            return
        }
        let sql = "UPDATE weather_cache SET last_accessed_at = ?1, hit_count = hit_count + 1 WHERE cache_key = ?2;"
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else {
            rollbackTransaction(db: db)
            return
        }
        sqlite3_bind_int64(stmt, 1, seq)
        bindText(stmt, index: 2, value: cacheKey)
        let stepRC = sqlite3_step(stmt)
        sqlite3_finalize(stmt)
        guard stepRC == SQLITE_DONE else {
            rollbackTransaction(db: db)
            return
        }
        _ = commitTransaction(db: db)
    }

    // MARK: - Diagnostics & Pruning

    public func stats() -> ContextCacheStats {
        guard let db else {
            return ContextCacheStats(geocodeEntries: 0, weatherEntries: 0, totalGeocodeHits: 0, totalWeatherHits: 0)
        }
        let (gCount, gHits) = queryTableStats(db: db, table: "geocode_cache")
        let (wCount, wHits) = queryTableStats(db: db, table: "weather_cache")
        geocodeCount = gCount
        weatherCount = wCount
        return ContextCacheStats(
            geocodeEntries: gCount,
            weatherEntries: wCount,
            totalGeocodeHits: gHits,
            totalWeatherHits: wHits
        )
    }

    public func close() {
        if let db {
            sqlite3_close_v2(db)
            self.db = nil
        }
    }

    private func queryTableStats(db: OpaquePointer, table: String) -> (Int, Int) {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT COUNT(*), COALESCE(SUM(hit_count), 0) FROM \(table);", -1, &stmt, nil) == SQLITE_OK,
              let stmt
        else { return (0, 0) }
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW else { return (0, 0) }
        return (Int(sqlite3_column_int64(stmt, 0)), Int(sqlite3_column_int64(stmt, 1)))
    }

    private func rowExists(db: OpaquePointer, table: String, keyColumn: String, key: String) -> Bool? {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT 1 FROM \(table) WHERE \(keyColumn) = ?1 LIMIT 1;", -1, &stmt, nil) == SQLITE_OK,
              let stmt
        else { return nil }
        defer { sqlite3_finalize(stmt) }
        bindText(stmt, index: 1, value: key)
        let rc = sqlite3_step(stmt)
        if rc == SQLITE_ROW { return true }
        if rc == SQLITE_DONE { return false }
        return nil
    }

    private func beginImmediate(db: OpaquePointer) -> Bool {
        sqlite3_exec(db, "BEGIN IMMEDIATE;", nil, nil, nil) == SQLITE_OK
    }

    private func commitTransaction(db: OpaquePointer) -> Bool {
        // Keep lastDataVersion captured under the write lock; SQLite never increments data_version
        // for this connection's own commit, whereas sampling after COMMIT could swallow a concurrent peer's commit.
        if sqlite3_exec(db, "COMMIT;", nil, nil, nil) == SQLITE_OK {
            return true
        }
        rollbackTransaction(db: db)
        return false
    }

    private func rollbackTransaction(db: OpaquePointer) {
        _ = sqlite3_exec(db, "ROLLBACK;", nil, nil, nil)
        stateDirty = true
    }

    private func syncStateIfExternalWriteDetected(db: OpaquePointer) -> Bool {
        guard let currentVersion = Self.queryDataVersion(db: db) else {
            stateDirty = true
            return false
        }
        guard stateDirty || currentVersion != lastDataVersion else { return true }
        guard let gCount = Self.queryRowCount(db: db, table: "geocode_cache"),
              let wCount = Self.queryRowCount(db: db, table: "weather_cache"),
              let maxOrder = Self.loadMaxAccessOrder(db: db)
        else {
            stateDirty = true
            return false
        }
        geocodeCount = gCount
        weatherCount = wCount
        accessCounter = maxOrder
        lastDataVersion = currentVersion
        stateDirty = false
        return true
    }

    private func tightenSidecarsIfNeeded() {
        guard !sidecarsTightened else { return }
        let walExists = FileManager.default.fileExists(atPath: fileURL.path + "-wal")
        let shmExists = FileManager.default.fileExists(atPath: fileURL.path + "-shm")
        Self.tightenPermissions(at: fileURL)
        if walExists && shmExists {
            sidecarsTightened = true
        }
    }

    private func pruneGeocodeInTransaction(db: OpaquePointer) -> Bool {
        let excess = geocodeCount - maxGeocodeEntries
        guard excess > 0 else { return true }
        guard let deleted = deleteOldest(db: db, table: "geocode_cache", keyColumn: "grid_key", limit: excess) else {
            return false
        }
        geocodeCount = max(0, geocodeCount - deleted)
        return true
    }

    private func pruneWeatherInTransaction(db: OpaquePointer, nowMs: Int64) -> Bool {
        // Purge expired forecasts before evicting valid historical records by LRU.
        var expStmt: OpaquePointer?
        guard sqlite3_prepare_v2(
            db,
            "DELETE FROM weather_cache WHERE is_finalized = 0 AND (expires_at_ms IS NULL OR expires_at_ms <= ?1);",
            -1,
            &expStmt,
            nil
        ) == SQLITE_OK, let expStmt else {
            return false
        }
        sqlite3_bind_int64(expStmt, 1, nowMs)
        let expRC = sqlite3_step(expStmt)
        sqlite3_finalize(expStmt)
        guard expRC == SQLITE_DONE else { return false }

        let expiredRemoved = Int(sqlite3_changes(db))
        weatherCount = max(0, weatherCount - expiredRemoved)

        let excess = weatherCount - maxWeatherEntries
        guard excess > 0 else { return true }
        guard let deleted = deleteOldest(db: db, table: "weather_cache", keyColumn: "cache_key", limit: excess) else {
            return false
        }
        weatherCount = max(0, weatherCount - deleted)
        return true
    }

    private func deleteOldest(db: OpaquePointer, table: String, keyColumn: String, limit: Int) -> Int? {
        let delSql = """
        DELETE FROM \(table)
        WHERE \(keyColumn) IN (
            SELECT \(keyColumn) FROM \(table)
            ORDER BY last_accessed_at ASC, \(keyColumn) ASC
            LIMIT ?1
        );
        """
        var dStmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, delSql, -1, &dStmt, nil) == SQLITE_OK, let dStmt else { return nil }
        defer { sqlite3_finalize(dStmt) }
        sqlite3_bind_int64(dStmt, 1, Int64(limit))
        guard sqlite3_step(dStmt) == SQLITE_DONE else { return nil }
        return Int(sqlite3_changes(db))
    }

    private func nextAccessOrder(db: OpaquePointer, nowMs: Int64) -> Int64? {
        // Re-compact monotonic LRU counter before it can approach Int64.max.
        if accessCounter >= Int64.max - 1_000 {
            guard recompactAccessOrders(db: db) else { return nil }
        }
        let safeFloor = min(max(0, nowMs), Int64.max - 1_000_000)
        if accessCounter < safeFloor {
            accessCounter = safeFloor
        } else {
            let (next, overflow) = accessCounter.addingReportingOverflow(1)
            if overflow {
                guard recompactAccessOrders(db: db) else { return nil }
                let (retry, retryOverflow) = accessCounter.addingReportingOverflow(1)
                if retryOverflow { return nil }
                accessCounter = retry
            } else {
                accessCounter = next
            }
        }
        return accessCounter
    }

    private func recompactAccessOrders(db: OpaquePointer) -> Bool {
        let sql = """
        SAVEPOINT recompact_lru;
        WITH ordered AS (
            SELECT grid_key, ROW_NUMBER() OVER (ORDER BY last_accessed_at ASC, grid_key ASC) AS rn
            FROM geocode_cache
        )
        UPDATE geocode_cache
        SET last_accessed_at = (SELECT rn FROM ordered WHERE ordered.grid_key = geocode_cache.grid_key);
        WITH ordered AS (
            SELECT cache_key, ROW_NUMBER() OVER (ORDER BY last_accessed_at ASC, cache_key ASC) AS rn
            FROM weather_cache
        )
        UPDATE weather_cache
        SET last_accessed_at = (SELECT rn FROM ordered WHERE ordered.cache_key = weather_cache.cache_key);
        RELEASE SAVEPOINT recompact_lru;
        """
        guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else {
            _ = sqlite3_exec(db, "ROLLBACK TO SAVEPOINT recompact_lru; RELEASE SAVEPOINT recompact_lru;", nil, nil, nil)
            return false
        }
        guard let maxOrder = Self.loadMaxAccessOrder(db: db) else {
            return false
        }
        accessCounter = maxOrder
        return true
    }

    public static func currentEpochMs() -> Int64 {
        clampedEpochMs(from: Date().timeIntervalSince1970)
    }

    /// Safely converts a finite TimeInterval (seconds) to clamped Int64 milliseconds without trapping on NaN/infinity/overflow.
    public static func epochMs(from seconds: TimeInterval) -> Int64? {
        guard seconds.isFinite else { return nil }
        let ms = (seconds * 1000.0).rounded()
        guard ms.isFinite else { return nil }
        let maxSafe = Double(Int64.max - 1_000_000)
        if ms <= 0 { return 0 }
        if ms >= maxSafe { return Int64.max - 1_000_000 }
        return Int64(ms)
    }

    public static func clampedEpochMs(from seconds: TimeInterval) -> Int64 {
        if let ms = epochMs(from: seconds) {
            return ms
        }
        return (!seconds.isNaN && seconds > 0) ? (Int64.max - 1_000_000) : 0
    }

    private static func clampedMs(_ value: Int64) -> Int64 {
        // Cap below Int64.max - 1_000_000 so subsequent monotonic increments never overflow.
        min(max(0, value), Int64.max - 1_000_000)
    }

    private static func queryDataVersion(db: OpaquePointer) -> Int64? {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "PRAGMA data_version;", -1, &stmt, nil) == SQLITE_OK, let stmt else {
            return nil
        }
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        return sqlite3_column_int64(stmt, 0)
    }

    // MARK: - SQLite Helpers & Initialization

    private func bindText(_ stmt: OpaquePointer, index: Int32, value: String) {
        sqlite3_bind_text(stmt, index, value, -1, sqliteTransient)
    }

    private func bindOptionalText(_ stmt: OpaquePointer, index: Int32, value: String?) {
        if let value {
            sqlite3_bind_text(stmt, index, value, -1, sqliteTransient)
        } else {
            sqlite3_bind_null(stmt, index)
        }
    }

    private func columnText(_ stmt: OpaquePointer, index: Int32) -> String? {
        guard sqlite3_column_type(stmt, index) != SQLITE_NULL,
              let ptr = sqlite3_column_text(stmt, index)
        else { return nil }
        return String(cString: ptr)
    }

    private static func queryRowCount(db: OpaquePointer?, table: String) -> Int? {
        guard let db else { return nil }
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT COUNT(*) FROM \(table);", -1, &stmt, nil) == SQLITE_OK, let stmt else {
            return nil
        }
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        return Int(sqlite3_column_int64(stmt, 0))
    }

    private static func loadMaxAccessOrder(db: OpaquePointer?) -> Int64? {
        guard let db else { return nil }
        let sql = """
        SELECT MAX(v) FROM (
            SELECT COALESCE(MAX(last_accessed_at), 0) AS v FROM geocode_cache
            UNION ALL
            SELECT COALESCE(MAX(last_accessed_at), 0) AS v FROM weather_cache
        );
        """
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return nil }
        defer { sqlite3_finalize(stmt) }
        guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
        return sqlite3_column_int64(stmt, 0)
    }

    private static func openOrRecoverDatabase(at url: URL, busyTimeoutMs: Int32) -> OpaquePointer? {
        let dir = url.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)

        switch openAndInitialize(at: url, busyTimeoutMs: busyTimeoutMs) {
        case .opened(let db):
            return db
        case .transientFailure:
            // Never quarantine or touch database files on transient BUSY/LOCKED/IOERR failures.
            return nil
        case .confirmedCorrupt:
            break
        }

        // Hold an exclusive advisory lock during recovery so concurrent instances cannot race.
        let lockPath = dir.appendingPathComponent(".\(url.lastPathComponent).recover.lock").path
        let lockFd = Darwin.open(lockPath, O_CREAT | O_RDWR | O_CLOEXEC, S_IRUSR | S_IWUSR)
        guard lockFd >= 0 else { return nil }
        defer {
            flock(lockFd, LOCK_UN)
            Darwin.close(lockFd)
        }
        guard flock(lockFd, LOCK_EX | LOCK_NB) == 0 else {
            return nil
        }

        switch openAndInitialize(at: url, busyTimeoutMs: busyTimeoutMs) {
        case .opened(let db):
            return db
        case .transientFailure:
            return nil
        case .confirmedCorrupt:
            break
        }

        let ts = Int64(Date().timeIntervalSince1970)
        let suffixId = String(UUID().uuidString.prefix(8)).lowercased()
        let backup = dir.appendingPathComponent("\(url.lastPathComponent).corrupt.\(ts)-\(suffixId).bak")
        do {
            try FileManager.default.moveItem(at: url, to: backup)
        } catch {
            // Stop immediately if quarantining main DB fails so -wal/-shm sidecars are never orphaned/deleted.
            return nil
        }
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: backup.path)
        for suffix in ["-wal", "-shm"] {
            let sidecar = URL(fileURLWithPath: url.path + suffix)
            try? FileManager.default.removeItem(at: sidecar)
        }

        if case .opened(let db) = openAndInitialize(at: url, busyTimeoutMs: busyTimeoutMs) {
            return db
        }
        return nil
    }

    private static func isCorruptionCode(_ code: Int32) -> Bool {
        let base = code & 0xFF
        return base == SQLITE_CORRUPT || base == SQLITE_NOTADB
    }

    private static func openAndInitialize(at url: URL, busyTimeoutMs: Int32) -> OpenOutcome {
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
        let openRC = sqlite3_open_v2(url.path, &handle, flags, nil)
        guard openRC == SQLITE_OK, let db = handle else {
            if let handle { sqlite3_close_v2(handle) }
            return isCorruptionCode(openRC) ? .confirmedCorrupt : .transientFailure
        }

        sqlite3_busy_timeout(db, busyTimeoutMs)

        let setupSQL = """
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=NORMAL;
        PRAGMA temp_store=MEMORY;
        CREATE TABLE IF NOT EXISTS geocode_cache (
            grid_key TEXT PRIMARY KEY,
            lat_bucket INTEGER NOT NULL,
            lng_bucket INTEGER NOT NULL,
            locality TEXT,
            sub_locality TEXT,
            administrative_area TEXT,
            country TEXT,
            time_zone_id TEXT,
            created_at INTEGER NOT NULL,
            last_accessed_at INTEGER NOT NULL,
            hit_count INTEGER NOT NULL DEFAULT 1
        );
        CREATE INDEX IF NOT EXISTS idx_geocode_lru ON geocode_cache(last_accessed_at ASC);
        CREATE TABLE IF NOT EXISTS weather_cache (
            cache_key TEXT PRIMARY KEY,
            day_key TEXT NOT NULL,
            lat_bucket INTEGER NOT NULL,
            lng_bucket INTEGER NOT NULL,
            weather_code INTEGER NOT NULL,
            condition TEXT NOT NULL,
            icon_key TEXT NOT NULL,
            temp_min_c REAL NOT NULL,
            temp_max_c REAL NOT NULL,
            precipitation_mm REAL,
            sunrise TEXT,
            sunset TEXT,
            utc_offset_seconds INTEGER,
            time_zone_id TEXT,
            is_finalized INTEGER NOT NULL,
            expires_at_ms INTEGER,
            created_at INTEGER NOT NULL,
            last_accessed_at INTEGER NOT NULL,
            hit_count INTEGER NOT NULL DEFAULT 1,
            CHECK ((is_finalized = 1 AND expires_at_ms IS NULL) OR (is_finalized = 0 AND expires_at_ms IS NOT NULL))
        );
        CREATE INDEX IF NOT EXISTS idx_weather_lru ON weather_cache(last_accessed_at ASC);
        CREATE INDEX IF NOT EXISTS idx_weather_day ON weather_cache(day_key);
        CREATE INDEX IF NOT EXISTS idx_weather_expiry ON weather_cache(is_finalized, expires_at_ms);
        """

        let execRC = sqlite3_exec(db, setupSQL, nil, nil, nil)
        guard execRC == SQLITE_OK else {
            let extCode = sqlite3_errcode(db)
            sqlite3_close_v2(db)
            return (isCorruptionCode(execRC) || isCorruptionCode(extCode)) ? .confirmedCorrupt : .transientFailure
        }

        switch verifyQuickCheck(db: db) {
        case .ok:
            tightenPermissions(at: url)
            return .opened(db)
        case .corrupt:
            sqlite3_close_v2(db)
            return .confirmedCorrupt
        case .transientError:
            sqlite3_close_v2(db)
            return .transientFailure
        }
    }

    private enum QuickCheckResult {
        case ok
        case corrupt
        case transientError
    }

    private static func verifyQuickCheck(db: OpaquePointer) -> QuickCheckResult {
        var stmt: OpaquePointer?
        let prepRC = sqlite3_prepare_v2(db, "PRAGMA quick_check(1);", -1, &stmt, nil)
        guard prepRC == SQLITE_OK, let stmt else {
            return isCorruptionCode(prepRC) ? .corrupt : .transientError
        }
        defer { sqlite3_finalize(stmt) }
        let stepRC = sqlite3_step(stmt)
        if stepRC == SQLITE_ROW, let ptr = sqlite3_column_text(stmt, 0) {
            return String(cString: ptr).lowercased() == "ok" ? .ok : .corrupt
        }
        return isCorruptionCode(stepRC) ? .corrupt : .transientError
    }

    private static func tightenPermissions(at url: URL) {
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
        for suffix in ["-wal", "-shm"] {
            let path = url.path + suffix
            if FileManager.default.fileExists(atPath: path) {
                try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: path)
            }
        }
    }
}
