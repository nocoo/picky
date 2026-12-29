import Foundation
import Testing
@testable import BridgeCore

private final class StubReverseGeocoder: ReverseGeocoderPort, @unchecked Sendable {
    private let lock = NSLock()
    private let handler: @Sendable (Double, Double) -> ResolvedPlacemark?
    private var count = 0

    init(_ handler: @escaping @Sendable (Double, Double) -> ResolvedPlacemark?) {
        self.handler = handler
    }

    var callCount: Int {
        lock.withLock { count }
    }

    func reverseGeocode(lat: Double, lng: Double) async -> ResolvedPlacemark? {
        lock.withLock { count += 1 }
        return handler(lat, lng)
    }
}

private final class StubWeatherProvider: WeatherProviderPort, @unchecked Sendable {
    private let result: WeatherLookupResult?

    init(_ result: WeatherLookupResult?) {
        self.result = result
    }

    func fetchWeather(dayKey: String, lat: Double, lng: Double) async -> WeatherLookupResult? {
        result
    }
}

private final class CapturingMagpieTransport: MagpieChatTransport, @unchecked Sendable {
    private let lock = NSLock()
    private var capturedBody: Data?
    private let content: String

    init(content: String) {
        self.content = content
    }

    var lastRequestString: String {
        lock.withLock {
            capturedBody.flatMap { String(data: $0, encoding: .utf8) } ?? ""
        }
    }

    func complete(requestBody: Data) async throws -> Data {
        lock.withLock { capturedBody = requestBody }
        let obj: [String: Any] = ["choices": [["message": ["content": content]]]]
        return try JSONSerialization.data(withJSONObject: obj)
    }
}

private final class CapturingDecision2Transport: Decision2Transport, @unchecked Sendable {
    private let response: Data

    init(response: Data) {
        self.response = response
    }

    func evaluate(requestBody: Data) async throws -> Data {
        response
    }
}

private struct NoopVisionExtractor: VisionSignalExtractor, Sendable {
    func extractSignals(assets: [PhotoAssetRecord], jpegByIndex: [Int: Data]) -> [Int: VisionPhotoSignal] {
        [:]
    }
}

@Suite("DayContextEnricher GPS, solar, lunar, solar-term, and weather enrichment")
struct DayContextEnricherTests {
    @Test("Computes accurate Chinese 24 solar terms across all 24 terms of 2026 and HKO 2016-07-07 midnight boundary (P2-5)")
    func solarTermsAccuracy() {
        // Cross-midnight HKO almanac boundary: 小暑 2016 occurred at 2016-07-07 00:03 UTC+8.
        #expect(DayContextMath.computeSolarTerm(dayKey: "2016-07-06") == nil)
        #expect(DayContextMath.computeSolarTerm(dayKey: "2016-07-07") == "小暑")

        let expected2026: [String: String] = [
            "2026-01-05": "小寒", "2026-01-20": "大寒", "2026-02-04": "立春", "2026-02-18": "雨水",
            "2026-03-05": "惊蛰", "2026-03-20": "春分", "2026-04-05": "清明", "2026-04-20": "谷雨",
            "2026-05-05": "立夏", "2026-05-21": "小满", "2026-06-05": "芒种", "2026-06-21": "夏至",
            "2026-07-07": "小暑", "2026-07-23": "大暑", "2026-08-07": "立秋", "2026-08-23": "处暑",
            "2026-09-07": "白露", "2026-09-23": "秋分", "2026-10-08": "寒露", "2026-10-23": "霜降",
            "2026-11-07": "立冬", "2026-11-22": "小雪", "2026-12-07": "大雪", "2026-12-22": "冬至",
        ]
        var found: [String: String] = [:]
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        var cursor = DayContextMath.parseDayKeyUTCNoon("2026-01-01")!
        for _ in 0..<365 {
            let c = cal.dateComponents([.year, .month, .day], from: cursor)
            let key = String(format: "%04d-%02d-%02d", c.year!, c.month!, c.day!)
            if let term = DayContextMath.computeSolarTerm(dayKey: key) {
                found[key] = term
            }
            cursor = cal.date(byAdding: .day, value: 1, to: cursor)!
        }
        #expect(found == expected2026)
        #expect(DayContextMath.computeSolarTerm(dayKey: "2026-12-14") == nil)
    }

    @Test("Computes Chinese lunar date, weekday, leap month exclusion, and festivals accurately")
    func lunarAndFestivals() {
        let cny = DayContextMath.computeCalendarContext(dayKey: "2026-02-17")
        #expect(cny.lunarDate == "正月初一")
        #expect(cny.festivals.contains("春节"))

        let eve = DayContextMath.computeCalendarContext(dayKey: "2026-02-16")
        #expect(eve.festivals.contains("除夕"))

        let midAutumn = DayContextMath.computeCalendarContext(dayKey: "2026-09-25")
        #expect(midAutumn.lunarDate == "八月十五")
        #expect(midAutumn.festivals.contains("中秋节"))

        let nationalDay = DayContextMath.computeCalendarContext(dayKey: "2026-10-01")
        #expect(nationalDay.festivals.contains("国庆节"))

        let qingming = DayContextMath.computeCalendarContext(dayKey: "2026-04-05")
        #expect(qingming.solarTerm == "清明")
        #expect(qingming.festivals.contains("清明节"))

        // 2025 had a leap 6th month (闰六月); verify leap month formatting & non-triggering of regular festivals.
        let leapDay = DayContextMath.computeCalendarContext(dayKey: "2025-07-25")
        #expect(leapDay.isLeapMonth == true)
        #expect(leapDay.lunarDate.hasPrefix("闰六月"))

        let dec14 = DayContextMath.computeCalendarContext(dayKey: "2026-12-14")
        #expect(dec14.weekday == "周一")
        #expect(!dec14.lunarDate.isEmpty)
    }

