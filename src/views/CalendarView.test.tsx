import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import {
  buildMonthGridCells,
  formatMonthKey,
  mergeCalendarDayEntries,
  parseMonthKey,
  stepMonth,
  summarizeCalendarEntries,
} from "../models/calendar.ts";
import { BridgeSessionProvider, useBridgeSession } from "../viewmodels/BridgeSessionContext.tsx";
import { CalendarView } from "./CalendarView.tsx";
import { PhotosView } from "./PhotosView.tsx";

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="loc">{`${loc.pathname}${loc.search}`}</div>;
}

describe("calendar math, CalendarView month/year switching, and PhotosView day jump", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  test("buildMonthGridCells produces Monday-first 7-column weeks and steps months cleanly", () => {
    // 2026-12-01 is a Tuesday -> leading 1 day from Nov (Nov 30)
    const cells = buildMonthGridCells(2026, 12, "2026-12-29");
    expect(cells.length % 7).toBe(0);
    expect(cells[0]?.dayKey).toBe("2026-11-30");
    expect(cells[0]?.inCurrentMonth).toBe(false);
    expect(cells[1]?.dayKey).toBe("2026-12-01");
    expect(cells[1]?.inCurrentMonth).toBe(true);
    expect(cells.find((c) => c.isToday)?.dayKey).toBe("2026-12-29");

    expect(parseMonthKey("2026-12")).toEqual({ year: 2026, month: 12 });
    expect(parseMonthKey("2026-13")).toBeNull();
    expect(formatMonthKey(2026, 3)).toBe("2026-03");
    expect(stepMonth(2026, 12, 1)).toEqual({ year: 2027, month: 1 });
    expect(stepMonth(2026, 1, -1)).toEqual({ year: 2025, month: 12 });
  });

  test("renders merged Bridge+Cloud month view, switches to year view and back, and navigates to /photos?day= with untilDay", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300;
    const requestedUrls: string[] = [];

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);

      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-cal",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            libraryId: "LIB-CAL/L0/040",
            sessionToken: "tok-cal",
            expiresAt: nowSec + 600,
          },
        });
      }
      if (url.endsWith("/health")) {
        return Response.json({
          online: true,
          version: "0.5.0",
          deleteProtocolVersion: 3,
          deviceId: "mac-cal",
          libraryId: "LIB-CAL/L0/040",
          canConsumeGrant: true,
          canOrganize: true,
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 40,
        });
      }
      if (url.includes("/days/calendar")) {
        const parsed = new URL(url, "https://picky-bridge.dev.hexly.ai");
        const month = parsed.searchParams.get("month");
        const year = parsed.searchParams.get("year");
        if (year === "2026") {
          return Response.json({
            totalDays: 2,
            offset: 0,
            limit: 400,
            hasMore: false,
            nextOffset: 2,
            availableYears: [2026, 2025],
            signExp: exp,
            items: [
              {
                dayKey: "2026-12-14",
                photoCount: 5,
                coverLocalId: "C1/L0/001",
                coverSignedThumbPath: `/assets/C1%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=c1`,
                latestTs: nowSec - 100,
              },
              {
                dayKey: "2026-06-08",
                photoCount: 12,
                coverLocalId: "C2/L0/001",
                coverSignedThumbPath: `/assets/C2%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=c2`,
                latestTs: nowSec - 180 * 86_400,
              },
            ],
          });
        }
        return Response.json({
          totalDays: month === "2026-12" ? 2 : 0,
          offset: 0,
          limit: 60,
          hasMore: false,
          nextOffset: month === "2026-12" ? 2 : 0,
          availableYears: [2026, 2025],
          signExp: exp,
          items:
            month === "2026-12"
              ? [
                  {
                    dayKey: "2026-12-14",
                    photoCount: 5,
                    coverLocalId: "C1/L0/001",
                    coverSignedThumbPath: `/assets/C1%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=c1`,
                    latestTs: nowSec - 100,
                  },
                  {
                    dayKey: "2026-12-12",
                    photoCount: 3,
                    coverLocalId: "C3/L0/001",
                    coverSignedThumbPath: `/assets/C3%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=c3`,
                    latestTs: nowSec - 200_000,
                  },
                ]
              : [],
        });
      }
      if (url.includes("/api/calendar")) {
        return Response.json({
          availableYears: [2026, 2025],
          days: [
            {
              dayKey: "2026-12-14",
              monthDay: "12-14",
              photoCount: 5,
              pendingCurationCount: 0,
              syncPolicy: "hd_preview",
              placeSummary: "朝阳公园",
              cities: ["北京"],
              storyTitle: "冬日暖阳",
              storyBody: "午后散步。",
              keyActivities: ["散步"],
              moodTags: ["明媚"],
              storyModel: "auto/gpt-6.1-terra",
              storyTier: "standard",
              storyGeneratedAt: nowSec - 60,
              triageStatus: "done",
              reviewedAt: nowSec - 60,
              highlights: [],
            },
          ],
        });
      }
      if (url.includes("/assets/feed")) {
        return Response.json({
          totalCount: 5,
          offset: 0,
          limit: 60,
          hasMore: false,
          nextOffset: 5,
          snapshotId: "snap-until-14",
          signExp: exp,
          items: [
            {
              localId: "C1/L0/001",
              filename: "IMG_DEC14.HEIC",
              creationTs: Math.floor(new Date("2026-12-14T10:00:00Z").getTime() / 1000),
              dayKey: "2026-12-14",
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: null,
              lng: null,
              signedThumbPath: `/assets/C1%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=c1`,
            },
          ],
        });
      }
      if (url.includes("/api/days/by-keys")) {
        return Response.json({ days: {} });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const { findByLabelText, findByText, getByTestId, getByLabelText } = render(
      <MemoryRouter initialEntries={["/?view=month&month=2026-12"]}>
        <BridgeSessionProvider>
          <LocationProbe />
          <Routes>
            <Route path="/" element={<CalendarView />} />
            <Route path="/photos" element={<PhotosView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    // Month view shows done day (2026-12-14, 5 photos) and unstarted day (2026-12-12, 3 photos)
    const dec14Cell = await findByLabelText("2026-12-14 · 5 张 · 已整理");
    expect(dec14Cell.getAttribute("href")).toBe("/photos?day=2026-12-14");
    await findByLabelText("2026-12-12 · 3 张 · 待整理");
    await findByText("冬日暖阳");

    // Verify Basalt Select triggers (combobox) render cleanly for year & month
    const yearTrigger = getByLabelText("选择年份");
    const monthTrigger = getByLabelText("选择月份");
    expect(yearTrigger.getAttribute("role")).toBe("combobox");
    expect(monthTrigger.getAttribute("role")).toBe("combobox");

    // Switch to Year view -> fetches ?year=2026 and renders all 12 months + June day link
    fireEvent.click(await findByText("年"));
    await waitFor(() => {
      expect(
        requestedUrls.some((u) => u.includes("/days/calendar") && u.includes("year=2026")),
      ).toBe(true);
      expect(requestedUrls.some((u) => u.includes("/api/calendar?year=2026"))).toBe(true);
    });
    await findByLabelText("2026-06-08 · 12 张 · 待整理");

    // Click "12 月" heading in Year view -> jumps back to Month view for 2026-12
    fireEvent.click(await findByText("12 月"));
    const dec14Again = await findByLabelText("2026-12-14 · 5 张 · 已整理");

    // Click 2026-12-14 -> navigates to /photos?day=2026-12-14 and loads Bridge feed with untilDay=2026-12-14!
    fireEvent.click(dec14Again);
    await findByText("IMG_DEC14.HEIC");
    expect(getByTestId("loc").textContent).toBe("/photos?day=2026-12-14");
    expect(
      requestedUrls.some((u) => u.includes("/assets/feed") && u.includes("untilDay=2026-12-14")),
    ).toBe(true);

    // Anchor forces 按天分组 ON and exposes clear chip back to latest photos
    const groupSwitch = getByLabelText("按天分组") as HTMLButtonElement;
    expect(groupSwitch.getAttribute("aria-checked")).toBe("true");
    expect(groupSwitch.disabled).toBe(true);

    fireEvent.click(getByLabelText("回到最新照片"));
    await waitFor(() => {
      expect(getByTestId("loc").textContent).toBe("/photos");
    });
  });

  test("falls back cleanly to cloud /api/calendar when Mac Bridge is offline", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: { registered: false },
        });
      }
      if (url.includes("/api/calendar")) {
        return Response.json({
          availableYears: [2026],
          days: [
            {
              dayKey: "2026-12-20",
              monthDay: "12-20",
              photoCount: 7,
              pendingCurationCount: 0,
              syncPolicy: "hd_preview",
              placeSummary: "国贸",
              cities: ["北京"],
              storyTitle: "云端归档日",
              storyBody: "离线也可看。",
              keyActivities: [],
              moodTags: [],
              storyModel: null,
              storyTier: "standard",
              storyGeneratedAt: 1735340000,
              triageStatus: "done",
              reviewedAt: 1735340000,
              highlights: [],
            },
          ],
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const { findByLabelText, findByText } = render(
      <MemoryRouter initialEntries={["/?view=month&month=2026-12"]}>
        <BridgeSessionProvider>
          <CalendarView />
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    await findByLabelText("2026-12-20 · 7 张 · 已整理");
    await findByText("云端归档日");
    expect(requestedUrls.some((u) => u.includes("/api/calendar?month=2026-12"))).toBe(true);
  });

  test("excludes photoCount=0 deleted days from merged calendar entries and stats (P2-3)", () => {
    const merged = mergeCalendarDayEntries(
      [],
      [
        {
          dayKey: "2026-12-10",
          monthDay: "12-10",
          photoCount: 0,
          pendingCurationCount: 0,
          syncPolicy: "none",
          placeSummary: null,
          cities: [],
          storyTitle: "照片已全部删除的历史记录",
          storyBody: "正文残留",
          keyActivities: [],
          moodTags: [],
          storyModel: null,
          storyTier: "standard",
          storyGeneratedAt: 1735340000,
          triageStatus: "done",
          reviewedAt: 1735340000,
          highlights: [],
        },
        {
          dayKey: "2026-12-11",
          monthDay: "12-11",
          photoCount: 4,
          pendingCurationCount: 0,
          syncPolicy: "hd_preview",
          placeSummary: null,
          cities: [],
          storyTitle: "有效日期",
          storyBody: "有照片",
          keyActivities: [],
          moodTags: [],
          storyModel: null,
          storyTier: "standard",
          storyGeneratedAt: 1735340000,
          triageStatus: "done",
          reviewedAt: 1735340000,
          highlights: [],
        },
      ],
      false,
    );

    expect(merged["2026-12-10"]).toBeUndefined();
    expect(merged["2026-12-11"]?.status).toBe("done");
    expect(summarizeCalendarEntries(merged)).toEqual({
      totalPhotos: 4,
      activeDays: 1,
      doneDays: 1,
      inProgressDays: 0,
      unstartedDays: 0,
    });
  });

  test("preserves cloud-only anchor day in PhotosView when Bridge is online and lacks local photos for that day (P1-1)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300;
    const cloudHighlight = {
      localId: "CLD14/L0/001",
      filename: "CLOUD_ONLY_14.HEIC",
      uti: "public.heic",
      origBytes: 1_200_000,
      creationTs: Math.floor(Date.parse("2026-12-14T10:00:00+08:00") / 1000),
      captureTzOffset: 28800,
      dayKey: "2026-12-14",
      monthDay: "12-14",
      pixelWidth: 4032,
      pixelHeight: 3024,
      isLivePhoto: false,
      isScreenshot: false,
      isFavorite: false,
      adjustmentsState: 0,
      burstId: null,
      canDelete: true,
      lat: null,
      lng: null,
      placeLabel: "朝阳公园",
      cloudSyncTier: "hd_preview" as const,
      r2ThumbKey: "thumbs/2026-12-14/c14.jpg",
      r2PreviewKey: "previews/2026-12-14/c14.jpg",
      assetStatus: "active",
      effectiveCategory: "scenery_life",
      blurProb: 0.02,
      pflawProb: null,
      qualScore: 3.5,
      captionZh: "仅云端归档的一天",
      sceneTags: [],
      captionModel: null,
      aestheticsScore: null,
      faceCount: 0,
      maxFaceQuality: null,
      ocrText: null,
      decision: "keep",
      decidedBy: "user",
    };

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-p11",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            libraryId: "LIB-P11/L0/040",
            sessionToken: "tok-p11",
            expiresAt: nowSec + 600,
          },
        });
      }
      if (url.endsWith("/health")) {
        return Response.json({
          online: true,
          version: "0.5.0",
          deleteProtocolVersion: 3,
          deviceId: "mac-p11",
          libraryId: "LIB-P11/L0/040",
          canConsumeGrant: true,
          canOrganize: true,
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 1,
        });
      }
      if (url.includes("/days/calendar")) {
        return Response.json({
          totalDays: 1,
          offset: 0,
          limit: 60,
          hasMore: false,
          nextOffset: 1,
          availableYears: [2026],
          signExp: exp,
          items: [
            {
              dayKey: "2026-12-12",
              photoCount: 1,
              coverLocalId: "BR12/L0/001",
              coverSignedThumbPath: `/assets/BR12%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=b12`,
              latestTs: Math.floor(Date.parse("2026-12-12T10:00:00+08:00") / 1000),
            },
          ],
        });
      }
      if (url.includes("/api/calendar")) {
        return Response.json({
          availableYears: [2026],
          days: [
            {
              dayKey: "2026-12-14",
              monthDay: "12-14",
              photoCount: 1,
              pendingCurationCount: 0,
              syncPolicy: "hd_preview",
              placeSummary: "朝阳公园",
              cities: ["北京"],
              storyTitle: "云端独有故事",
              storyBody: "仅存于云端 D1/R2。",
              keyActivities: [],
              moodTags: [],
              storyModel: null,
              storyTier: "standard",
              storyGeneratedAt: nowSec,
              triageStatus: "done",
              reviewedAt: nowSec,
              highlights: [cloudHighlight],
            },
          ],
        });
      }
      if (url.includes("/assets/feed")) {
        // Bridge only has 2026-12-12 locally (2026-12-14 was archived from another Mac!)
        return Response.json({
          totalCount: 1,
          offset: 0,
          limit: 60,
          hasMore: false,
          nextOffset: 1,
          snapshotId: "snap-p11",
          signExp: exp,
          items: [
            {
              localId: "BR12/L0/001",
              filename: "LOCAL_12.HEIC",
              creationTs: Math.floor(Date.parse("2026-12-12T10:00:00+08:00") / 1000),
              dayKey: "2026-12-12",
              captureTzOffset: 28800,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: null,
              lng: null,
              signedThumbPath: `/assets/BR12%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=b12`,
            },
          ],
        });
      }
      if (url.includes("/api/days/by-keys")) {
        return Response.json({ days: {} });
      }
      if (url.includes("/api/days")) {
        return Response.json({
          days: [
            {
              dayKey: "2026-12-14",
              monthDay: "12-14",
              photoCount: 1,
              pendingCurationCount: 0,
              syncPolicy: "hd_preview",
              placeSummary: "朝阳公园",
              cities: ["北京"],
              storyTitle: "云端独有故事",
              storyBody: "仅存于云端 D1/R2。",
              keyActivities: [],
              moodTags: [],
              storyModel: null,
              storyTier: "standard",
              storyGeneratedAt: nowSec,
              triageStatus: "done",
              reviewedAt: nowSec,
              highlights: [cloudHighlight],
            },
          ],
          filteredTotalDays: 1,
          hasMore: false,
          stats: {
            totalDays: 1,
            totalPhotos: 1,
            pendingClusters: 0,
            stagedDeletes: 0,
            hdPreviewPhotos: 1,
            thumbOnlyPhotos: 0,
            localOnlyPhotos: 0,
          },
        });
      }
      if (url.includes("/api/on-this-day")) {
        return Response.json({ monthDay: "12-14", exactMatches: [], nearbyMatches: [] });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const { findByLabelText, findByText, container } = render(
      <MemoryRouter initialEntries={["/?month=2026-12"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/" element={<CalendarView />} />
            <Route path="/photos" element={<PhotosView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    const cloudDayCell = await findByLabelText("2026-12-14 · 1 张 · 已整理");
    fireEvent.click(cloudDayCell);

    // Cloud-only 2026-12-14 group appears FIRST at the top with its cloud highlight linking to /day/2026-12-14,
    // while Bridge's local 2026-12-12 photo renders right below it!
    await findByText("CLOUD_ONLY_14.HEIC");
    await findByText("LOCAL_12.HEIC");
    await findByText("云端独有故事");
    const sections = Array.from(container.querySelectorAll("section[data-day-key]"));
    expect(sections.map((s) => s.getAttribute("data-day-key"))).toEqual([
      "2026-12-14",
      "2026-12-12",
    ]);
    const cloudCardLink = container.querySelector('a[href="/day/2026-12-14"]');
    expect(cloudCardLink).not.toBeNull();
  });

  test("surfaces cloud-anchor load failure when Bridge is online and recovers via refresh (R2-P2-1)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300;
    let apiDaysAttempts = 0;

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-r2",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            libraryId: "LIB-R2/L0/040",
            sessionToken: "tok-r2",
            expiresAt: nowSec + 600,
          },
        });
      }
      if (url.endsWith("/health")) {
        return Response.json({
          online: true,
          version: "0.5.0",
          deleteProtocolVersion: 3,
          deviceId: "mac-r2",
          libraryId: "LIB-R2/L0/040",
          canConsumeGrant: true,
          canOrganize: true,
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 1,
        });
      }
      if (url.includes("/assets/feed")) {
        return Response.json({
          totalCount: 1,
          offset: 0,
          limit: 60,
          hasMore: false,
          nextOffset: 1,
          snapshotId: "snap-r2",
          signExp: exp,
          items: [
            {
              localId: "BR12/L0/001",
              filename: "LOCAL_12.HEIC",
              creationTs: Math.floor(Date.parse("2026-12-12T10:00:00+08:00") / 1000),
              dayKey: "2026-12-12",
              captureTzOffset: 28800,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: null,
              lng: null,
              signedThumbPath: `/assets/BR12%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=b12`,
            },
          ],
        });
      }
      if (url.includes("/api/days/by-keys")) {
        return Response.json({ days: {} });
      }
      if (url.includes("/api/days")) {
        apiDaysAttempts += 1;
        if (apiDaysAttempts === 1) {
          return Response.json(
            { error: { code: "INTERNAL", message: "transient cloud outage" } },
            { status: 500 },
          );
        }
        return Response.json({
          days: [
            {
              dayKey: "2026-12-14",
              monthDay: "12-14",
              photoCount: 1,
              pendingCurationCount: 0,
              syncPolicy: "hd_preview",
              placeSummary: "国贸",
              cities: ["北京"],
              storyTitle: "刷新后恢复的云端日",
              storyBody: "恢复成功。",
              keyActivities: [],
              moodTags: [],
              storyModel: null,
              storyTier: "standard",
              storyGeneratedAt: nowSec,
              triageStatus: "done",
              reviewedAt: nowSec,
              highlights: [
                {
                  localId: "REC14/L0/001",
                  filename: "RECOVERED_14.HEIC",
                  uti: "public.heic",
                  origBytes: 900_000,
                  creationTs: Math.floor(Date.parse("2026-12-14T10:00:00+08:00") / 1000),
                  captureTzOffset: 28800,
                  dayKey: "2026-12-14",
                  monthDay: "12-14",
                  pixelWidth: 4032,
                  pixelHeight: 3024,
                  isLivePhoto: false,
                  isScreenshot: false,
                  isFavorite: false,
                  adjustmentsState: 0,
                  burstId: null,
                  canDelete: true,
                  lat: null,
                  lng: null,
                  placeLabel: "国贸",
                  cloudSyncTier: "hd_preview",
                  r2ThumbKey: "thumbs/2026-12-14/r14.jpg",
                  r2PreviewKey: null,
                  assetStatus: "active",
                  effectiveCategory: "scenery_life",
                  blurProb: null,
                  pflawProb: null,
                  qualScore: null,
                  captionZh: null,
                  sceneTags: [],
                  captionModel: null,
                  aestheticsScore: null,
                  faceCount: 0,
                  maxFaceQuality: null,
                  ocrText: null,
                  decision: "keep",
                  decidedBy: "user",
                },
              ],
            },
          ],
          filteredTotalDays: 1,
          hasMore: false,
          stats: {
            totalDays: 1,
            totalPhotos: 1,
            pendingClusters: 0,
            stagedDeletes: 0,
            hdPreviewPhotos: 1,
            thumbOnlyPhotos: 0,
            localOnlyPhotos: 0,
          },
        });
      }
      if (url.includes("/api/on-this-day")) {
        return Response.json({ monthDay: "12-14", exactMatches: [], nearbyMatches: [] });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const { findByText, getByLabelText, queryByText } = render(
      <MemoryRouter initialEntries={["/photos?day=2026-12-14"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/photos" element={<PhotosView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    // First attempt fails -> explicit warning banner surfaces even while Bridge is online!
    await findByText("LOCAL_12.HEIC");
    await findByText("加载 2026-12-14 云端归档失败");

    // Clicking the top refresh button reloads cloudFallback too and restores 2026-12-14!
    fireEvent.click(getByLabelText("刷新"));
    await findByText("RECOVERED_14.HEIC");
    await findByText("刷新后恢复的云端日");
    expect(queryByText("加载 2026-12-14 云端归档失败")).toBeNull();
  });

  test("hides stale Bridge entries immediately when toggling offline preview under delayed network and disables navigation at 1900-01 / 2200-12 bounds (P2-2, P3-2)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300;
    let releaseCloudAfterOffline: ((res: Response) => void) | null = null;
    let delayNextCloudCall = false;

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-p22",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            libraryId: "LIB-P22/L0/040",
            sessionToken: "tok-p22",
            expiresAt: nowSec + 600,
          },
        });
      }
      if (url.endsWith("/health")) {
        return Response.json({
          online: true,
          version: "0.5.0",
          deleteProtocolVersion: 3,
          deviceId: "mac-p22",
          libraryId: "LIB-P22/L0/040",
          canConsumeGrant: true,
          canOrganize: true,
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 9,
        });
      }
      if (url.includes("/days/calendar")) {
        return Response.json({
          totalDays: 1,
          offset: 0,
          limit: 60,
          hasMore: false,
          nextOffset: 1,
          availableYears: [2026],
          signExp: exp,
          items: [
            {
              dayKey: "2026-12-18",
              photoCount: 9,
              coverLocalId: "BR18/L0/001",
              coverSignedThumbPath: `/assets/BR18%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=b18`,
              latestTs: nowSec,
            },
          ],
        });
      }
      if (url.includes("/api/calendar")) {
        if (delayNextCloudCall) {
          return new Promise<Response>((resolve) => {
            releaseCloudAfterOffline = resolve;
          });
        }
        return Response.json({ availableYears: [2026], days: [] });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    function OfflineToggleHarness() {
      const { setForceOfflinePreview } = useBridgeSession();
      return (
        <button type="button" onClick={() => setForceOfflinePreview(true)}>
          toggle-offline-now
        </button>
      );
    }

    const { findByLabelText, queryByLabelText, getByText, unmount } = render(
      <MemoryRouter initialEntries={["/?month=2026-12"]}>
        <BridgeSessionProvider>
          <OfflineToggleHarness />
          <CalendarView />
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    // Bridge data loads cleanly for 2026-12-18
    await findByLabelText("2026-12-18 · 9 张 · 待整理");

    // Toggle force-offline -> while new cloud request is still pending, stale Bridge day MUST vanish immediately!
    delayNextCloudCall = true;
    fireEvent.click(getByText("toggle-offline-now"));
    await waitFor(() => {
      expect(queryByLabelText("2026-12-18 · 9 张 · 待整理")).toBeNull();
    });
    expect(releaseCloudAfterOffline).not.toBeNull();
    releaseCloudAfterOffline!(Response.json({ availableYears: [2026], days: [] }));
    unmount();

    // P3-2: Verify exact boundary disable at 1900-01 (prev disabled) and 2200-12 (next disabled)
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: { registered: false },
        });
      }
      if (url.includes("/api/calendar")) {
        return Response.json({ availableYears: [1900, 2200], days: [] });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const minView = render(
      <MemoryRouter initialEntries={["/?month=1900-01"]}>
        <BridgeSessionProvider>
          <LocationProbe />
          <CalendarView />
        </BridgeSessionProvider>
      </MemoryRouter>,
    );
    const prevBtn = (await minView.findByLabelText("上个月")) as HTMLButtonElement;
    expect(prevBtn.disabled).toBe(true);
    fireEvent.click(prevBtn);
    expect(minView.getByTestId("loc").textContent).toBe("/?month=1900-01");
    minView.unmount();

    const maxView = render(
      <MemoryRouter initialEntries={["/?month=2200-12"]}>
        <BridgeSessionProvider>
          <LocationProbe />
          <CalendarView />
        </BridgeSessionProvider>
      </MemoryRouter>,
    );
    const nextBtn = (await maxView.findByLabelText("下个月")) as HTMLButtonElement;
    expect(nextBtn.disabled).toBe(true);
    fireEvent.click(nextBtn);
    expect(maxView.getByTestId("loc").textContent).toBe("/?month=2200-12");
    maxView.unmount();
  });

  test("waits for initial Bridge session probe (single calendar fetch), renders zero backdrop-blur/scale layers, and avoids background health re-probe re-render storms", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300;
    let releaseSession: ((res: Response) => void) | null = null;
    let cloudCalendarCalls = 0;
    let bridgeCalendarCalls = 0;
    let healthCalls = 0;

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return new Promise<Response>((resolve) => {
          releaseSession = resolve;
        });
      }
      if (url.endsWith("/health")) {
        healthCalls += 1;
        return Response.json({
          online: true,
          version: "0.5.0",
          deleteProtocolVersion: 3,
          deviceId: "mac-cal-noflicker",
          libraryId: "LIB-CAL-NF/L0/040",
          canConsumeGrant: true,
          canOrganize: true,
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 22,
        });
      }
      if (url.includes("/days/calendar")) {
        bridgeCalendarCalls += 1;
        return Response.json({
          totalDays: 1,
          offset: 0,
          limit: 60,
          hasMore: false,
          nextOffset: 1,
          availableYears: [2026],
          signExp: exp,
          items: [
            {
              dayKey: "2026-11-15",
              photoCount: 14,
              coverLocalId: "NOV15/L0/001",
              coverSignedThumbPath: `/assets/NOV15%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=n15`,
              latestTs: nowSec,
            },
          ],
        });
      }
      if (url.includes("/api/calendar")) {
        cloudCalendarCalls += 1;
        return Response.json({ availableYears: [2026], days: [] });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const { container, findByLabelText } = render(
      <MemoryRouter initialEntries={["/?month=2026-11"]}>
        <BridgeSessionProvider>
          <CalendarView />
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    // While /api/session is still pending, Calendar MUST wait instead of firing a throwaway cloud-only call!
    await waitFor(() => {
      expect(releaseSession).not.toBeNull();
    });
    expect(cloudCalendarCalls).toBe(0);
    expect(bridgeCalendarCalls).toBe(0);

    releaseSession!(
      Response.json({
        user: { email: "nocoo@gmail.com", name: "Nocoo" },
        environment: "local",
        bridge: {
          registered: true,
          available: true,
          deviceId: "mac-cal-noflicker",
          bridgeUrl: "https://picky-bridge.dev.hexly.ai",
          libraryId: "LIB-CAL-NF/L0/040",
          sessionToken: "tok-nf",
          expiresAt: nowSec + 600,
        },
      }),
    );

    await findByLabelText("2026-11-15 · 14 张 · 待整理");
    // Exactly ONE cloud fetch + ONE Bridge fetch (zero double-fetch / aborted retry!)
    expect(cloudCalendarCalls).toBe(1);
    expect(bridgeCalendarCalls).toBe(1);
    expect(healthCalls).toBe(1);

    // Zero GPU-heavy backdrop-blur or hover scale transform classes inside calendar grid
    const html = container.innerHTML;
    expect(html).not.toContain("backdrop-blur");
    expect(html).not.toContain("scale-[1.04]");
    expect(html).not.toContain("scale-105");
  });
});
