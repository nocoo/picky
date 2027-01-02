import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { App } from "./App.tsx";
import { MasonryGrid } from "./components/MasonryPhotoCard.tsx";
import {
  CurationDarkroomSkeleton,
  GroupedPhotosSkeleton,
  JsonResponseSkeleton,
  MasonryDaySkeletonGrid,
  MasonryPhotoSkeletonGrid,
  OrganizeDaySkeleton,
  PeopleSkeletonGrid,
} from "./components/PageSkeletons.tsx";
import {
  computeMasonryAspectRatio,
  computeMasonryPositions,
  distributeMiniWaterfallColumns,
  resolveContainerColumnCount,
} from "./models/masonry.ts";
import { resolvePageChrome } from "./models/navigation.ts";

function mockMatchMedia(matches: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

const SAMPLE_HIGHLIGHT = {
  localId: "H1/L0/001",
  filename: "IMG_1001.HEIC",
  uti: "public.heic",
  origBytes: 1_500_000,
  creationTs: 1735340500,
  captureTzOffset: 28800,
  dayKey: "2026-12-27",
  monthDay: "12-27",
  pixelWidth: 3024,
  pixelHeight: 4032,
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
  r2ThumbKey: "thumbs/512/h1.jpg",
  r2PreviewKey: "previews/1024/h1.jpg",
  assetStatus: "active",
  effectiveCategory: "people",
  blurProb: 0.02,
  pflawProb: null,
  qualScore: 3.2,
  captionZh: "暖阳下的草坪散步",
  sceneTags: ["公园"],
  captionModel: null,
  aestheticsScore: null,
  faceCount: 1,
  maxFaceQuality: 0.9,
  ocrText: null,
  decision: "keep",
  decidedBy: "ai",
};

function makeStubFetch(overrides?: { live?: Response; dayDetail?: Response }) {
  return mock(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/api/live")) {
      return (
        overrides?.live ??
        Response.json(
          {
            status: "ok",
            version: "0.1.0",
            environment: "local",
            database: { connected: true },
            media: { connected: true },
          },
          { status: 200 },
        )
      );
    }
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
            dayKey: "2026-12-27",
            monthDay: "12-27",
            photoCount: 2,
            pendingCurationCount: 1,
            syncPolicy: "hd_preview",
            placeSummary: "朝阳区公园",
            cities: ["北京"],
            storyTitle: "带小团子公园散步",
            storyBody: "午后暖阳下在公园散步。",
            keyActivities: ["公园散步"],
            moodTags: ["明媚"],
            storyModel: "auto/gemini-4-neon",
            storyTier: "deep",
            storyGeneratedAt: 1735341000,
            triageStatus: "unstarted",
            reviewedAt: null,
            highlights: [SAMPLE_HIGHLIGHT],
          },
        ],
      });
    }
    if (url.includes("/api/days/by-keys")) {
      return Response.json({ days: {} });
    }
    if (url.includes("/api/days/")) {
      return (
        overrides?.dayDetail ??
        Response.json({ error: { code: "NOT_FOUND", message: "Day not found" } }, { status: 404 })
      );
    }
    if (url.includes("/api/days")) {
      return Response.json({
        days: [
          {
            dayKey: "2026-12-27",
            monthDay: "12-27",
            photoCount: 2,
            pendingCurationCount: 1,
            syncPolicy: "hd_preview",
            placeSummary: "朝阳区公园",
            cities: ["北京"],
            storyTitle: "带小团子公园散步",
            storyBody: "午后暖阳下在公园散步。",
            keyActivities: ["公园散步"],
            moodTags: ["明媚"],
            storyModel: "auto/gemini-4-neon",
            storyTier: "deep",
            storyGeneratedAt: 1735341000,
            triageStatus: "unstarted",
            reviewedAt: null,
            highlights: [SAMPLE_HIGHLIGHT],
          },
        ],
        filteredTotalDays: 1,
        hasMore: false,
        stats: {
          totalDays: 1,
          totalPhotos: 2,
          pendingClusters: 1,
          stagedDeletes: 0,
          hdPreviewPhotos: 2,
          thumbOnlyPhotos: 0,
          localOnlyPhotos: 0,
        },
      });
    }
    if (url.includes("/api/on-this-day")) {
      return Response.json({
        monthDay: "12-28",
        exactMatches: [],
        nearbyMatches: [],
      });
    }
    if (url.includes("/api/search")) {
      return Response.json({
        query: "公园",
        photos: [SAMPLE_HIGHLIGHT],
        days: [
          {
            dayKey: "2026-12-27",
            monthDay: "12-27",
            photoCount: 2,
            pendingCurationCount: 1,
            syncPolicy: "hd_preview",
            placeSummary: "朝阳区公园",
            cities: ["北京"],
            storyTitle: "带小团子公园散步",
            storyBody: "午后暖阳下在公园散步。",
            keyActivities: ["公园散步"],
            moodTags: ["明媚"],
            storyModel: null,
            storyTier: "deep",
            storyGeneratedAt: null,
            triageStatus: "unstarted",
            reviewedAt: null,
            highlights: [],
            matchedPhotoCount: 1,
          },
        ],
      });
    }
    if (url.includes("/api/people")) {
      return Response.json({ people: [] });
    }
    if (url.includes("/api/curation/queue")) {
      return Response.json({
        clusters: [],
        topics: { food: [], screenshot: [], lowQuality: [], protectedDocs: [] },
        summary: {
          pendingClusterCount: 0,
          resolvedClusterCount: 0,
          stagedDeleteCount: 0,
          estimatedReclaimableBytes: 0,
          protectedCount: 0,
          foodCount: 0,
          screenshotCount: 0,
          lowQualityCount: 0,
        },
      });
    }
    if (url.includes("/api/staging")) {
      return Response.json({
        stagedPhotos: [],
        summary: {
          totalCount: 0,
          unassignedCount: 0,
          executableCount: 0,
          lockedInJobCount: 0,
          protectedStagedCount: 0,
          estimatedBytes: 0,
          executableBytes: 0,
          unknownBytesCount: 0,
        },
        deleteJobs: [],
        protectedIds: [],
      });
    }
    if (url.includes("/api/memories-preview/")) {
      return Response.json({ aliasMode: "external", day: { dayKey: "2026-12-27" } });
    }
    return Response.json({ error: { code: "NOT_FOUND", message: "Not found" } }, { status: 404 });
  }) as unknown as typeof fetch;
}