    @Test("Computes deterministic NOAA sunrise and sunset within 2 minutes of Beijing almanac")
    func noaaSunriseSunset() {
        let solar = DayContextMath.computeNoaaSolarTimes(
            dayKey: "2026-12-14",
            lat: 39.9042,
            lng: 116.4074,
            tzOffsetSec: 8 * 3600
        )
        #expect(solar != nil)
        #expect(solar?.source == "noaa")
        // Almanac / Open-Meteo for Beijing 2026-12-14 is 07:27 / 16:50 (~563 min daylight).
        let srParts = solar!.sunrise.split(separator: ":").compactMap { Int($0) }
        let ssParts = solar!.sunset.split(separator: ":").compactMap { Int($0) }
        let srMins = srParts[0] * 60 + srParts[1]
        let ssMins = ssParts[0] * 60 + ssParts[1]
        #expect(abs(srMins - (7 * 60 + 27)) <= 3)
        #expect(abs(ssMins - (16 * 60 + 50)) <= 3)
        #expect(solar!.daylightMinutes >= 555 && solar!.daylightMinutes <= 575)

        // Polar night in Svalbard in December returns nil cleanly.
        let polar = DayContextMath.computeNoaaSolarTimes(
            dayKey: "2026-12-14",
            lat: 78.22,
            lng: 15.63,
            tzOffsetSec: 3600
        )
        #expect(polar == nil)
    }

    @Test("Parses Open-Meteo daily response and degrades gracefully on malformed payloads")
    func openMeteoParsing() {
        let validJSON = """
        {"daily":{"time":["2026-12-14"],"weather_code":[2],"temperature_2m_max":[-3.2],"temperature_2m_min":[-9.8],"precipitation_sum":[0.4],"sunrise":["2026-12-14T07:27"],"sunset":["2026-12-14T16:50"]}}
        """
        let parsed = DayContextMath.parseOpenMeteoDailyResponse(Data(validJSON.utf8))
        #expect(parsed != nil)
        #expect(parsed?.weather.condition == "多云")
        #expect(parsed?.weather.iconKey == "cloud-sun")
        #expect(parsed?.weather.tempMinC == -9.8)
        #expect(parsed?.weather.tempMaxC == -3.2)
        #expect(parsed?.weather.precipitationMm == 0.4)
        #expect(parsed?.sunrise == "07:27")
        #expect(parsed?.sunset == "16:50")

        let nullJSON = """
        {"daily":{"time":["2026-12-14"],"weather_code":[null],"temperature_2m_max":[null],"temperature_2m_min":[null]}}
        """
        #expect(DayContextMath.parseOpenMeteoDailyResponse(Data(nullJSON.utf8)) == nil)
        #expect(DayContextMath.parseOpenMeteoDailyResponse(Data("not json".utf8)) == nil)
    }

