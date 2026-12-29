import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { StrictMode, useState } from "react";
import { MemoryRouter } from "react-router";
import { InfiniteScrollSentinel } from "../components/InfiniteScrollSentinel.tsx";
import { MasonryGrid } from "../components/MasonryPhotoCard.tsx";
import { PhotoFrame } from "../components/PhotoFrame.tsx";
import { bridgeFeedAssetToAlbumPhoto } from "../models/bridge-feed.ts";
import { PhotosView } from "../views/PhotosView.tsx";
import { BridgeSessionProvider } from "./BridgeSessionContext.tsx";
import { useBridgePhotoFeed } from "./useBridgePhotoFeed.ts";
import { useInfiniteScroll } from "./useInfiniteScroll.ts";

describe("bridge-feed model, useBridgePhotoFeed, and useInfiniteScroll", () => {
  const originalFetch = globalThis.fetch;
  const originalIO = globalThis.IntersectionObserver;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    globalThis.IntersectionObserver = originalIO;
    window.sessionStorage.clear();
  });

  test("bridgeFeedAssetToAlbumPhoto maps Apple Photos asset cleanly to AlbumPhoto", () => {
    const photo = bridgeFeedAssetToAlbumPhoto({
      localId: "A1/L0/001",
      filename: "IMG_1001.PNG",
      creationTs: 1_798_250_042,
      pixelWidth: 1179,
      pixelHeight: 2556,
      isFavorite: true,
      isScreenshot: true,
      isLivePhoto: false,
      isUserAdjusted: true,
      canDelete: true,
      lat: 39.9,
      lng: 116.4,
      signedThumbPath: "/assets/A1%2FL0%2F001/image?size=512&network=0&exp=9999999999&sig=x",
    });

    expect(photo.localId).toBe("A1/L0/001");
    expect(photo.effectiveCategory).toBe("screenshot");
    expect(photo.isFavorite).toBe(true);
    expect(photo.adjustmentsState).toBe(1);
    expect(photo.cloudSyncTier).toBe("none");
    expect(photo.dayKey).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(photo.monthDay).toBe(photo.dayKey.slice(5));

    // P1-2: Respects authoritative Bridge dayKey & captureTzOffset across midnight cross-TZ boundaries
    const midnightCrossTz = bridgeFeedAssetToAlbumPhoto({
      localId: "TZ/L0/001",
      filename: "MIDNIGHT.HEIC",
      creationTs: Math.floor(Date.parse("2026-12-14T00:30:00+08:00") / 1000),
      dayKey: "2026-12-14",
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
      signedThumbPath: "/assets/TZ/image?size=512&network=0&exp=9999999999&sig=x",
    });
    expect(midnightCrossTz.dayKey).toBe("2026-12-14");
    expect(midnightCrossTz.monthDay).toBe("12-14");
    expect(midnightCrossTz.captureTzOffset).toBe(28800);

    // P1-2: Preserves valid negative pre-1970 timestamps without clamping to 1970-01-01
    const pre1970Ts = Math.floor(Date.parse("1965-04-10T12:00:00Z") / 1000);
    const historical = bridgeFeedAssetToAlbumPhoto({
      localId: "OLD/L0/001",
      filename: "1965.JPG",
      creationTs: pre1970Ts,
      captureTzOffset: 0,
      pixelWidth: 2000,
      pixelHeight: 1500,
      isFavorite: false,
      isScreenshot: false,
      isLivePhoto: false,
      isUserAdjusted: false,
      canDelete: true,
      lat: null,
      lng: null,
      signedThumbPath: "/assets/OLD/image?size=512&network=0&exp=9999999999&sig=x",
    });
    expect(historical.creationTs).toBe(pre1970Ts);
    expect(historical.dayKey).toBe("1965-04-10");
    expect(historical.monthDay).toBe("04-10");
  });

  test("useBridgePhotoFeed paginates, deduplicates, recovers from 401 without wiping page 1, and primes PhotoFrame with zero /media/sign calls", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    let sessionVersion = 1;
    let mediaSignCalls = 0;
    let feedCalls = 0;

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-feed",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            sessionToken: `tok-v${sessionVersion}`,
            expiresAt: nowSec + 600,
          },
        });
      }
      if (url.endsWith("/health")) {
        return Response.json({
          online: true,
          version: "0.4.0",
          deleteProtocolVersion: 3,
          deviceId: "mac-feed",
          libraryId: "LIB-FEED/L0/040",
          canConsumeGrant: true,
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 3,
        });
      }
      if (url.endsWith("/media/sign")) {
        mediaSignCalls += 1;
        return Response.json({ exp: nowSec + 300, items: [] });
      }
      if (url.includes("/assets/feed")) {
        feedCalls += 1;
        const parsed = new URL(url);
        const offset = Number(parsed.searchParams.get("offset") ?? "0");
        const auth = (init?.headers as Record<string, string> | undefined)?.authorization ?? "";
        const exp = nowSec + 300;

        if (offset === 0) {
          return Response.json({
            totalCount: 3,
            offset: 0,
            limit: 2,
            hasMore: true,
            nextOffset: 2,
            signExp: exp,
            items: [
              {
                localId: "P1/L0/001",
                filename: "IMG_1.HEIC",
                creationTs: nowSec - 100,
                pixelWidth: 4032,
                pixelHeight: 3024,
                isFavorite: true,
                isScreenshot: false,
                isLivePhoto: false,
                isUserAdjusted: false,
                canDelete: true,
                lat: null,
                lng: null,
                signedThumbPath: `/assets/P1%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p1`,
              },
              {
                localId: "P2/L0/001",
                filename: "IMG_2.HEIC",
                creationTs: nowSec - 200,
                pixelWidth: 3024,
                pixelHeight: 4032,
                isFavorite: false,
                isScreenshot: false,
                isLivePhoto: false,
                isUserAdjusted: false,
                canDelete: true,
                lat: null,
                lng: null,
                signedThumbPath: `/assets/P2%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p2`,
              },
            ],
          });
        }

        // Simulate 401 on page 2 with tok-v1 -> transparent refresh to tok-v2
        if (offset === 2 && auth === "Bearer tok-v1") {
          sessionVersion = 2;
          return Response.json({ error: "expired" }, { status: 401 });
        }

        // Return overlapping P2 (must deduplicate!) + new P3
        return Response.json({
          totalCount: 3,
          offset: 2,
          limit: 2,
          hasMore: false,
          nextOffset: 3,
          signExp: exp,
          items: [
            {
              localId: "P2/L0/001",
              filename: "IMG_2.HEIC",
              creationTs: nowSec - 200,
              pixelWidth: 3024,
              pixelHeight: 4032,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: null,
              lng: null,
              signedThumbPath: `/assets/P2%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p2`,
            },
            {
              localId: "P3/L0/001",
              filename: "IMG_3.HEIC",
              creationTs: nowSec - 300,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: null,
              lng: null,
              signedThumbPath: `/assets/P3%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p3`,
            },
          ],
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    function FeedHarness() {
      const feed = useBridgePhotoFeed({ enabled: true, pageSize: 2 });
      return (
        <div>
          <span data-testid="meta">
            {feed.photos.length}/{feed.totalCount}|more:{feed.hasMore ? 1 : 0}
          </span>
          <button type="button" onClick={feed.loadMore}>
            more
          </button>
          <div data-testid="grid">
            {feed.photos.map((photo) => (
              <PhotoFrame key={photo.localId} photo={photo} desiredSize="thumb" />
            ))}
          </div>
        </div>
      );
    }

    const { getByTestId, getByText } = render(
      <StrictMode>
        <BridgeSessionProvider>
          <FeedHarness />
        </BridgeSessionProvider>
      </StrictMode>,
    );

    await waitFor(() => {
      expect(getByTestId("meta").textContent).toBe("2/3|more:1");
    });

    // All Page 1 imgs rendered directly from pre-signed feed URLs with ZERO /media/sign round-trip!
    const imgs1 = Array.from(getByTestId("grid").querySelectorAll("img"));
    expect(imgs1.length).toBe(2);
    expect(imgs1[0]?.getAttribute("src")).toContain("sig=p1");
    expect(imgs1[1]?.getAttribute("src")).toContain("sig=p2");
    expect(mediaSignCalls).toBe(0);

    // Mark Page 1 imgs as loaded so they stay pinned across the upcoming 401 session refresh.
    for (const img of imgs1) {
      fireEvent.load(img);
    }

    // Trigger Page 2 (hits 401 -> refreshes session -> appends deduplicated P3 without wiping P1/P2)
    fireEvent.click(getByText("more"));
    await waitFor(() => {
      expect(getByTestId("meta").textContent).toBe("3/3|more:0");
    });
    expect(feedCalls).toBe(3); // page1 + page2(401) + page2(retry)
    const imgs2 = Array.from(getByTestId("grid").querySelectorAll("img"));
    expect(imgs2.length).toBe(3);
    expect(imgs2[0]).toBe(imgs1[0]);
    expect(imgs2[2]?.getAttribute("src")).toContain("sig=p3");
  });

  test("useInfiniteScroll binds to [data-basalt-island] scroll root and fires once per intersection", () => {
    let observedRoot: Element | Document | null | undefined;
    const hook: { fire: ((intersecting: boolean) => void) | null } = { fire: null };

    class MockIntersectionObserver implements IntersectionObserver {
      readonly root: Element | Document | null;
      readonly rootMargin: string;
      readonly scrollMargin = "0px";
      readonly thresholds: ReadonlyArray<number> = [0];
      private callback: IntersectionObserverCallback;

      constructor(cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) {
        this.callback = cb;
        this.root = opts?.root ?? null;
        this.rootMargin = opts?.rootMargin ?? "0px";
        observedRoot = this.root;
      }

      observe(target: Element) {
        hook.fire = (isIntersecting: boolean) => {
          this.callback(
            [{ isIntersecting, target } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
        };
      }
      unobserve() {}
      disconnect() {}
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }

    globalThis.IntersectionObserver = MockIntersectionObserver;

    let loadCalls = 0;
    function ScrollHarness({ loading }: { loading: boolean }) {
      const { sentinelRef } = useInfiniteScroll({
        enabled: true,
        hasMore: true,
        loading,
        onLoadMore: () => {
          loadCalls += 1;
        },
      });
      return (
        <div data-basalt-island="inset" style={{ overflowY: "auto" }}>
          <div ref={sentinelRef} data-testid="sentinel" />
        </div>
      );
    }

    const { container, rerender } = render(<ScrollHarness loading={false} />);
    const island = container.querySelector("[data-basalt-island]");
    expect(observedRoot).toBe(island);

    hook.fire?.(false);
    expect(loadCalls).toBe(0);

    hook.fire?.(true);
    hook.fire?.(true); // duplicate firing before loading flips must be suppressed
    expect(loadCalls).toBe(1);

    rerender(<ScrollHarness loading={true} />);
    hook.fire?.(true);
    expect(loadCalls).toBe(1);
  });

  test("InfiniteScrollSentinel halts auto-retry after persistent 500 error until explicit retry click (P1-1)", async () => {
    let observeCount = 0;

    class MockIO implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = "0px";
      readonly scrollMargin = "0px";
      readonly thresholds: ReadonlyArray<number> = [0];
      private cb: IntersectionObserverCallback;
      private disconnected = false;
      constructor(cb: IntersectionObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element) {
        observeCount += 1;
        // Simulate real browser IntersectionObserver immediately reporting a sentinel still in viewport!
        queueMicrotask(() => {
          if (this.disconnected) return;
          this.cb(
            [{ isIntersecting: true, target } as IntersectionObserverEntry],
            this as unknown as IntersectionObserver,
          );
        });
      }
      unobserve() {}
      disconnect() {
        this.disconnected = true;
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    globalThis.IntersectionObserver = MockIO;

    let fetchCount = 0;
    function ErrorHarness() {
      const [loading, setLoading] = useState(false);
      const [err, setErr] = useState<string | null>(null);
      const triggerFetch = () => {
        fetchCount += 1;
        setLoading(true);
        setErr(null);
        queueMicrotask(() => {
          setErr("HTTP 500 Internal Server Error");
          setLoading(false);
        });
      };
      return (
        <InfiniteScrollSentinel
          hasMore={true}
          loading={loading}
          error={err}
          itemCount={60}
          onLoadMore={triggerFetch}
          onRetry={triggerFetch}
        />
      );
    }

    const { findByText } = render(<ErrorHarness />);

    await findByText("HTTP 500 Internal Server Error");
    expect(fetchCount).toBe(1);
    // Error state MUST prevent observer re-registration so an intersecting sentinel never loops!
    expect(observeCount).toBe(1);

    await new Promise((r) => setTimeout(r, 40));
    expect(fetchCount).toBe(1);
    expect(observeCount).toBe(1);

    // Clicking explicit retry fires exactly once more
    fireEvent.click(await findByText("重试加载"));
    await waitFor(() => {
      expect(fetchCount).toBe(2);
    });
  });

  test("MasonryGrid with >240 items works in 375px single-column mobile and desktop->mobile resize without going blank (P1-1)", async () => {
    const items = Array.from({ length: 300 }, (_, i) => ({ id: `day-${i}` }));
    let mockWidth = 375;
    const roCallbacks: ResizeObserverCallback[] = [];
    const origRO = globalThis.ResizeObserver;
    const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;

    class MockRO implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        roCallbacks.push(cb);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockRO;

    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.hasAttribute("data-masonry-key")) {
        return {
          x: 0,
          y: 0,
          top: 0,
          bottom: 240,
          left: 0,
          right: mockWidth,
          width: mockWidth,
          height: 240,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        x: 0,
        y: 0,
        top: 0,
        bottom: 900,
        left: 0,
        right: mockWidth,
        width: mockWidth,
        height: 900,
        toJSON: () => ({}),
      } as DOMRect;
    };

    try {
      // 1. Direct mount at 375px single-column mobile on 300-item `days` list
      const { container } = render(
        <div data-basalt-island="inset" style={{ overflowY: "auto" }}>
          <MasonryGrid
            items={items}
            variant="days"
            getKey={(item) => item.id}
            getWeight={() => 1.0}
            renderItem={(item) => <div>{item.id}</div>}
          />
        </div>,
      );

      const mobileMounted = container.querySelectorAll("[data-masonry-key]").length;
      expect(mobileMounted).toBeGreaterThan(0);
      expect(mobileMounted).toBeLessThan(60);

      // 2. Resize desktop (1100px, 5 cols) -> mobile (375px, 1 col) keeps list populated & windowed
      mockWidth = 1100;
      act(() => {
        for (const cb of roCallbacks) cb([], {} as ResizeObserver);
      });
      await waitFor(() => {
        expect(container.querySelectorAll("[data-masonry-key]").length).toBeGreaterThan(
          mobileMounted,
        );
      });
      mockWidth = 375;
      act(() => {
        for (const cb of roCallbacks) cb([], {} as ResizeObserver);
      });
      await waitFor(() => {
        const resizedCount = container.querySelectorAll("[data-masonry-key]").length;
        expect(resizedCount).toBeGreaterThan(0);
        expect(resizedCount).toBeLessThan(60);
      });
    } finally {
      globalThis.ResizeObserver = origRO;
      HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
    }
  });

  test("MasonryGrid with >240 items never mounts all items on initial mount and preserves focused card (P1-2, P3-10)", async () => {
    const items = Array.from({ length: 300 }, (_, i) => ({ id: `item-${i}` }));
    const everRenderedIds = new Set<string>();
    let gridTop = 0;
    const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;

    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.dataset.basaltIsland !== undefined) {
        return {
          x: 0,
          y: 0,
          top: 0,
          bottom: 900,
          left: 0,
          right: 1100,
          width: 1100,
          height: 900,
          toJSON: () => ({}),
        } as DOMRect;
      }
      if (this.hasAttribute("data-masonry-key")) {
        return {
          x: 0,
          y: 0,
          top: 0,
          bottom: 200,
          left: 0,
          right: 170,
          width: 170,
          height: 200,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        x: 0,
        y: gridTop,
        top: gridTop,
        bottom: gridTop + 10_000,
        left: 0,
        right: 1100,
        width: 1100,
        height: 10_000,
        toJSON: () => ({}),
      } as DOMRect;
    };

    try {
      const { container, getByText } = render(
        <div data-basalt-island="inset" style={{ overflowY: "auto" }}>
          <MasonryGrid
            items={items}
            variant="gallery"
            getKey={(item) => item.id}
            getWeight={() => 1.2}
            renderItem={(item) => {
              everRenderedIds.add(item.id);
              return <button type="button">{item.id}</button>;
            }}
          />
        </div>,
      );

      const mounted = container.querySelectorAll("[data-masonry-key]").length;
      expect(mounted).toBeGreaterThan(0);
      expect(mounted).toBeLessThan(200);
      // Initial mount MUST NOT render off-window items (200..299) even once!
      expect(everRenderedIds.size).toBeLessThan(200);
      expect(everRenderedIds.has("item-299")).toBe(false);

      // Focus item-0 and scroll grid far upward so item-0/item-1 fall >2400px above viewport
      const item0Btn = getByText("item-0");
      fireEvent.focus(item0Btn);
      gridTop = -6000;
      const island = container.querySelector("[data-basalt-island]")!;
      fireEvent.scroll(island);

      // Even after scrolling far past overscan, focused item-0 stays mounted while item-1 unmounts
      await waitFor(() => {
        expect(container.querySelector('[data-masonry-key="item-1"]')).toBeNull();
        expect(container.querySelector('[data-masonry-key="item-0"]')).not.toBeNull();
      });
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect;
    }
  });

  test("useBridgePhotoFeed preserves loaded photos on refresh failure and retries reset via retryLoadMore (P2-3)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    let feedCalls = 0;

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-retry",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            sessionToken: "tok-retry",
            expiresAt: nowSec + 600,
          },
        });
      }
      if (url.endsWith("/health")) {
        return Response.json({
          online: true,
          version: "0.4.0",
          deleteProtocolVersion: 3,
          deviceId: "mac-retry",
          libraryId: "LIB-RETRY/L0/040",
          canConsumeGrant: true,
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 1,
        });
      }
      if (url.includes("/assets/feed")) {
        feedCalls += 1;
        if (feedCalls === 2) {
          return Response.json({ error: "transient" }, { status: 503 });
        }
        const exp = nowSec + 300;
        return Response.json({
          totalCount: 1,
          offset: 0,
          limit: 60,
          hasMore: false,
          nextOffset: 1,
          snapshotId: `snap-${feedCalls}`,
          signExp: exp,
          items: [
            {
              localId: `R${feedCalls}/L0/001`,
              filename: `IMG_${feedCalls}.HEIC`,
              creationTs: nowSec - 10,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: null,
              lng: null,
              signedThumbPath: `/assets/R${feedCalls}%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=r${feedCalls}`,
            },
          ],
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    function RefreshHarness() {
      const feed = useBridgePhotoFeed({ enabled: true });
      return (
        <div>
          <span data-testid="state">
            {feed.photos[0]?.localId ?? "none"}|{feed.error ?? "ok"}
          </span>
          <button type="button" onClick={feed.refresh}>
            refresh
          </button>
          <button type="button" onClick={feed.retryLoadMore}>
            retry
          </button>
        </div>
      );
    }

    const { getByTestId, getByText } = render(
      <BridgeSessionProvider>
        <RefreshHarness />
      </BridgeSessionProvider>,
    );

    await waitFor(() => {
      expect(getByTestId("state").textContent).toBe("R1/L0/001|ok");
    });

    // Trigger refresh -> fails 503 -> MUST retain R1/L0/001 and surface error
    fireEvent.click(getByText("refresh"));
    await waitFor(() => {
      expect(getByTestId("state").textContent).toContain("R1/L0/001|");
      expect(getByTestId("state").textContent).toContain("503");
    });

    // Clicking retryLoadMore MUST retry the failed reset even though hasMore === false!
    fireEvent.click(getByText("retry"));
    await waitFor(() => {
      expect(getByTestId("state").textContent).toBe("R3/L0/001|ok");
    });
    expect(feedCalls).toBe(3);
  });

  test("useBridgePhotoFeed resets cleanly on 409 SNAPSHOT_EXPIRED without merging snapshots (P2-1)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const seenRequests: string[] = [];

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-snap",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            sessionToken: "tok-snap",
            expiresAt: nowSec + 600,
          },
        });
      }
      if (url.endsWith("/health")) {
        return Response.json({
          online: true,
          version: "0.4.0",
          deleteProtocolVersion: 3,
          deviceId: "mac-snap",
          libraryId: "LIB-SNAP/L0/040",
          canConsumeGrant: true,
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 4,
        });
      }
      if (url.includes("/assets/feed")) {
        const parsed = new URL(url);
        const offset = Number(parsed.searchParams.get("offset") ?? "0");
        const snapshot = parsed.searchParams.get("snapshot") ?? "";
        seenRequests.push(`${offset}:${snapshot}`);
        const exp = nowSec + 300;

        if (offset === 2 && snapshot === "snap-old") {
          return Response.json(
            {
              error: {
                code: "SNAPSHOT_EXPIRED",
                message: "Feed snapshot expired; restart pagination from offset 0",
              },
            },
            { status: 409 },
          );
        }

        const isResetAfterExpire = seenRequests.length >= 3;
        const prefix = isResetAfterExpire ? "NEW" : "OLD";
        const snapId = isResetAfterExpire ? "snap-new" : "snap-old";
        return Response.json({
          totalCount: 4,
          offset: 0,
          limit: 2,
          hasMore: true,
          nextOffset: 2,
          snapshotId: snapId,
          signExp: exp,
          items: [
            {
              localId: `${prefix}1/L0/001`,
              filename: `${prefix}_1.HEIC`,
              creationTs: nowSec - 10,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: null,
              lng: null,
              signedThumbPath: `/assets/${prefix}1%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=a`,
            },
            {
              localId: `${prefix}2/L0/001`,
              filename: `${prefix}_2.HEIC`,
              creationTs: nowSec - 20,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: null,
              lng: null,
              signedThumbPath: `/assets/${prefix}2%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=b`,
            },
          ],
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    function SnapHarness() {
      const feed = useBridgePhotoFeed({ enabled: true, pageSize: 2 });
      return (
        <div>
          <span data-testid="ids">{feed.photos.map((p) => p.localId).join(",")}</span>
          <span data-testid="err">{feed.error ?? "ok"}</span>
          <button type="button" onClick={feed.loadMore}>
            more
          </button>
        </div>
      );
    }

    const { getByTestId, getByText } = render(
      <BridgeSessionProvider>
        <SnapHarness />
      </BridgeSessionProvider>,
    );

    await waitFor(() => {
      expect(getByTestId("ids").textContent).toBe("OLD1/L0/001,OLD2/L0/001");
    });

    // Append with expired snap-old -> 409 SNAPSHOT_EXPIRED -> controlled reset to snap-new (never mixes OLD+NEW!)
    fireEvent.click(getByText("more"));
    await waitFor(() => {
      expect(getByTestId("ids").textContent).toBe("NEW1/L0/001,NEW2/L0/001");
    });
    expect(getByTestId("err").textContent).toBe("ok");
    expect(seenRequests).toEqual(["0:", "2:snap-old", "0:"]);
  });

  test("useBridgePhotoFeed restarts from offset 0 when 409-triggered reset is aborted by disable -> enable (Round 3 P2-1)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const seenRequests: string[] = [];
    let pendingResetSignal: AbortSignal | undefined;

    const makeAsset = (id: string, sig: string, exp: number) => ({
      localId: id,
      filename: `${id.replaceAll("/", "_")}.HEIC`,
      creationTs: nowSec - 10,
      pixelWidth: 4032,
      pixelHeight: 3024,
      isFavorite: false,
      isScreenshot: false,
      isLivePhoto: false,
      isUserAdjusted: false,
      canDelete: true,
      lat: null,
      lng: null,
      signedThumbPath: `/assets/${encodeURIComponent(id)}/image?size=512&network=0&exp=${exp}&sig=${sig}`,
    });

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-r3",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            sessionToken: "tok-r3",
            expiresAt: nowSec + 600,
          },
        });
      }
      if (url.endsWith("/health")) {
        return Response.json({
          online: true,
          version: "0.4.0",
          deleteProtocolVersion: 3,
          deviceId: "mac-r3",
          libraryId: "LIB-R3/L0/040",
          canConsumeGrant: true,
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 4,
        });
      }
      if (url.includes("/assets/feed")) {
        const parsed = new URL(url);
        const offset = Number(parsed.searchParams.get("offset") ?? "0");
        const snapshot = parsed.searchParams.get("snapshot") ?? "";
        seenRequests.push(`${offset}:${snapshot}`);
        const exp = nowSec + 300;

        if (seenRequests.length === 1) {
          return Response.json({
            totalCount: 4,
            offset: 0,
            limit: 2,
            hasMore: true,
            nextOffset: 2,
            snapshotId: "snap-a",
            signExp: exp,
            items: [makeAsset("A1/L0/001", "a1", exp), makeAsset("A2/L0/001", "a2", exp)],
          });
        }

        if (seenRequests.length === 2) {
          return Response.json(
            { error: { code: "SNAPSHOT_EXPIRED", message: "expired" } },
            { status: 409 },
          );
        }

        if (seenRequests.length === 3) {
          // Hang until aborted by disabling the feed!
          pendingResetSignal = init?.signal ?? undefined;
          return await new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }

        return Response.json({
          totalCount: 4,
          offset: 0,
          limit: 2,
          hasMore: true,
          nextOffset: 2,
          snapshotId: "snap-b",
          signExp: exp,
          items: [makeAsset("B1/L0/001", "b1", exp), makeAsset("B2/L0/001", "b2", exp)],
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    function ToggleHarness() {
      const [enabled, setEnabled] = useState(true);
      const feed = useBridgePhotoFeed({ enabled, pageSize: 2 });
      return (
        <div>
          <span data-testid="ids">{feed.photos.map((p) => p.localId).join(",")}</span>
          <span data-testid="gen">{feed.resetGeneration}</span>
          <button type="button" onClick={feed.loadMore}>
            more
          </button>
          <button type="button" onClick={() => setEnabled((v) => !v)}>
            toggle
          </button>
        </div>
      );
    }

    const { getByTestId, getByText } = render(
      <BridgeSessionProvider>
        <ToggleHarness />
      </BridgeSessionProvider>,
    );

    await waitFor(() => {
      expect(getByTestId("ids").textContent).toBe("A1/L0/001,A2/L0/001");
    });

    // Trigger append -> 409 SNAPSHOT_EXPIRED -> starts pending reset (request #3)
    fireEvent.click(getByText("more"));
    await waitFor(() => {
      expect(seenRequests.length).toBe(3);
    });

    // Disable feed mid-reset -> aborts request #3; then re-enable -> MUST restart from offset 0!
    fireEvent.click(getByText("toggle"));
    await waitFor(() => {
      expect(pendingResetSignal?.aborted).toBe(true);
    });
    fireEvent.click(getByText("toggle"));

    await waitFor(() => {
      expect(getByTestId("ids").textContent).toBe("B1/L0/001,B2/L0/001");
    });
    expect(seenRequests).toEqual(["0:", "2:snap-a", "0:", "0:"]);
    expect(Number(getByTestId("gen").textContent)).toBe(2);
  });

  test("useBridgePhotoFeed aborts in-flight append on unmount even after cache-hit re-activation (Round 3 P3-3)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    let appendSignal: AbortSignal | undefined;

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-unmount",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            sessionToken: "tok-unmount",
            expiresAt: nowSec + 600,
          },
        });
      }
      if (url.endsWith("/health")) {
        return Response.json({
          online: true,
          version: "0.4.0",
          deleteProtocolVersion: 3,
          deviceId: "mac-unmount",
          libraryId: "LIB-UNMOUNT/L0/040",
          canConsumeGrant: true,
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 4,
        });
      }
      if (url.includes("/assets/feed")) {
        const parsed = new URL(url);
        const offset = Number(parsed.searchParams.get("offset") ?? "0");
        const exp = nowSec + 300;
        if (offset === 0) {
          return Response.json({
            totalCount: 4,
            offset: 0,
            limit: 2,
            hasMore: true,
            nextOffset: 2,
            snapshotId: "snap-u",
            signExp: exp,
            items: [
              {
                localId: "U1/L0/001",
                filename: "U1.HEIC",
                creationTs: nowSec - 10,
                pixelWidth: 4032,
                pixelHeight: 3024,
                isFavorite: false,
                isScreenshot: false,
                isLivePhoto: false,
                isUserAdjusted: false,
                canDelete: true,
                lat: null,
                lng: null,
                signedThumbPath: `/assets/U1%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=u1`,
              },
            ],
          });
        }
        appendSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    function CacheUnmountHarness({ enabled }: { enabled: boolean }) {
      const feed = useBridgePhotoFeed({ enabled, pageSize: 2 });
      return (
        <div>
          <span data-testid="count">{feed.photos.length}</span>
          <button type="button" onClick={feed.loadMore}>
            more
          </button>
        </div>
      );
    }

    function Wrapper() {
      const [enabled, setEnabled] = useState(true);
      const [mounted, setMounted] = useState(true);
      return (
        <BridgeSessionProvider>
          <button type="button" onClick={() => setEnabled((v) => !v)}>
            toggle
          </button>
          <button type="button" onClick={() => setMounted(false)}>
            unmount-child
          </button>
          {mounted ? <CacheUnmountHarness enabled={enabled} /> : null}
        </BridgeSessionProvider>
      );
    }

    const { getByTestId, getByText } = render(<Wrapper />);
    await waitFor(() => {
      expect(getByTestId("count").textContent).toBe("1");
    });

    // Disable -> Re-enable (hits cached identity branch!), then trigger append and unmount child
    fireEvent.click(getByText("toggle"));
    fireEvent.click(getByText("toggle"));
    fireEvent.click(getByText("more"));
    await waitFor(() => {
      expect(appendSignal).toBeDefined();
    });
    expect(appendSignal?.aborted).toBe(false);

    fireEvent.click(getByText("unmount-child"));
    expect(appendSignal?.aborted).toBe(true);
  });

  test("PhotosView lightbox closes on snapshot reset and never re-opens on later scroll (Round 3 P2-2)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    let feedPhase = 0;

    const makeItem = (id: string, filename: string, exp: number) => ({
      localId: id,
      filename,
      creationTs: nowSec - 60,
      pixelWidth: 4032,
      pixelHeight: 3024,
      isFavorite: false,
      isScreenshot: false,
      isLivePhoto: false,
      isUserAdjusted: false,
      canDelete: true,
      lat: null,
      lng: null,
      signedThumbPath: `/assets/${encodeURIComponent(id)}/image?size=512&network=0&exp=${exp}&sig=${filename}`,
    });

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-lb",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            sessionToken: "tok-lb",
            expiresAt: nowSec + 600,
          },
        });
      }
      if (url.endsWith("/health")) {
        return Response.json({
          online: true,
          version: "0.4.0",
          deleteProtocolVersion: 3,
          deviceId: "mac-lb",
          libraryId: "LIB-LB/L0/040",
          canConsumeGrant: true,
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 4,
        });
      }
      if (url.includes("/api/days/by-keys")) {
        return Response.json({ days: {} });
      }
      if (url.includes("/api/days")) {
        return Response.json({
          days: [],
          totalDays: 0,
          filteredTotalDays: 0,
          hasMore: false,
          stats: {
            totalDays: 0,
            totalPhotos: 0,
            totalReviewedGroups: 0,
            totalPendingGroups: 0,
            totalStagedDeletes: 0,
            hdSyncedDays: 0,
          },
        });
      }
      if (url.includes("/api/on-this-day")) {
        return Response.json({
          monthDay: "12-29",
          exactMatches: [],
          nearbyMatches: [],
          recentHighlights: [],
        });
      }
      if (url.endsWith("/media/sign")) {
        return Response.json({ exp: nowSec + 300, items: [] });
      }
      if (url.includes("/assets/feed")) {
        const exp = nowSec + 300;
        feedPhase += 1;
        // Phase 1: initial page 1 (contains P1, P2) with hasMore=true
        if (feedPhase === 1) {
          return Response.json({
            totalCount: 4,
            offset: 0,
            limit: 60,
            hasMore: true,
            nextOffset: 2,
            snapshotId: "snap-1",
            signExp: exp,
            items: [
              makeItem("P1/L0/001", "IMG_P1.HEIC", exp),
              makeItem("P2/L0/001", "IMG_P2.HEIC", exp),
            ],
          });
        }
        // Phase 2: lightbox prefetch append triggers 409 SNAPSHOT_EXPIRED
        if (feedPhase === 2) {
          return Response.json(
            { error: { code: "SNAPSHOT_EXPIRED", message: "expired" } },
            { status: 409 },
          );
        }
        // Phase 3: controlled reset replaces list with P3, P4 (P2 disappears!)
        if (feedPhase === 3) {
          return Response.json({
            totalCount: 4,
            offset: 0,
            limit: 60,
            hasMore: true,
            nextOffset: 2,
            snapshotId: "snap-2",
            signExp: exp,
            items: [
              makeItem("P3/L0/001", "IMG_P3.HEIC", exp),
              makeItem("P4/L0/001", "IMG_P4.HEIC", exp),
            ],
          });
        }
        // Phase 4: subsequent page 2 re-introduces P2 — Lightbox MUST stay closed!
        return Response.json({
          totalCount: 4,
          offset: 2,
          limit: 60,
          hasMore: false,
          nextOffset: 4,
          snapshotId: "snap-2",
          signExp: exp,
          items: [makeItem("P2/L0/001", "IMG_P2.HEIC", exp)],
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const { findByRole, queryByRole, findByText } = render(
      <MemoryRouter>
        <BridgeSessionProvider>
          <PhotosView />
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    // Wait for page 1 photo card (P2) directly on PhotosView and open Lightbox -> triggers prefetch -> 409 -> reset to P3/P4
    const p2Card = await findByText("IMG_P2.HEIC");
    fireEvent.click(p2Card);

    // After 409 controlled reset completes, P3 appears and Lightbox is closed
    await findByText("IMG_P3.HEIC");
    await waitFor(() => {
      expect(queryByRole("dialog")).toBeNull();
    });

    // Now click "加载更多" so P2 re-enters the list on page 2 — Lightbox MUST NOT resurrect!
    const loadMoreBtn = await findByRole("button", { name: /加载更多/ });
    fireEvent.click(loadMoreBtn);
    await findByText("IMG_P2.HEIC");
    expect(queryByRole("dialog")).toBeNull();
  });
});