describe("App shell, bottom-left monitoring footer, breadcrumbs, masonry layout, skeletons, and single-h1 ownership", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.sessionStorage.clear();
    window.history.pushState({}, "", "/");
  });

  test("sidebar and header use the approved transparent logo and Hexly project entry", async () => {
    mockMatchMedia(false);
    window.history.pushState({}, "", "/?month=2026-12");
    globalThis.fetch = makeStubFetch();
    const { container, findByText } = render(<App />);
    await findByText("带小团子公园散步");
    const logo = container.querySelector('[data-slot="sidebar-brand-logo"] img');
    expect(logo?.getAttribute("src")).toBe("/brand/mark-32.png");
    expect(logo?.getAttribute("alt")).toBe("");
    const entry = container.querySelector('[data-project-link="hexly"]');
    expect(entry?.getAttribute("href")).toBe("https://hexly.ai/projects/picky");
    expect(entry?.getAttribute("target")).toBe("_blank");
    expect(entry?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(entry?.getAttribute("aria-label")).toContain("在 hexly.ai 查看 Picky");
    expect(entry?.nextElementSibling?.getAttribute("data-theme")).not.toBeNull();
  });

  test("resolvePageChrome builds consistent ancestor breadcrumbs and normalizes trailing slashes", () => {
    expect(resolvePageChrome("/")).toEqual({ title: "照片日历", breadcrumbs: [] });
    expect(resolvePageChrome("/photos")).toEqual({
      title: "照片瀑布流",
      breadcrumbs: [{ href: "/", label: "照片日历" }],
    });
    expect(resolvePageChrome("/stories")).toEqual({
      title: "每日故事",
      breadcrumbs: [{ href: "/", label: "照片日历" }],
    });
    expect(resolvePageChrome("/organize")).toEqual({
      title: "每日整理",
      breadcrumbs: [{ href: "/", label: "照片日历" }],
    });
    expect(resolvePageChrome("/organize/2026-11-28/")).toEqual({
      title: "2026-11-28",
      breadcrumbs: [
        { href: "/", label: "照片日历" },
        { href: "/organize", label: "每日整理" },
      ],
    });
    expect(resolvePageChrome("/day")).toEqual({
      title: "单日剧场",
      breadcrumbs: [
        { href: "/", label: "照片日历" },
        { href: "/stories", label: "每日故事" },
      ],
    });
    expect(resolvePageChrome("/day/")).toEqual({
      title: "单日剧场",
      breadcrumbs: [
        { href: "/", label: "照片日历" },
        { href: "/stories", label: "每日故事" },
      ],
    });
    expect(resolvePageChrome("/day/2026-11-28/")).toEqual({
      title: "2026-11-28",
      breadcrumbs: [
        { href: "/", label: "照片日历" },
        { href: "/stories", label: "每日故事" },
        { href: "/day", label: "单日剧场" },
      ],
    });
    expect(resolvePageChrome("/people/")).toEqual({
      title: "人物",
      breadcrumbs: [{ href: "/", label: "照片日历" }],
    });
    expect(resolvePageChrome("/curation")).toEqual({
      title: "连拍审片",
      breadcrumbs: [{ href: "/", label: "照片日历" }],
    });
    expect(resolvePageChrome("/staging")).toEqual({
      title: "待删队列",
      breadcrumbs: [{ href: "/", label: "照片日历" }],
    });
    expect(resolvePageChrome("/memories-api")).toEqual({
      title: "记忆 API",
      breadcrumbs: [{ href: "/", label: "照片日历" }],
    });
  });

  test("masonry container-width column resolver, shortest-column placement, ResizeObserver lifecycle, stable refs, and focus preservation work accurately", () => {
    expect(computeMasonryAspectRatio(4032, 3024)).toBeCloseTo(4 / 3, 2);
    expect(computeMasonryAspectRatio(3024, 4032)).toBeCloseTo(0.75, 2);
    expect(computeMasonryAspectRatio(1179, 2556)).toBeCloseTo(1179 / 2556, 3);
    expect(computeMasonryAspectRatio(1920, 1080)).toBeCloseTo(16 / 9, 2);
    expect(computeMasonryAspectRatio(1000, 4000)).toBe(0.42);
    expect(computeMasonryAspectRatio(4000, 1000)).toBe(2.4);
    expect(computeMasonryAspectRatio(0, 0)).toBeCloseTo(4 / 3, 2);

    const miniCols = distributeMiniWaterfallColumns(
      [
        { id: "tall", pixelWidth: 1179, pixelHeight: 2556 },
        { id: "wide1", pixelWidth: 4032, pixelHeight: 3024 },
        { id: "wide2", pixelWidth: 4032, pixelHeight: 3024 },
        { id: "sq", pixelWidth: 2000, pixelHeight: 2000 },
      ],
      2,
    );
    expect(miniCols.length).toBe(2);
    // Tall portrait (h=2.17) fills col 0, while wide1 (0.75) + wide2 (0.75) + sq (1.0) balance col 1 (2.50)
    expect(miniCols[0]?.map((p) => p.id)).toEqual(["tall"]);
    expect(miniCols[1]?.map((p) => p.id)).toEqual(["wide1", "wide2", "sq"]);

    // 6-column HiDPI-crisp density on desktop (980px/1140px -> 6 cols), 3 cols at 560px narrow, 2 cols on 358px mobile, 1 col on ultra-narrow 280px
    expect(resolveContainerColumnCount("action", 280)).toBe(1);
    expect(resolveContainerColumnCount("action", 358)).toBe(2);
    expect(resolveContainerColumnCount("action", 560)).toBe(3);
    expect(resolveContainerColumnCount("action", 980)).toBe(6);
    expect(resolveContainerColumnCount("action", 1140)).toBe(6);
    expect(resolveContainerColumnCount("gallery", 358)).toBe(2);
    expect(resolveContainerColumnCount("gallery", 1140)).toBe(6);
    expect(resolveContainerColumnCount("days", 1140)).toBe(5);

    const items = [
      { id: "p1", w: 2.0 },
      { id: "p2", w: 1.0 },
      { id: "p3", w: 1.0 },
      { id: "p4", w: 1.0 },
      { id: "p5", w: 1.0 },
    ];
    const positioned = computeMasonryPositions(
      items.length,
      3,
      932,
      16,
      (idx) => (items[idx]?.w ?? 1) * 100,
    );
    expect(positioned.placements.map((p) => p.column)).toEqual([0, 1, 2, 1, 2]);
    expect(positioned.totalHeight).toBe(216);

    // Controllable ResizeObserver mock exercising the real absolute masonry path across
    // empty -> populated -> empty -> populated, 560px <-> 1100px resize, focus retention,
    // item height growth, and zero ref-churn on unrelated re-renders.
    const OriginalResizeObserver = globalThis.ResizeObserver;
    const origGetRect = HTMLElement.prototype.getBoundingClientRect;

    let currentContainerWidth = 560;
    const itemHeights: Record<string, number> = {
      p1: 200,
      p2: 100,
      p3: 100,
      p4: 100,
      p5: 100,
      p6: 100,
      p7: 100,
    };
    const sevenItems = [...items, { id: "p6", w: 1.0 }, { id: "p7", w: 1.0 }];
    const observers = new Set<{ cb: ResizeObserverCallback; targets: Set<Element> }>();
    let observeCalls = 0;
    let unobserveCalls = 0;

    class MockResizeObserver implements ResizeObserver {
      private record: { cb: ResizeObserverCallback; targets: Set<Element> };
      constructor(cb: ResizeObserverCallback) {
        this.record = { cb, targets: new Set() };
        observers.add(this.record);
      }
      observe(target: Element) {
        observeCalls += 1;
        this.record.targets.add(target);
      }
      unobserve(target: Element) {
        unobserveCalls += 1;
        this.record.targets.delete(target);
      }
      disconnect() {
        this.record.targets.clear();
        observers.delete(this.record);
      }
    }

    const triggerObservers = (predicate: (el: Element) => boolean) => {
      act(() => {
        for (const rec of Array.from(observers)) {
          const matched = Array.from(rec.targets).filter(predicate);
          if (matched.length > 0) {
            rec.cb(
              matched.map((target) => ({ target }) as ResizeObserverEntry),
              {} as ResizeObserver,
            );
          }
        }
      });
    };

    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      const masonryKey = this.dataset?.masonryKey;
      if (masonryKey) {
        const h = itemHeights[masonryKey] ?? 100;
        return {
          width: 200,
          height: h,
          top: 0,
          left: 0,
          right: 200,
          bottom: h,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      }
      if (this.hasAttribute("data-masonry-root") || this.querySelector?.("[data-masonry-key]")) {
        return {
          width: currentContainerWidth,
          height: 500,
          top: 0,
          left: 0,
          right: currentContainerWidth,
          bottom: 500,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        };
      }
      return origGetRect.call(this);
    };
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    try {
      const renderGrid = (list: typeof items, label = "grid") => (
        <MasonryGrid
          items={list}
          variant="action"
          ariaLabel={label}
          getKey={(it) => it.id}
          getWeight={(it) => it.w}
          renderItem={(it) => <button type="button">{it.id}</button>}
        />
      );

      // 1. Mount empty -> populate 7 items at 560px => MUST attach container observer & lay out 3 cols (180px each, gap 10px)
      const view = render(renderGrid([]));
      expect(view.container.querySelector("[data-masonry-key]")).toBeNull();

      view.rerender(renderGrid(sevenItems));
      const root560 = view.container.firstElementChild as HTMLElement;
      expect(root560.style.position).toBe("relative");
      const cellP1 = view.container.querySelector('[data-masonry-key="p1"]') as HTMLElement;
      const cellP4 = view.container.querySelector('[data-masonry-key="p4"]') as HTMLElement;
      expect(cellP1.style.width).toBe("180px");
      // p1 (col 0, h=200), p2 (col 1, h=100), p3 (col 2, h=100) -> p4 lands in col 1 (left=190px, top=110px)
      expect(cellP4.style.left).toBe("190px");
      expect(cellP4.style.top).toBe("110px");

      // Strict chronological single-layer DOM order inside absolute masonry
      expect(
        Array.from(view.container.querySelectorAll("button")).map((b) => b.textContent),
      ).toEqual(["p1", "p2", "p3", "p4", "p5", "p6", "p7"]);

      // 2. Stable callback refs: unrelated rerender MUST NOT trigger observe/unobserve churn!
      const obsBefore = observeCalls;
      const unobsBefore = unobserveCalls;
      view.rerender(renderGrid(sevenItems, "grid-rerendered"));
      expect(observeCalls).toBe(obsBefore);
      expect(unobserveCalls).toBe(unobsBefore);

      // 3. Focus a button and resize 560px -> 1190px (6 cols: (1190-50)/6=190) -> 560px (3 cols): same button node + focus retained!
      const btnP4 = view.getByRole("button", { name: "p4" });
      btnP4.focus();
      expect(document.activeElement).toBe(btnP4);

      currentContainerWidth = 1190;
      triggerObservers((el) => el === root560);
      expect(cellP1.style.width).toBe("190px"); // 6 cols: (1190 - 50) / 6 = 190
      expect(view.getByRole("button", { name: "p4" })).toBe(btnP4);
      expect(document.activeElement).toBe(btnP4);

      currentContainerWidth = 560;
      triggerObservers((el) => el === root560);
      expect(cellP1.style.width).toBe("180px");
      expect(document.activeElement).toBe(btnP4);

      // 4. Item height change shifts subsequent cards & updates container totalHeight
      const heightBefore = Number.parseFloat(root560.style.height);
      itemHeights.p2 = 220;
      triggerObservers((el) => (el as HTMLElement).dataset?.masonryKey === "p2");
      // Now col 2 (h=100) is shortest so p4 moves to col 2 (left=380px, top=110px) and container grows
      expect(cellP4.style.left).toBe("380px");
      expect(cellP4.style.top).toBe("110px");
      expect(Number.parseFloat(root560.style.height)).toBeGreaterThan(heightBefore);

      // 5. Non-empty -> empty -> resize to 1190px -> non-empty re-binds container observer cleanly
      view.rerender(renderGrid([]));
      currentContainerWidth = 1190;
      view.rerender(renderGrid(sevenItems));
      const repopulatedP1 = view.container.querySelector('[data-masonry-key="p1"]') as HTMLElement;
      expect(repopulatedP1.style.width).toBe("190px");
      view.unmount();
    } finally {
      globalThis.ResizeObserver = OriginalResizeObserver;
      HTMLElement.prototype.getBoundingClientRect = origGetRect;
    }
  });

  test("PageSkeletons pass explicit Basalt width/height/auto props and match each route's actual layout", () => {
    const photoView = render(<MasonryPhotoSkeletonGrid count={2} withFooter />);
    const photoSkeletons = Array.from(
      photoView.container.querySelectorAll<HTMLElement>('[data-slot="skeleton"]'),
    );
    const mediaSkeleton = photoSkeletons[0] as HTMLElement;
    expect(mediaSkeleton.style.width).toBe("100%");
    expect(mediaSkeleton.style.height).toBe("auto");
    expect(mediaSkeleton.style.aspectRatio).toMatch(/^1\.33(\s*\/\s*1)?$/);
    photoView.unmount();

    const groupedView = render(<GroupedPhotosSkeleton groups={2} />);
    expect(groupedView.container.querySelectorAll("section").length).toBe(2);
    expect(groupedView.container.querySelectorAll("[data-masonry-key]").length).toBe(18);
    groupedView.unmount();

    const dayView = render(<MasonryDaySkeletonGrid count={3} />);
    // Multi-photo days render a 2-column mini-waterfall cover while single-photo days use full-bleed cover
    expect(dayView.container.querySelectorAll(".grid-cols-2").length).toBe(2);
    dayView.unmount();

    const organizeView = render(<OrganizeDaySkeleton />);
    expect(
      organizeView.container.querySelector("[data-organize-day-skeleton='true']"),
    ).not.toBeNull();
    expect(organizeView.container.querySelectorAll("[data-masonry-key]").length).toBe(8);
    organizeView.unmount();

    const curationView = render(<CurationDarkroomSkeleton />);
    expect(curationView.container.querySelectorAll("[data-masonry-key]").length).toBe(6);
    curationView.unmount();

    const peopleView = render(<PeopleSkeletonGrid count={1} />);
    const peopleSkeletons = Array.from(
      peopleView.container.querySelectorAll<HTMLElement>('[data-slot="skeleton"]'),
    );
    const avatarSkeleton = peopleSkeletons[0] as HTMLElement;
    expect(avatarSkeleton.style.width).toBe("64px");
    expect(avatarSkeleton.style.height).toBe("64px");
    expect(peopleView.container.querySelector(".grid-cols-2")).not.toBeNull();
    const sampleSkeleton = peopleSkeletons[peopleSkeletons.length - 1] as HTMLElement;
    expect(sampleSkeleton.style.height).toBe("auto");
    expect(sampleSkeleton.style.aspectRatio).toMatch(/^1\.33(\s*\/\s*1)?$/);
    peopleView.unmount();

    const jsonView = render(<JsonResponseSkeleton />);
    const jsonSkeletons = Array.from(
      jsonView.container.querySelectorAll<HTMLElement>('[data-slot="skeleton"]'),
    );
    // index 0..2 are header icon, title & copy pill; index 3..14 are 12 line numbers (20px); index 15 is first code line (24%)
    expect(jsonSkeletons[3]?.style.width).toBe("20px");
    expect(jsonSkeletons[3]?.style.height).toBe("14px");
    expect(jsonSkeletons[15]?.style.width).toBe("24%");
    jsonView.unmount();
  });

  test("desktop layout places monitoring controls and native sign-out anchor in bottom-left SidebarFooter, keeps top AppHeader minimal, and surfaces 503 alert", async () => {
    mockMatchMedia(false);
    window.history.pushState({}, "", "/?month=2026-12");
    globalThis.fetch = makeStubFetch({
      live: Response.json(
        {
          status: "unavailable",
          version: "0.1.0",
          environment: "local",
          database: { connected: true },
          media: { connected: false },
        },
        { status: 503 },
      ),
    });

    const { container, findByText, getByText } = render(<App />);
    await findByText("带小团子公园散步");
    expect(container.querySelectorAll("h1").length).toBe(1);
    expect(getByText(/D1: connected · R2: disconnected/)).toBeTruthy();

    const sidebarFooter = container.querySelector('[data-slot="sidebar-footer"]') as HTMLElement;
    const topHeader = container.querySelector("[data-basalt-header]") as HTMLElement;
    expect(sidebarFooter).not.toBeNull();
    expect(topHeader).not.toBeNull();

    expect(within(sidebarFooter).getByText("DEV · LIVE DATA")).toBeTruthy();
    expect(within(sidebarFooter).getByText("D1 · R2 告警")).toBeTruthy();
    expect(within(sidebarFooter).getByText("模拟离线")).toBeTruthy();
    expect(within(topHeader).queryByText("DEV · LIVE DATA")).toBeNull();
    expect(within(topHeader).queryByText("模拟离线")).toBeNull();

    // Native <a> for /cdn-cgi/access/logout must NOT be prevented by React Router SPA handler
    const signOutLink = within(sidebarFooter).getByLabelText("退出登录") as HTMLAnchorElement;
    expect(signOutLink.tagName).toBe("A");
    expect(signOutLink.getAttribute("href")).toBe("/cdn-cgi/access/logout");
    let preventedBeforeTest = false;
    const guardNav = (e: MouseEvent) => {
      preventedBeforeTest = e.defaultPrevented;
      e.preventDefault();
    };
    window.addEventListener("click", guardNav);
    try {
      fireEvent.click(signOutLink);
      expect(preventedBeforeTest).toBe(false);
    } finally {
      window.removeEventListener("click", guardNav);
    }
  });

  test("all nine routes enforce strictly one h1 and consistent ancestor breadcrumbs across desktop and mobile", async () => {
    const routes: Array<{ path: string; expectBreadcrumbs: number }> = [
      { path: "/", expectBreadcrumbs: 0 },
      { path: "/photos", expectBreadcrumbs: 1 },
      { path: "/stories", expectBreadcrumbs: 1 },
      { path: "/organize", expectBreadcrumbs: 1 },
      { path: "/day/2026-01-01", expectBreadcrumbs: 1 },
      { path: "/people", expectBreadcrumbs: 1 },
      { path: "/curation", expectBreadcrumbs: 1 },
      { path: "/staging", expectBreadcrumbs: 1 },
      { path: "/memories-api", expectBreadcrumbs: 1 },
    ];

    for (const compact of [false, true]) {
      mockMatchMedia(compact);
      for (const route of routes) {
        window.history.pushState({}, "", route.path);
        globalThis.fetch = makeStubFetch();
        const { container } = render(<App />);
        await waitFor(() => {
          expect(container.querySelectorAll("h1").length).toBe(1);
        });
        expect(container.querySelectorAll('nav[aria-label="页面路径"]').length).toBe(
          route.expectBreadcrumbs,
        );
        cleanup();
      }
    }
  });

  test("renders calendar homepage on /, jumps to day-grouped waterfall on /photos, and supports search on /stories", async () => {
    mockMatchMedia(false);
    window.history.pushState({}, "", "/?month=2026-12");
    globalThis.fetch = makeStubFetch();
    window.localStorage.clear();

    const { findByText, findByLabelText, getByLabelText, queryByText } = render(<App />);
    // Default / renders CalendarView with 2026-12-27 day cell linking to /photos?day=2026-12-27
    await findByText("带小团子公园散步");
    const dayLink = await findByLabelText(/2026-12-27 · 2 张/);
    fireEvent.click(dayLink);

    // Clicking calendar day lands on /photos?day=2026-12-27 in day-grouped mode with inline story card
    await findByText("编辑故事");
    fireEvent.click(getByLabelText("回到最新照片"));

    // Toggle 按天分组 OFF -> switches to flat continuous gallery
    const groupToggle = getByLabelText("按天分组");
    fireEvent.click(groupToggle);
    await waitFor(() => {
      expect(queryByText("编辑故事")).toBeNull();
    });

    // Navigate to /stories via Sidebar and verify full-text search + clear
    fireEvent.click(await findByText("每日故事"));
    const searchInput = await waitFor(() => getByLabelText("中文全文检索照片与回忆"));
    fireEvent.change(searchInput, { target: { value: "公园" } });
    await findByText(/命中 1 张照片/);
    fireEvent.click(getByLabelText("清空搜索词"));
    await waitFor(() => {
      expect(queryByText(/命中 1 张照片/)).toBeNull();
    });
  });

  test("surfaces an explicit error banner when /api/live returns non-JSON HTML", async () => {
    mockMatchMedia(false);
    globalThis.fetch = makeStubFetch({
      live: new Response("<html><body>Access Login</body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      }),
    });

    const { findByText } = render(<App />);
    await findByText("无效的 /api/live 响应格式");
  });

  test("toggles simulated offline preview mode cleanly from bottom-left SidebarFooter", async () => {
    mockMatchMedia(false);
    window.history.pushState({}, "", "/?month=2026-12");
    globalThis.fetch = makeStubFetch();

    const { container, findByText } = render(<App />);
    await findByText("带小团子公园散步");
    const sidebarFooter = container.querySelector('[data-slot="sidebar-footer"]') as HTMLElement;
    fireEvent.click(within(sidebarFooter).getByText("模拟离线"));
    await within(sidebarFooter).findByText("恢复 Bridge 直出");
    expect(within(sidebarFooter).getByText("离线降级预览")).toBeTruthy();
  });

  test("compact mobile layout opens and closes navigation drawer and exposes offline toggle inside drawer", async () => {
    mockMatchMedia(true);
    window.history.pushState({}, "", "/?month=2026-12");
    globalThis.fetch = makeStubFetch();

    const { getByLabelText, container, findByText, getByRole, queryByRole } = render(<App />);
    await findByText("带小团子公园散步");
    const menuBtn = getByLabelText("打开导航菜单");
    expect(menuBtn.className).toContain("md:hidden");
    expect(queryByRole("dialog")).toBeNull();
    const desktopSidebar = container.querySelector("[data-basalt-sidebar]");
    expect(desktopSidebar?.parentElement?.className).toContain("hidden");
    expect(desktopSidebar?.parentElement?.className).toContain("md:flex");
    expect(container.querySelectorAll("h1").length).toBe(1);

    fireEvent.click(menuBtn);
    const dialog = await waitFor(() => getByRole("dialog"));
    const drawerToggle = await within(dialog).findByText("模拟离线");
    fireEvent.click(drawerToggle);
    await within(dialog).findByText("恢复 Bridge 直出");

    const closeBtn = within(dialog).getByLabelText("Close navigation");
    fireEvent.click(closeBtn);
    await waitFor(() => {
      expect(queryByRole("dialog")).toBeNull();
    });
  });
});