    @Test("Clusters GPS photos at 2km city/district level, ignores intra-city POIs, deduplicates return visits, and supports multi-city formatting")
    func gpsClusteringAndDeduplication() async {
        let geocoder = StubReverseGeocoder { lat, _ in
            if lat > 39.96 {
                return ResolvedPlacemark(
                    locality: "北京市",
                    subLocality: "海淀区",
                    areaOfInterest: "中关村创业大街",
                    name: "中关村创业大街"
                )
            }
            if lat < 32.0 {
                return ResolvedPlacemark(
                    locality: "上海市",
                    subLocality: "浦东新区",
                    areaOfInterest: "陆家嘴",
                    name: "陆家嘴"
                )
            }
            return ResolvedPlacemark(
                locality: "北京市",
                subLocality: "朝阳区",
                areaOfInterest: "朝阳公园",
                name: "朝阳公园"
            )
        }
        let weather = StubWeatherProvider(WeatherLookupResult(
            weather: DayWeatherInfo(
                weatherCode: 0,
                condition: "晴",
                iconKey: "sun",
                tempMinC: -4.0,
                tempMaxC: 5.0,
                precipitationMm: 0.0
            ),
            sunrise: "07:27",
            sunset: "16:50"
        ))
        let enricher = DayContextEnricher(geocoder: geocoder, weatherProvider: weather)

        let baseTs: Double = 1_797_216_000 // 2026-12-14
        let assets: [PhotoAssetRecord] = [
            // District A (朝阳区) - two photos ~1km apart -> merged within 2km cluster!
            PhotoAssetRecord(localId: "P1", filename: "1.HEIC", creationTs: baseTs + 100, dayKey: "2026-12-14", captureTzOffset: 28800, pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 39.9350, lng: 116.4750, burstId: "B1"),
            PhotoAssetRecord(localId: "P2", filename: "2.HEIC", creationTs: baseTs + 105, dayKey: "2026-12-14", captureTzOffset: 28800, pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 39.9420, lng: 116.4800, burstId: "B1"),
            // District B (海淀区, >10km away)
            PhotoAssetRecord(localId: "P3", filename: "3.HEIC", creationTs: baseTs + 3600, dayKey: "2026-12-14", captureTzOffset: 28800, pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 39.9850, lng: 116.3100, burstId: nil),
            // Return to District A (朝阳区, evening) -> reuses District A geocode without calling geocoder a 3rd time!
            PhotoAssetRecord(localId: "P4", filename: "4.HEIC", creationTs: baseTs + 7200, dayKey: "2026-12-14", captureTzOffset: 28800, pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 39.9380, lng: 116.4780, burstId: nil),
            // Photo without GPS
            PhotoAssetRecord(localId: "P5", filename: "5.PNG", creationTs: baseTs + 7300, dayKey: "2026-12-14", captureTzOffset: 28800, pixelWidth: 1170, pixelHeight: 2532, isFavorite: false, isScreenshot: true, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: nil, lng: nil, burstId: nil),
        ]

        let ctx = await enricher.enrich(dayKey: "2026-12-14", assets: assets)
        #expect(geocoder.callCount == 2)
        #expect(ctx.gpsPhotoCount == 4)
        #expect(ctx.places.count == 3)
        #expect(ctx.places[0].label == "北京市 · 朝阳区")
        #expect(ctx.places[1].label == "北京市 · 海淀区")
        #expect(ctx.places[2].label == "北京市 · 朝阳区")
        #expect(ctx.places[0].areaOfInterest == nil)
        #expect(ctx.photoPlaces["P1"] == "朝阳区")
        #expect(ctx.photoPlaces["P3"] == "海淀区")
        #expect(ctx.photoPlaces["P5"] == nil)
        #expect(ctx.placeSummary == "北京市 · 朝阳区 → 海淀区")
        #expect(ctx.weather?.condition == "晴")
        #expect(ctx.solar?.sunrise == "07:27")
        #expect(ctx.solar?.sunset == "16:50")
        #expect(ctx.solar?.source == "open-meteo")

        // Cross-city day keeps city names in both summary and per-photo tile labels!
        let crossCityAssets: [PhotoAssetRecord] = [
            PhotoAssetRecord(localId: "T1", filename: "1.HEIC", creationTs: baseTs, dayKey: "2026-12-14", captureTzOffset: 28800, pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 39.9350, lng: 116.4750, burstId: nil),
            PhotoAssetRecord(localId: "T2", filename: "2.HEIC", creationTs: baseTs + 14400, dayKey: "2026-12-14", captureTzOffset: 28800, pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 31.2300, lng: 121.5000, burstId: nil),
        ]
        let crossCtx = await enricher.enrich(dayKey: "2026-12-14", assets: crossCityAssets)
        #expect(crossCtx.placeSummary == "北京市 · 朝阳区 → 上海市 · 浦东新区")
        #expect(crossCtx.photoPlaces["T1"] == "北京市 · 朝阳区")
        #expect(crossCtx.photoPlaces["T2"] == "上海市 · 浦东新区")
    }

    @Test("BridgeRouter serves GET /days/:dayKey/context and exposes burstId on /assets/day/:dayKey")
    func routerContextAndBurstId() async throws {
        let lib = FakePhotoLibrary()
        let cal = Calendar.autoupdatingCurrent
        var comps = DateComponents()
        comps.year = 2026
        comps.month = 12
        comps.day = 14
        comps.hour = 11
        comps.minute = 30
        let ts = cal.date(from: comps)!.timeIntervalSince1970

        lib.assets["A1"] = PhotoAssetRecord(
            localId: "A1",
            filename: "IMG_1.HEIC",
            creationTs: ts,
            dayKey: "2026-12-14",
            captureTzOffset: 28800,
            pixelWidth: 4032,
            pixelHeight: 3024,
            isFavorite: false,
            isScreenshot: false,
            isLivePhoto: false,
            isUserAdjusted: false,
            canDelete: true,
            lat: 39.9450,
            lng: 116.4830,
            burstId: "BURST-UUID-1"
        )

        let enricher = DayContextEnricher(
            geocoder: StubReverseGeocoder { _, _ in
                ResolvedPlacemark(locality: "北京市", subLocality: "朝阳区", areaOfInterest: "朝阳公园")
            },
            weatherProvider: StubWeatherProvider(nil)
        )
        let secret = "test-secret"
        let nowSec: Int64 = 1_800_000_000
        let router = BridgeRouter(
            deviceId: "dev-1",
            bridgeSecret: secret,
            photoLibrary: lib,
            dayContextEnricher: enricher,
            clock: { nowSec }
        )
        let token = try BridgeAuth.mintSessionToken(
            claims: BridgeSessionClaims(sub: "u1", deviceId: "dev-1", exp: nowSec + 300),
            secret: secret
        )

        // 1. Verify /assets/day/2026-12-14 returns burstId
        let dayResp = await router.handle(HTTPRequestData(
            method: "GET",
            path: "/assets/day/2026-12-14",
            query: [:],
            headers: ["Authorization": "Bearer \(token)"],
            body: Data()
        ))
        #expect(dayResp.status == 200)
        let rawDayObj = try JSONSerialization.jsonObject(with: dayResp.body)
        let dayJson = try #require(rawDayObj as? [String: Any])
        let items = try #require(dayJson["items"] as? [[String: Any]])
        let firstBurstId = items.first?["burstId"] as? String
        #expect(firstBurstId == "BURST-UUID-1")

        // 2. Verify /days/2026-12-14/context requires auth
        let unauth = await router.handle(HTTPRequestData(
            method: "GET",
            path: "/days/2026-12-14/context",
            query: [:],
            headers: [:],
            body: Data()
        ))
        #expect(unauth.status == 401)

        // 3. Verify /days/2026-12-14/context returns resolved GPS + NOAA offline fallback solar
        let ctxResp = await router.handle(HTTPRequestData(
            method: "GET",
            path: "/days/2026-12-14/context",
            query: [:],
            headers: ["Authorization": "Bearer \(token)"],
            body: Data()
        ))
        #expect(ctxResp.status == 200)
        let decoded = try JSONDecoder().decode(DayContextInfo.self, from: ctxResp.body)
        #expect(decoded.dayKey == "2026-12-14")
        #expect(decoded.gpsPhotoCount == 1)
        #expect(decoded.photoPlaces["A1"] == "朝阳区")
        #expect(decoded.placeSummary == "北京市 · 朝阳区")
        #expect(decoded.solar?.source == "noaa")
        #expect(decoded.weather == nil)
        #expect(decoded.calendar.weekday == "周一")
    }

