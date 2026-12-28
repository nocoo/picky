import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, render, waitFor } from "@testing-library/react";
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

describe("App shell responsive and health display", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  test("desktop layout renders exactly one h1 and shows partial 503 dependency status", async () => {
    mockMatchMedia(false);
    globalThis.fetch = mock(async () =>
      Response.json(
        {
          status: "unavailable",
          version: "0.1.0",
          environment: "local",
          database: { connected: true },
          media: { connected: false },
        },
        { status: 503 },
      ),
    ) as unknown as typeof fetch;

    const { container, findByText, getByText } = render(<App />);
    await findByText("disconnected");
    expect(container.querySelectorAll("h1").length).toBe(1);
    expect(getByText("connected")).toBeTruthy();
    expect(getByText("disconnected")).toBeTruthy();
    expect(getByText("DEV · LIVE DATA")).toBeTruthy();
  });

  test("surfaces an explicit error when /api/live returns 200 with non-JSON HTML", async () => {
    mockMatchMedia(false);
    globalThis.fetch = mock(
      async () =>
        new Response("<html><body>Access Login</body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        }),
    ) as unknown as typeof fetch;

    const { findByText, queryByText } = render(<App />);
    await findByText("无效的 /api/live 响应格式");
    expect(queryByText("正在探测 /api/live ...")).toBeNull();
  });

  test("compact mobile layout renders menu button without mounting permanent desktop rail", async () => {
    mockMatchMedia(true);
    globalThis.fetch = mock(async () =>
      Response.json(
        {
          status: "ok",
          version: "0.1.0",
          environment: "local",
          database: { connected: true },
          media: { connected: true },
        },
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const { getByLabelText, container } = render(<App />);
    await waitFor(() => {
      expect(getByLabelText("打开导航菜单")).toBeTruthy();
    });
    expect(container.querySelectorAll("nav[aria-label='Picky 主导航']").length).toBe(0);
  });
});
