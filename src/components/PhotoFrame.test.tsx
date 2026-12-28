import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { BridgeSessionProvider } from "../viewmodels/BridgeSessionContext.tsx";
import { PhotoFrame } from "./PhotoFrame.tsx";

describe("PhotoFrame multi-hop fallback and resource-change state reset", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    window.sessionStorage.clear();
  });

  test("degrades smoothly along R2 preview -> R2 thumb -> placeholder and resets when photo changes", async () => {
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: { registered: false },
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const photoA = {
      localId: "P1/L0/001",
      filename: "IMG_1.HEIC",
      cloudSyncTier: "hd_preview" as const,
      r2ThumbKey: "thumbs/512/a.jpg",
      r2PreviewKey: "previews/1024/a.jpg",
    };
    const photoB = {
      localId: "P2/L0/001",
      filename: "IMG_2.HEIC",
      cloudSyncTier: "hd_preview" as const,
      r2ThumbKey: "thumbs/512/b.jpg",
      r2PreviewKey: "previews/1024/b.jpg",
    };

    const { container, rerender, getByText } = render(
      <BridgeSessionProvider>
        <PhotoFrame photo={photoA} desiredSize="preview" showSourceBadge />
      </BridgeSessionProvider>,
    );

    const img1 = container.querySelector("img");
    expect(img1?.getAttribute("src")).toBe("/api/media/previews/1024/a.jpg");
    expect(getByText("R2 高清")).toBeTruthy();

    // First failure drops from R2 preview -> R2 thumb
    fireEvent.error(img1!);
    await waitFor(() => {
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "/api/media/thumbs/512/a.jpg",
      );
    });
    expect(getByText("R2 512px")).toBeTruthy();

    // Second failure drops to placeholder and badge agrees ("仅存本机")
    fireEvent.error(container.querySelector("img")!);
    await waitFor(() => {
      expect(container.querySelector("img")).toBeNull();
    });
    expect(getByText("仅存本机")).toBeTruthy();

    // Switching to photoB and back to photoA resets failure state cleanly
    rerender(
      <BridgeSessionProvider>
        <PhotoFrame photo={photoB} desiredSize="preview" showSourceBadge />
      </BridgeSessionProvider>,
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/api/media/previews/1024/b.jpg",
    );

    rerender(
      <BridgeSessionProvider>
        <PhotoFrame photo={photoA} desiredSize="preview" showSourceBadge />
      </BridgeSessionProvider>,
    );
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "/api/media/previews/1024/a.jpg",
    );
  });
});