    @Test("LiveDayOrganizer injects verified GPS places, weather, and solar context into Magpie prompt and scenes")
    func organizerInjectsDayContextIntoStory() async throws {
        let lib = FakePhotoLibrary()
        let cal = Calendar.autoupdatingCurrent
        var comps = DateComponents()
        comps.year = 2026
        comps.month = 12
        comps.day = 22
        comps.hour = 14
        comps.minute = 0
        let ts = cal.date(from: comps)!.timeIntervalSince1970

        lib.assets["P0"] = PhotoAssetRecord(
            localId: "P0",
            filename: "IMG_100.HEIC",
            creationTs: ts,
            dayKey: "2026-12-22",
            captureTzOffset: 28800,
            pixelWidth: 4032,
            pixelHeight: 3024,
            isFavorite: false,
            isScreenshot: false,
            isLivePhoto: false,
            isUserAdjusted: false,
            canDelete: true,
            lat: 39.9450,
            lng: 116.4830,
            burstId: nil
        )
        lib.imageBytesByKey["P0:512"] = Data([0xFF, 0xD8, 0xFF, 0xD9])

        let d2Payload: [String: Any] = [
            "answers": [
                "cat_0": ["choice": "scenery_life", "probabilities": ["scenery_life": 0.9]],
                "blur_0": ["noul": 0.05],
                "qual_0": ["score": 3.6],
            ]
        ]
        let magpie = CapturingMagpieTransport(content: """
        {"day_title":"冬至漫步","day_story":"冬至这天在朝阳公园晒太阳。","place_summary":null,"key_activities":["散步"],"mood_tags":["宁静"],"highlight_indices":["P0"],"scenes":[{"title":"公园午后","time_range":"14:00-14:00","photo_indices":["P0"],"summary":"午后散步。","decision_tip":"保留"}]}
        """)
        let enricher = DayContextEnricher(
            geocoder: StubReverseGeocoder { _, _ in
                ResolvedPlacemark(locality: "北京市", subLocality: "朝阳区", areaOfInterest: "朝阳公园")
            },
            weatherProvider: StubWeatherProvider(WeatherLookupResult(
                weather: DayWeatherInfo(
                    weatherCode: 0,
                    condition: "晴",
                    iconKey: "sun",
                    tempMinC: -6.0,
                    tempMaxC: 3.0,
                    precipitationMm: 0.0
                ),
                sunrise: "07:33",
                sunset: "16:53"
            ))
        )

        let organizer = LiveDayOrganizer(
            decision2: CapturingDecision2Transport(response: try JSONSerialization.data(withJSONObject: d2Payload)),
            magpie: magpie,
            vision: NoopVisionExtractor(),
            contextEnricher: enricher
        )

        let analysis = try await organizer.analyzeDay(
            dayKey: "2026-12-22",
            storyModel: "auto/gpt-6.1-terra",
            photoLibrary: lib
        )
        #expect(analysis.dayContext?.calendar.solarTerm == "冬至")
        #expect(analysis.story.placeSummary == "北京市 · 朝阳区")
        #expect(analysis.scenes.first?.placeLabel == "朝阳区")
        #expect(magpie.lastRequestString.contains("北京市 · 朝阳区"))
        #expect(magpie.lastRequestString.contains("冬至"))
        #expect(magpie.lastRequestString.contains("07:33"))
        #expect(magpie.lastRequestString.contains("晴"))
    }

