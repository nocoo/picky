import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { App } from "./App.tsx";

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
            highlights: [],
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
    return Response.json({ error: { code: "NOT_FOUND", message: "Not found" } }, { status: 404 });
  }) as unknown as typeof fetch;
}

describe("App shell, responsive layout, single-h1 ownership, Bridge offline toggle, and health display", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    window.sessionStorage.clear();
    window.history.pushState({}, "", "/");
  });

  test("desktop layout renders exactly one h1, timeline story, and surfaces partial 503 health alert", async () => {
    mockMatchMedia(false);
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
    expect(getByText("DEV · LIVE DATA")).toBeTruthy();
  });

  test("desktop DayTheater error state still renders exactly one h1", async () => {
    mockMatchMedia(false);
    window.history.pushState({}, "", "/day/2026-01-01");
    globalThis.fetch = makeStubFetch();

    const { container, findByText } = render(<App />);
    await findByText("加载单日剧场失败");
    expect(container.querySelectorAll("h1").length).toBe(1);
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

  test("toggles simulated offline preview mode cleanly from header", async () => {
    mockMatchMedia(false);
    globalThis.fetch = makeStubFetch();

    const { findByText, getByText } = render(<App />);
    await findByText("带小团子公园散步");
    fireEvent.click(getByText("模拟离线"));
    await findByText("恢复 Bridge 直出");
    expect(getByText("离线降级预览")).toBeTruthy();
  });

  test("compact mobile layout renders menu button, zero permanent desktop rail, and exactly one h1", async () => {
    mockMatchMedia(true);
    globalThis.fetch = makeStubFetch();

    const { getByLabelText, container, findByText } = render(<App />);
    await findByText("带小团子公园散步");
    await waitFor(() => {
      expect(getByLabelText("打开导航菜单")).toBeTruthy();
    });
    expect(container.querySelectorAll("nav[aria-label='Picky 主导航']").length).toBe(0);
    expect(container.querySelectorAll("h1").length).toBe(1);
  });
});
