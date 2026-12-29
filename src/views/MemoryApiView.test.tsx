import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryApiView } from "./MemoryApiView.tsx";

describe("MemoryApiView stale response race protection", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  test("clears display response immediately when switching to external and ignores out-of-order stale display responses", async () => {
    const delayed: { resolve: ((res: Response) => void) | null } = { resolve: null };

    globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/days")) {
        return Promise.resolve(
          Response.json({
            days: [{ dayKey: "2026-12-26" }],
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
          }),
        );
      }
      if (url.includes("/api/memories-preview/") && url.includes("alias_mode=display")) {
        return new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
          delayed.resolve = resolve;
        });
      }
      if (url.includes("/api/memories-preview/") && url.includes("alias_mode=external")) {
        return Promise.resolve(
          Response.json({
            aliasMode: "external",
            day: { storyTitle: "和 小朋友 散步" },
          }),
        );
      }
      return Promise.resolve(Response.json({}, { status: 404 }));
    }) as unknown as typeof fetch;

    const { findByText, getByText, queryByText } = render(<MemoryApiView />);
    await findByText(/小朋友/);
    expect(getByText("只读脱敏（对外）")).toBeTruthy();

    // Switch to display mode (response stays pending) -> privacy badge immediately warns private names
    fireEvent.click(getByText("相册昵称"));
    expect(getByText("含私密昵称（仅本机调试）")).toBeTruthy();
    expect(queryByText("只读脱敏（对外）")).toBeNull();
    await waitFor(() => {
      expect(delayed.resolve).not.toBeNull();
    });

    // Switch back to external before display finishes -> badge restores to external safe indicator
    fireEvent.click(getByText("对外别名"));
    expect(getByText("只读脱敏（对外）")).toBeTruthy();
    await findByText(/小朋友/);

    // Even if the delayed display promise somehow resolves later, UI must stay on external response
    delayed.resolve?.(
      Response.json({ aliasMode: "display", day: { storyTitle: "私密昵称不应出现" } }),
    );
    await waitFor(() => {
      expect(queryByText(/私密昵称不应出现/)).toBeNull();
    });
  });
});