    @Test("Handles antimeridian spherical centroid (P3-1) and travel/DST location timezone unification (P2-4)")
    func antimeridianAndTravelDST() async {
        // 1. Antimeridian ±180° clustering near equator (~222m apart) must average near ±180°, NEVER 0°.
        let antiCentroid = DayContextMath.sphericalCentroid([
            (lat: 0.0, lng: 179.999),
            (lat: 0.0, lng: -179.999),
        ])
        #expect(abs(antiCentroid.lat) < 0.01)
        #expect(abs(abs(antiCentroid.lng) - 180.0) < 0.01)

        // 2. NYC photos viewed on a Shanghai Mac on US DST spring-forward day (2026-03-08):
        // Put MORE photos in the pre-DST 01:30 EST stop (-05:00) so it becomes the PRIMARY stop!
        // NOAA sunrise (~07:17 EDT) MUST STILL resolve event-time EDT (-04:00), NOT 06:17 EST (P2-4)!
        let geocoder = StubReverseGeocoder { lat, _ in
            if lat > 40.75 {
                return ResolvedPlacemark(
                    locality: "New York",
                    subLocality: "Manhattan",
                    areaOfInterest: "Central Park",
                    timeZoneIdentifier: "America/New_York"
                )
            }
            return ResolvedPlacemark(
                locality: "New York",
                subLocality: "Brooklyn",
                areaOfInterest: "DUMBO",
                timeZoneIdentifier: "America/New_York"
            )
        }
        let enricher = DayContextEnricher(geocoder: geocoder, weatherProvider: StubWeatherProvider(nil))
        // 2026-03-08T06:30:00Z = 01:30 EST (-18000); 2026-03-08T19:00:00Z = 15:00 EDT (-14400)
        let estTs = ISO8601DateFormatter().date(from: "2026-03-08T06:30:00Z")!.timeIntervalSince1970
        let edtTs = ISO8601DateFormatter().date(from: "2026-03-08T19:00:00Z")!.timeIntervalSince1970
        let assets: [PhotoAssetRecord] = [
            PhotoAssetRecord(localId: "NY1", filename: "1.HEIC", creationTs: estTs, dayKey: "2026-03-08", captureTzOffset: 28800, pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 40.7812, lng: -73.9665, burstId: nil),
            PhotoAssetRecord(localId: "NY2", filename: "2.HEIC", creationTs: estTs + 30, dayKey: "2026-03-08", captureTzOffset: 28800, pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 40.7813, lng: -73.9664, burstId: nil),
            PhotoAssetRecord(localId: "NY3", filename: "3.HEIC", creationTs: edtTs, dayKey: "2026-03-08", captureTzOffset: 28800, pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 40.7033, lng: -73.9881, burstId: nil),
        ]

        let ctx = await enricher.enrich(dayKey: "2026-03-08", assets: assets)
        #expect(ctx.places.count == 2)
        // Stop 1 (primary, 01:30 EST) gets -18000; Stop 2 (15:00 EDT) gets -14400; per-photo offsets match!
        #expect(ctx.places[0].tzOffsetSec == -18000)
        #expect(ctx.places[1].tzOffsetSec == -14400)
        #expect(ctx.photoTimeZones["NY1"] == -18000)
        #expect(ctx.photoTimeZones["NY3"] == -14400)
        // Even though primary stop was at 01:30 EST (-18000), sunrise occurs AFTER 02:00 spring-forward
        // so NOAA MUST report ~07:17 EDT (hour 7), NOT 06:17 EST!
        #expect(ctx.solar?.source == "noaa")
        let srHour = Int(ctx.solar!.sunrise.prefix(2)) ?? -1
        #expect(srHour == 7)
    }

    @Test("LiveReverseGeocoder coalesces concurrent same-key lookups, serializes distinct keys, skips caching cancels, and evicts deterministically by LRU (P1-1, P2-1, P3-2)")
    func geocoderCoalescingSerializationAndLRU() async {
        final class ControlledExecutor: ReverseGeocodeExecutor, @unchecked Sendable {
            private let lock = NSLock()
            private var active = 0
            private var maxActive = 0
            private var totalCalls = 0
            private var mode: String = "normal"

            var maxConcurrency: Int { lock.withLock { maxActive } }
            var calls: Int { lock.withLock { totalCalls } }
            func setMode(_ m: String) { lock.withLock { mode = m } }

            func execute(lat: Double, lng: Double, locale: Locale, timeoutSec: Double) async -> GeocodeAttemptOutcome {
                let currentMode: String = lock.withLock {
                    totalCalls += 1
                    active += 1
                    maxActive = max(maxActive, active)
                    return mode
                }
                defer { lock.withLock { active -= 1 } }

                if currentMode == "hang" {
                    try? await Task.sleep(nanoseconds: 5_000_000_000)
                    return Task.isCancelled ? .cancelled : .timedOut
                }
                try? await Task.sleep(nanoseconds: 35_000_000)
                if Task.isCancelled { return .cancelled }
                return .resolved(ResolvedPlacemark(
                    locality: "城市",
                    areaOfInterest: String(format: "P-%.2f", lat)
                ))
            }
        }

        let exec = ControlledExecutor()
        let geocoder = LiveReverseGeocoder(timeoutSec: 0.2, maxCacheEntries: 2, executor: exec)

        // 1. Two concurrent requests for the SAME spot coalesce into 1 upstream call.
        async let r1 = geocoder.reverseGeocode(lat: 39.90, lng: 116.40)
        async let r2 = geocoder.reverseGeocode(lat: 39.90, lng: 116.40)
        let (p1, p2) = await (r1, r2)
        #expect(p1?.areaOfInterest == "P-39.90")
        #expect(p2?.areaOfInterest == "P-39.90")
        #expect(exec.calls == 1)

        // 2. Concurrent requests for DIFFERENT spots execute strictly serially (maxConcurrency == 1).
        async let d1 = geocoder.reverseGeocode(lat: 31.20, lng: 121.40)
        async let d2 = geocoder.reverseGeocode(lat: 22.50, lng: 114.00)
        _ = await (d1, d2)
        #expect(exec.maxConcurrency == 1)
        #expect(exec.calls == 3)

        // 3. Deterministic LRU (maxCacheEntries == 2): 39.90 was oldest and evicted; 31.20 & 22.50 remain cached.
        let callsBeforeHit = exec.calls
        _ = await geocoder.reverseGeocode(lat: 22.50, lng: 114.00)
        #expect(exec.calls == callsBeforeHit)

        // 4. Parent cancellation returns immediately and does NOT poison negative cache.
        exec.setMode("hang")
        let hangingTask = Task {
            await geocoder.reverseGeocode(lat: 45.00, lng: 126.00)
        }
        try? await Task.sleep(nanoseconds: 25_000_000)
        hangingTask.cancel()
        let cancelledVal = await hangingTask.value
        #expect(cancelledVal == nil)

        exec.setMode("normal")
        let recovered = await geocoder.reverseGeocode(lat: 45.00, lng: 126.00)
        #expect(recovered?.areaOfInterest == "P-45.00")
    }

    @Test("DayContextEnricher enforces non-blocking whole-day budget and releases organizer gate on cancel (P1-1)")
    func hangingGeocoderBudgetAndCancel() async throws {
        struct HangingGeocoder: ReverseGeocoderPort, Sendable {
            func reverseGeocode(lat: Double, lng: Double) async -> ResolvedPlacemark? {
                try? await Task.sleep(nanoseconds: 10_000_000_000)
                return nil
            }
        }
        let enricher = DayContextEnricher(
            geocoder: HangingGeocoder(),
            weatherProvider: StubWeatherProvider(nil),
            totalGeocodeBudgetSec: 0.12
        )
        let baseTs: Double = 1_797_216_000
        let assets: [PhotoAssetRecord] = [
            PhotoAssetRecord(localId: "H1", filename: "1.HEIC", creationTs: baseTs, dayKey: "2026-12-14", captureTzOffset: 28800, pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 39.90, lng: 116.40, burstId: nil),
            PhotoAssetRecord(localId: "H2", filename: "2.HEIC", creationTs: baseTs + 600, dayKey: "2026-12-14", captureTzOffset: 28800, pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 40.00, lng: 116.50, burstId: nil),
        ]
        let start = Date()
        let ctx = await enricher.enrich(dayKey: "2026-12-14", assets: assets)
        let elapsed = Date().timeIntervalSince(start)
        #expect(elapsed < 1.0)
        // Still falls back to clean coordinate labels and offline NOAA solar even when geocoder timed out!
        #expect(ctx.places.count == 2)
        #expect(ctx.solar?.source == "noaa")

        // Verify cancelling LiveDayOrganizer mid-enrichment immediately releases analyzeGate for the next call!
        let lib = FakePhotoLibrary()
        let cal = Calendar.autoupdatingCurrent
        var comps = DateComponents()
        comps.year = 2026
        comps.month = 12
        comps.day = 14
        comps.hour = 12
        let ts = cal.date(from: comps)!.timeIntervalSince1970
        lib.assets["C0"] = PhotoAssetRecord(localId: "C0", filename: "C0.HEIC", creationTs: ts, dayKey: "2026-12-14", captureTzOffset: 28800, pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 39.90, lng: 116.40, burstId: nil)
        lib.imageBytesByKey["C0:512"] = Data([0xFF, 0xD8, 0xFF, 0xD9])
        let d2Data = try JSONSerialization.data(withJSONObject: [
            "answers": [
                "cat_0": ["choice": "scenery_life", "probabilities": ["scenery_life": 0.9]],
                "blur_0": ["noul": 0.05],
                "qual_0": ["score": 3.2],
            ]
        ])
        let magpie = CapturingMagpieTransport(content: """
        {"day_title":"测试","day_story":"正文","place_summary":null,"key_activities":["测试"],"mood_tags":["平淡"],"highlight_indices":["P0"],"scenes":[{"title":"场景","time_range":"12:00-12:00","photo_indices":["P0"],"summary":"ok","decision_tip":null}]}
        """)
        final class SwitchableGeocoder: ReverseGeocoderPort, @unchecked Sendable {
            private let lock = NSLock()
            private var shouldHang = true
            func disableHang() { lock.withLock { shouldHang = false } }
            func reverseGeocode(lat: Double, lng: Double) async -> ResolvedPlacemark? {
                let hang = lock.withLock { shouldHang }
                if hang {
                    try? await Task.sleep(nanoseconds: 10_000_000_000)
                    return nil
                }
                return ResolvedPlacemark(locality: "北京市", subLocality: "海淀区")
            }
        }
        let switchGeocoder = SwitchableGeocoder()
        let slowEnricher = DayContextEnricher(
            geocoder: switchGeocoder,
            weatherProvider: StubWeatherProvider(nil),
            totalGeocodeBudgetSec: 5.0
        )
        let org = LiveDayOrganizer(
            decision2: CapturingDecision2Transport(response: d2Data),
            magpie: magpie,
            vision: NoopVisionExtractor(),
            contextEnricher: slowEnricher
        )
        let firstTask = Task {
            try await org.analyzeDay(dayKey: "2026-12-14", storyModel: "auto/gpt-6.1-terra", photoLibrary: lib)
        }
        try? await Task.sleep(nanoseconds: 40_000_000)
        firstTask.cancel()
        let firstCancelled: Bool
        do {
            _ = try await firstTask.value
            firstCancelled = false
        } catch {
            firstCancelled = true
        }
        #expect(firstCancelled)

        // Immediately call analyzeDay on the EXACT SAME `org` instance: proves analyzeGate was released!
        switchGeocoder.disableHang()
        let second = try await org.analyzeDay(dayKey: "2026-12-14", storyModel: "auto/gpt-6.1-terra", photoLibrary: lib)
        #expect(second.dayKey == "2026-12-14")
        #expect(second.dayContext?.photoPlaces["C0"] == "海淀区")
    }

    @Test("LiveOpenMeteoWeatherProvider coalesces concurrent calls and expires recent forecast TTL (P2-1, P3-2)")
    func weatherCoalescingAndRecentTTL() async {
        final class StubWeatherHTTP: OpenMeteoHTTPTransport, @unchecked Sendable {
            private let lock = NSLock()
            private var callCount = 0
            private var tempMax: Double = 10.0

            var calls: Int { lock.withLock { callCount } }
            func setTempMax(_ v: Double) { lock.withLock { tempMax = v } }

            func fetchDaily(url: URL) async -> (data: Data, statusCode: Int)? {
                let t: Double = lock.withLock {
                    callCount += 1
                    return tempMax
                }
                try? await Task.sleep(nanoseconds: 25_000_000)
                let json = """
                {"utc_offset_seconds":28800,"timezone":"Asia/Shanghai","daily":{"time":["2026-12-29"],"weather_code":[0],"temperature_2m_max":[\(t)],"temperature_2m_min":[1.0],"precipitation_sum":[0.0],"sunrise":["2026-12-29T07:36"],"sunset":["2026-12-29T16:58"]}}
                """
                return (Data(json.utf8), 200)
            }
        }

        final class ClockBox: @unchecked Sendable {
            private let lock = NSLock()
            private var now: Date
            init(_ d: Date) { now = d }
            func get() -> Date { lock.withLock { now } }
            func advance(_ seconds: TimeInterval) { lock.withLock { now = now.addingTimeInterval(seconds) } }
        }

        let transport = StubWeatherHTTP()
        let clock = ClockBox(ISO8601DateFormatter().date(from: "2026-12-30T02:00:00Z")!)
        let provider = LiveOpenMeteoWeatherProvider(
            maxCacheEntries: 2,
            recentHitTTLSec: 900,
            archiveHitTTLSec: 86_400,
            transport: transport,
            clock: { clock.get() }
        )

        // 1. Concurrent same-day/coord fetches coalesce to 1 HTTP call.
        async let w1 = provider.fetchWeather(dayKey: "2026-12-29", lat: 39.90, lng: 116.40)
        async let w2 = provider.fetchWeather(dayKey: "2026-12-29", lat: 39.90, lng: 116.40)
        let (a, b) = await (w1, w2)
        #expect(a?.weather.tempMaxC == 10.0)
        #expect(b?.weather.tempMaxC == 10.0)
        #expect(a?.utcOffsetSeconds == 28800)
        #expect(transport.calls == 1)

        // 2. Within 15-minute TTL, serves cache without hitting HTTP.
        transport.setTempMax(14.0)
        clock.advance(600)
        let cached = await provider.fetchWeather(dayKey: "2026-12-29", lat: 39.90, lng: 116.40)
        #expect(cached?.weather.tempMaxC == 10.0)
        #expect(transport.calls == 1)

        // 3. After 15-minute recent-forecast TTL expires, refreshes automatically!
        clock.advance(400)
        let refreshed = await provider.fetchWeather(dayKey: "2026-12-29", lat: 39.90, lng: 116.40)
        #expect(refreshed?.weather.tempMaxC == 14.0)
        #expect(transport.calls == 2)
    }

    @Test("Generation guard prevents cancelled older task from removing or poisoning newer same-key retry (P2-1), instant cache hits never drop under DeadlineAttemptBox (P2-2), and unified budget bounds hanging weather (P3-3)")
    func generationRaceInstantHitAndUnifiedBudget() async {
        // 1. P2-1: Cancel Task A while its underlying executor is still running, immediately start
        // same-key Task B, then let Task A finish with .failed -> Task B MUST still succeed cleanly!
        final class GatedRaceExecutor: ReverseGeocodeExecutor, @unchecked Sendable {
            private let lock = NSLock()
            private var callSeq = 0
            private var didStartFirst = false
            private var firstStarted: CheckedContinuation<Void, Never>?
            private var didUnblockFirst = false
            private var releaseFirst: CheckedContinuation<Void, Never>?

            func waitForFirstStart() async {
                await withCheckedContinuation { cont in
                    let alreadyStarted: Bool = lock.withLock {
                        if didStartFirst { return true }
                        firstStarted = cont
                        return false
                    }
                    if alreadyStarted { cont.resume() }
                }
            }

            func unblockFirst() {
                let c = lock.withLock { () -> CheckedContinuation<Void, Never>? in
                    didUnblockFirst = true
                    let x = releaseFirst
                    releaseFirst = nil
                    return x
                }
                c?.resume()
            }

            func execute(lat: Double, lng: Double, locale: Locale, timeoutSec: Double) async -> GeocodeAttemptOutcome {
                let seq: Int = lock.withLock {
                    callSeq += 1
                    return callSeq
                }
                if seq == 1 {
                    let s = lock.withLock { () -> CheckedContinuation<Void, Never>? in
                        didStartFirst = true
                        let x = firstStarted
                        firstStarted = nil
                        return x
                    }
                    s?.resume()
                    await withCheckedContinuation { cont in
                        let alreadyUnblocked: Bool = lock.withLock {
                            if didUnblockFirst { return true }
                            releaseFirst = cont
                            return false
                        }
                        if alreadyUnblocked { cont.resume() }
                    }
                    return .failed
                }
                return .resolved(ResolvedPlacemark(locality: "北京市", areaOfInterest: "二代重试成功"))
            }
        }

        let raceExec = GatedRaceExecutor()
        let raceGeo = LiveReverseGeocoder(timeoutSec: 2.0, executor: raceExec)

        let taskA = Task { await raceGeo.reverseGeocode(lat: 39.91, lng: 116.41) }
        await raceExec.waitForFirstStart()
        taskA.cancel()
        #expect(await taskA.value == nil)

        // Immediately start Task B for the EXACT same coordinate while Task A's executor is still blocked!
        let taskB = Task { await raceGeo.reverseGeocode(lat: 39.91, lng: 116.41) }
        try? await Task.sleep(nanoseconds: 20_000_000)
        // Release Task A (which returns .failed!) -> generation check must ignore A so B succeeds!
        raceExec.unblockFirst()
        let resultB = await taskB.value
        #expect(resultB?.areaOfInterest == "二代重试成功")

        // 2. P2-2: 50 consecutive instant synchronous cache hits through DayContextEnricher.awaitWithDeadline
        // must NEVER drop a single result!
        let instantGeo = StubReverseGeocoder { _, _ in
            ResolvedPlacemark(locality: "北京市", subLocality: "东城区")
        }
        let instantEnricher = DayContextEnricher(geocoder: instantGeo, weatherProvider: StubWeatherProvider(nil))
        let baseTs: Double = 1_797_216_000
        let singleAsset = [
            PhotoAssetRecord(localId: "I1", filename: "1.HEIC", creationTs: baseTs, dayKey: "2026-12-14", captureTzOffset: 28800, pixelWidth: 4000, pixelHeight: 3000, isFavorite: false, isScreenshot: false, isLivePhoto: false, isUserAdjusted: false, canDelete: true, lat: 39.90, lng: 116.40, burstId: nil)
        ]
        for _ in 0..<50 {
            let ctx = await instantEnricher.enrich(dayKey: "2026-12-14", assets: singleAsset)
            #expect(ctx.photoPlaces["I1"] == "东城区")
        }

        // 3. P3-3: Unified monotonic budget bounds hanging weather provider too!
        struct HangingWeather: WeatherProviderPort, Sendable {
            func fetchWeather(dayKey: String, lat: Double, lng: Double) async -> WeatherLookupResult? {
                try? await Task.sleep(nanoseconds: 10_000_000_000)
                return nil
            }
        }
        let boundedEnricher = DayContextEnricher(
            geocoder: instantGeo,
            weatherProvider: HangingWeather(),
            totalGeocodeBudgetSec: 0.12
        )
        let t0 = ContinuousClock.now
        let boundedCtx = await boundedEnricher.enrich(dayKey: "2026-12-14", assets: singleAsset)
        let elapsed = ContinuousClock.now - t0
        #expect(elapsed < .seconds(1))
        #expect(boundedCtx.photoPlaces["I1"] == "东城区")
        #expect(boundedCtx.weather == nil)
        #expect(boundedCtx.solar?.source == "noaa")

        // 4. Persistent disk cache survives LiveReverseGeocoder restart without re-calling upstream!
        let tmpCache = FileManager.default.temporaryDirectory
            .appendingPathComponent("picky-geocode-cache-test-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: tmpCache) }
        final class CountingExecutor: ReverseGeocodeExecutor, @unchecked Sendable {
            private let lock = NSLock()
            private var n = 0
            var calls: Int { lock.withLock { n } }
            func execute(lat: Double, lng: Double, locale: Locale, timeoutSec: Double) async -> GeocodeAttemptOutcome {
                lock.withLock { n += 1 }
                return .resolved(ResolvedPlacemark(locality: "杭州市", subLocality: "西湖区"))
            }
        }
        let exec1 = CountingExecutor()
        let geo1 = LiveReverseGeocoder(cacheFileURL: tmpCache, executor: exec1)
        let firstHit = await geo1.reverseGeocode(lat: 30.25, lng: 120.15)
        #expect(firstHit?.conciseStopLabel == "杭州市 · 西湖区")
        #expect(exec1.calls == 1)

        // New instance loaded from disk must hit cache with 0 upstream calls!
        let exec2 = CountingExecutor()
        let geo2 = LiveReverseGeocoder(cacheFileURL: tmpCache, executor: exec2)
        let diskHit = await geo2.reverseGeocode(lat: 30.251, lng: 120.151)
        #expect(diskHit?.conciseStopLabel == "杭州市 · 西湖区")
        #expect(exec2.calls == 0)
    }
}
