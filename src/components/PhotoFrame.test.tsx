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

    // Second failure drops to placeholder cleanly without overlapping source badge
    fireEvent.error(container.querySelector("img")!);
    await waitFor(() => {
      expect(container.querySelector("img")).toBeNull();
    });
    expect(getByText("仅存本机图库")).toBeTruthy();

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

  test("falls back immediately in 1 hop on non-expired Bridge error without re-sign flash loop", async () => {
    let signCalls = 0;
    let healthCalls = 0;
    const futureExp = Math.floor(Date.now() / 1000) + 300;

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-test",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            sessionToken: "tok-123",
            expiresAt: futureExp + 300,
          },
        });
      }
      if (url.endsWith("/health")) {
        healthCalls += 1;
        return Response.json({
          online: true,
          version: "0.4.0",
          deviceId: "mac-test",
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 10,
        });
      }
      if (url.endsWith("/media/sign")) {
        signCalls += 1;
        return Response.json({
          exp: futureExp,
          items: [
            {
              localId: "BROKEN/L0/001",
              size: "512",
              allowNetwork: false,
              exp: futureExp,
              path: `/assets/BROKEN%2FL0%2F001/image?size=512&network=0&exp=${futureExp}&sig=abc`,
            },
          ],
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const brokenPhoto = {
      localId: "BROKEN/L0/001",
      filename: "IMG_4109.PNG",
      cloudSyncTier: "thumb_only" as const,
      r2ThumbKey: "thumbs/512/broken.jpg",
      r2PreviewKey: null,
    };

    const { container } = render(
      <BridgeSessionProvider>
        <PhotoFrame photo={brokenPhoto} desiredSize="thumb" showSourceBadge />
      </BridgeSessionProvider>,
    );

    // Wait for Bridge signed URL to render
    await waitFor(() => {
      expect(container.querySelector("img")?.getAttribute("src")).toContain(
        "picky-bridge.dev.hexly.ai/assets/BROKEN",
      );
    });
    expect(signCalls).toBe(1);
    expect(healthCalls).toBe(1);

    // Non-expired Bridge 500 error must fall back directly to R2 in 1 hop with ZERO re-sign storm!
    fireEvent.error(container.querySelector("img")!);
    await waitFor(() => {
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "/api/media/thumbs/512/broken.jpg",
      );
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(signCalls).toBe(1);
    expect(healthCalls).toBeLessThanOrEqual(2);
  });

  test("pins an already-loaded Bridge image across background SWR URL renewal without unmounting", async () => {
    let signCalls = 0;
    const nowSec = Math.floor(Date.now() / 1000);

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-test",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            sessionToken: "tok-swr",
            expiresAt: nowSec + 600,
          },
        });
      }
      if (url.endsWith("/health")) {
        return Response.json({
          online: true,
          version: "0.4.0",
          deviceId: "mac-test",
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 10,
        });
      }
      if (url.endsWith("/media/sign")) {
        signCalls += 1;
        // First sign sits inside the 30s SWR window (exp = now + 20) so a subsequent sign request
        // refreshes it to sig-v2 while the first PhotoFrame is still mounted.
        const exp = signCalls === 1 ? nowSec + 20 : nowSec + 300;
        const sig = signCalls === 1 ? "sig-v1" : "sig-v2";
        return Response.json({
          exp,
          items: [
            {
              localId: "PIN/L0/001",
              size: "512",
              allowNetwork: false,
              exp,
              path: `/assets/PIN%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=${sig}`,
            },
          ],
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const photo = {
      localId: "PIN/L0/001",
      filename: "IMG_PIN.HEIC",
      cloudSyncTier: "thumb_only" as const,
      r2ThumbKey: "thumbs/512/pin.jpg",
      r2PreviewKey: null,
    };

    const srcHistory: Array<string | null> = [];
    let unmounts = 0;
    const handleSrcChange = (src: string | null) => {
      srcHistory.push(src);
    };
    const handleUnmount = () => {
      unmounts += 1;
    };

    function Harness({ showSecond }: { showSecond: boolean }) {
      return (
        <>
          <div data-testid="first">
            <PhotoFrame
              photo={photo}
              desiredSize="thumb"
              onImageSrcChange={handleSrcChange}
              onImageUnmount={handleUnmount}
            />
          </div>
          {showSecond ? (
            <div data-testid="second">
              <PhotoFrame photo={photo} desiredSize="thumb" />
            </div>
          ) : null}
        </>
      );
    }

    const { getByTestId, rerender } = render(
      <BridgeSessionProvider>
        <Harness showSecond={false} />
      </BridgeSessionProvider>,
    );

    await waitFor(() => {
      expect(getByTestId("first").querySelector("img")?.getAttribute("src")).toContain(
        "sig=sig-v1",
      );
    });
    const firstImg = getByTestId("first").querySelector("img")!;
    fireEvent.load(firstImg);

    const srcCountBeforeRenewal = srcHistory.length;
    const unmountsBeforeRenewal = unmounts;

    // Mounting a second view triggers SWR renewal because sig-v1 is within the 30s safety window.
    rerender(
      <BridgeSessionProvider>
        <Harness showSecond={true} />
      </BridgeSessionProvider>,
    );

    await waitFor(() => {
      expect(signCalls).toBe(2);
      expect(getByTestId("second").querySelector("img")?.getAttribute("src")).toContain(
        "sig=sig-v2",
      );
    });

    // The already-loaded first image stays pinned on sig-v1 with identical DOM node and zero swap.
    const currentFirstImg = getByTestId("first").querySelector("img");
    expect(currentFirstImg).toBe(firstImg);
    expect(currentFirstImg?.getAttribute("src")).toContain("sig=sig-v1");
    expect(srcHistory.length).toBe(srcCountBeforeRenewal);
    expect(unmounts).toBe(unmountsBeforeRenewal);
  });

  test("holds matte loading state during expired Bridge re-sign without flashing R2", async () => {
    let fakeNowMs = 1_800_000_000_000;
    const originalDateNow = Date.now;
    Date.now = () => fakeNowMs;

    try {
      let signCalls = 0;
      let resolveSecondSign: (() => void) | null = null;
      const initialExp = Math.floor(fakeNowMs / 1000) + 10;

      globalThis.fetch = mock(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/session")) {
          return Response.json({
            user: { email: "nocoo@gmail.com", name: "Nocoo" },
            environment: "local",
            bridge: {
              registered: true,
              available: true,
              deviceId: "mac-test",
              bridgeUrl: "https://picky-bridge.dev.hexly.ai",
              sessionToken: "tok-exp",
              expiresAt: initialExp + 600,
            },
          });
        }
        if (url.endsWith("/health")) {
          return Response.json({
            online: true,
            version: "0.4.0",
            deviceId: "mac-test",
            photosAuthorized: true,
            authorizationStatus: "authorized",
            assetCount: 10,
          });
        }
        if (url.endsWith("/media/sign")) {
          signCalls += 1;
          if (signCalls === 1) {
            return Response.json({
              exp: initialExp,
              items: [
                {
                  localId: "EXP/L0/001",
                  size: "512",
                  allowNetwork: false,
                  exp: initialExp,
                  path: `/assets/EXP%2FL0%2F001/image?size=512&network=0&exp=${initialExp}&sig=old`,
                },
              ],
            });
          }
          await new Promise<void>((resolve) => {
            resolveSecondSign = resolve;
          });
          const freshExp = Math.floor(fakeNowMs / 1000) + 300;
          return Response.json({
            exp: freshExp,
            items: [
              {
                localId: "EXP/L0/001",
                size: "512",
                allowNetwork: false,
                exp: freshExp,
                path: `/assets/EXP%2FL0%2F001/image?size=512&network=0&exp=${freshExp}&sig=fresh`,
              },
            ],
          });
        }
        return Response.json({}, { status: 404 });
      }) as unknown as typeof fetch;

      const photo = {
        localId: "EXP/L0/001",
        filename: "IMG_EXP.HEIC",
        cloudSyncTier: "thumb_only" as const,
        r2ThumbKey: "thumbs/512/exp.jpg",
        r2PreviewKey: null,
      };

      const { container } = render(
        <BridgeSessionProvider>
          <PhotoFrame photo={photo} desiredSize="thumb" />
        </BridgeSessionProvider>,
      );

      await waitFor(() => {
        expect(container.querySelector("img")?.getAttribute("src")).toContain("sig=old");
      });

      // Advance past exp so the rendered URL is strictly expired, then simulate 401 image error.
      fakeNowMs += 15_000;
      fireEvent.error(container.querySelector("img")!);

      // While re-signing is in flight, must hold calm matte loading state and NEVER flash R2.
      await waitFor(() => {
        expect(container.querySelector('[data-media-mode="loading"]')).toBeTruthy();
        expect(container.querySelector("img")).toBeNull();
      });

      // Wait until the second /media/sign request is actually in flight, then complete it.
      await waitFor(() => {
        expect(resolveSecondSign).not.toBeNull();
      });
      resolveSecondSign!();

      await waitFor(() => {
        expect(container.querySelector("img")?.getAttribute("src")).toContain("sig=fresh");
      });
      expect(signCalls).toBe(2);
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("falls back to R2 after 450ms timeout if expired Bridge re-sign stalls", async () => {
    let fakeNowMs = 1_800_000_000_000;
    const originalDateNow = Date.now;
    Date.now = () => fakeNowMs;

    try {
      let signCalls = 0;
      const initialExp = Math.floor(fakeNowMs / 1000) + 10;

      globalThis.fetch = mock(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/session")) {
          return Response.json({
            user: { email: "nocoo@gmail.com", name: "Nocoo" },
            environment: "local",
            bridge: {
              registered: true,
              available: true,
              deviceId: "mac-test",
              bridgeUrl: "https://picky-bridge.dev.hexly.ai",
              sessionToken: "tok-timeout",
              expiresAt: initialExp + 600,
            },
          });
        }
        if (url.endsWith("/health")) {
          return Response.json({
            online: true,
            version: "0.4.0",
            deviceId: "mac-test",
            photosAuthorized: true,
            authorizationStatus: "authorized",
            assetCount: 10,
          });
        }
        if (url.endsWith("/media/sign")) {
          signCalls += 1;
          if (signCalls === 1) {
            return Response.json({
              exp: initialExp,
              items: [
                {
                  localId: "STALL/L0/001",
                  size: "512",
                  allowNetwork: false,
                  exp: initialExp,
                  path: `/assets/STALL%2FL0%2F001/image?size=512&network=0&exp=${initialExp}&sig=old`,
                },
              ],
            });
          }
          // Stall re-sign indefinitely (until aborted by cleanup)
          return await new Promise<Response>(() => {});
        }
        return Response.json({}, { status: 404 });
      }) as unknown as typeof fetch;

      const photo = {
        localId: "STALL/L0/001",
        filename: "IMG_STALL.HEIC",
        cloudSyncTier: "thumb_only" as const,
        r2ThumbKey: "thumbs/512/stall.jpg",
        r2PreviewKey: null,
      };

      const { container } = render(
        <BridgeSessionProvider>
          <PhotoFrame photo={photo} desiredSize="thumb" />
        </BridgeSessionProvider>,
      );

      await waitFor(() => {
        expect(container.querySelector("img")?.getAttribute("src")).toContain("sig=old");
      });

      fakeNowMs += 15_000;
      fireEvent.error(container.querySelector("img")!);

      // Initially holds calm matte loading state
      await waitFor(() => {
        expect(container.querySelector('[data-media-mode="loading"]')).toBeTruthy();
        expect(container.querySelector("img")).toBeNull();
      });

      // After 450ms wait timeout, degrades cleanly to R2 thumb
      await waitFor(
        () => {
          expect(container.querySelector("img")?.getAttribute("src")).toBe(
            "/api/media/thumbs/512/stall.jpg",
          );
        },
        { timeout: 1500 },
      );
      expect(signCalls).toBe(2);
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("negative-caches failed Bridge asset on remount for 60s and retries once TTL expires", async () => {
    let fakeNowMs = 1_800_000_000_000;
    const originalDateNow = Date.now;
    Date.now = () => fakeNowMs;

    try {
      let signCalls = 0;

      globalThis.fetch = mock(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/session")) {
          return Response.json({
            user: { email: "nocoo@gmail.com", name: "Nocoo" },
            environment: "local",
            bridge: {
              registered: true,
              available: true,
              deviceId: "mac-test",
              bridgeUrl: "https://picky-bridge.dev.hexly.ai",
              sessionToken: "tok-neg",
              expiresAt: Math.floor(fakeNowMs / 1000) + 600,
            },
          });
        }
        if (url.endsWith("/health")) {
          return Response.json({
            online: true,
            version: "0.4.0",
            deviceId: "mac-test",
            photosAuthorized: true,
            authorizationStatus: "authorized",
            assetCount: 10,
          });
        }
        if (url.endsWith("/media/sign")) {
          signCalls += 1;
          const exp = Math.floor(fakeNowMs / 1000) + 300;
          return Response.json({
            exp,
            items: [
              {
                localId: "NEG/L0/001",
                size: "512",
                allowNetwork: false,
                exp,
                path: `/assets/NEG%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=try${signCalls}`,
              },
            ],
          });
        }
        return Response.json({}, { status: 404 });
      }) as unknown as typeof fetch;

      const photo = {
        localId: "NEG/L0/001",
        filename: "IMG_NEG.PNG",
        cloudSyncTier: "thumb_only" as const,
        r2ThumbKey: "thumbs/512/neg.jpg",
        r2PreviewKey: null,
      };

      const { container, rerender } = render(
        <BridgeSessionProvider>
          <PhotoFrame key="mount-1" photo={photo} desiredSize="thumb" />
        </BridgeSessionProvider>,
      );

      await waitFor(() => {
        expect(container.querySelector("img")?.getAttribute("src")).toContain("sig=try1");
      });

      // Trigger non-expired Bridge failure -> falls back to R2 and records 60s negative cache.
      fireEvent.error(container.querySelector("img")!);
      await waitFor(() => {
        expect(container.querySelector("img")?.getAttribute("src")).toBe(
          "/api/media/thumbs/512/neg.jpg",
        );
      });

      // Remounting within 60s skips Bridge immediately and makes ZERO new /media/sign calls.
      fakeNowMs += 10_000;
      rerender(
        <BridgeSessionProvider>
          <PhotoFrame key="mount-2" photo={photo} desiredSize="thumb" />
        </BridgeSessionProvider>,
      );
      expect(container.querySelector("img")?.getAttribute("src")).toBe(
        "/api/media/thumbs/512/neg.jpg",
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(signCalls).toBe(1);

      // Advancing past 60s negative-cache TTL allows a fresh Bridge retry on next mount.
      fakeNowMs += 55_000;
      rerender(
        <BridgeSessionProvider>
          <PhotoFrame key="mount-3" photo={photo} desiredSize="thumb" />
        </BridgeSessionProvider>,
      );
      await waitFor(() => {
        expect(signCalls).toBe(2);
        expect(container.querySelector("img")?.getAttribute("src")).toContain("sig=try2");
      });
    } finally {
      Date.now = originalDateNow;
    }
  });

  test("SWR timer renews only mounted consumers, evicts expired unmounted photos, and keeps loaded img pinned across 401 token refresh", async () => {
    let fakeNowMs = 1_800_000_000_000;
    const originalDateNow = Date.now;
    Date.now = () => fakeNowMs;

    try {
      let sessionVersion = 1;
      const signedLocalIdsByCall: string[][] = [];

      globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/session")) {
          const token = `tok-v${sessionVersion}`;
          return Response.json({
            user: { email: "nocoo@gmail.com", name: "Nocoo" },
            environment: "local",
            bridge: {
              registered: true,
              available: true,
              deviceId: "mac-test",
              bridgeUrl: "https://picky-bridge.dev.hexly.ai",
              sessionToken: token,
              expiresAt: Math.floor(fakeNowMs / 1000) + 600,
            },
          });
        }
        if (url.endsWith("/health")) {
          return Response.json({
            online: true,
            version: "0.4.0",
            deviceId: "mac-test",
            photosAuthorized: true,
            authorizationStatus: "authorized",
            assetCount: 10,
          });
        }
        if (url.endsWith("/media/sign")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            items?: Array<{ localId: string; size: string; allowNetwork?: boolean }>;
          };
          const reqIds = (body.items ?? []).map((i) => i.localId).sort();
          signedLocalIdsByCall.push(reqIds);

          const authHeader =
            (init?.headers as Record<string, string> | undefined)?.authorization ?? "";
          // Simulate expired 24h session token hitting 401 during background SWR renewal!
          if (signedLocalIdsByCall.length === 2 && authHeader === "Bearer tok-v1") {
            sessionVersion = 2;
            return Response.json({ error: "expired_token" }, { status: 401 });
          }

          const exp = Math.floor(fakeNowMs / 1000) + 60;
          return Response.json({
            exp,
            items: (body.items ?? []).map((item) => ({
              localId: item.localId,
              size: item.size,
              allowNetwork: item.allowNetwork === true,
              exp,
              path: `/assets/${encodeURIComponent(item.localId)}/image?size=${item.size}&network=0&exp=${exp}&sig=tok${sessionVersion}-${signedLocalIdsByCall.length}`,
            })),
          });
        }
        return Response.json({}, { status: 404 });
      }) as unknown as typeof fetch;

      const activePhoto = {
        localId: "ACTIVE/L0/001",
        filename: "IMG_ACTIVE.HEIC",
        cloudSyncTier: "thumb_only" as const,
        r2ThumbKey: "thumbs/512/active.jpg",
        r2PreviewKey: null,
      };
      const leftPhoto = {
        localId: "LEFT/L0/001",
        filename: "IMG_LEFT.HEIC",
        cloudSyncTier: "thumb_only" as const,
        r2ThumbKey: "thumbs/512/left.jpg",
        r2PreviewKey: null,
      };

      const activeSrcHistory: Array<string | null> = [];
      let activeUnmounts = 0;
      const onActiveSrc = (src: string | null) => activeSrcHistory.push(src);
      const onActiveUnmount = () => {
        activeUnmounts += 1;
      };

      function Harness({ showLeft }: { showLeft: boolean }) {
        return (
          <>
            <div data-testid="active">
              <PhotoFrame
                photo={activePhoto}
                desiredSize="thumb"
                onImageSrcChange={onActiveSrc}
                onImageUnmount={onActiveUnmount}
              />
            </div>
            {showLeft ? (
              <div data-testid="left">
                <PhotoFrame photo={leftPhoto} desiredSize="thumb" />
              </div>
            ) : null}
          </>
        );
      }

      const { getByTestId, rerender } = render(
        <BridgeSessionProvider renewalIntervalMs={30}>
          <Harness showLeft={true} />
        </BridgeSessionProvider>,
      );

      await waitFor(() => {
        expect(getByTestId("active").querySelector("img")?.getAttribute("src")).toContain(
          "sig=tok1-1",
        );
        expect(getByTestId("left").querySelector("img")?.getAttribute("src")).toContain(
          "sig=tok1-1",
        );
      });

      // Mark active photo as painted -> pinned across renewals and same-Bridge 401 refresh.
      const activeImg = getByTestId("active").querySelector("img")!;
      fireEvent.load(activeImg);

      // Navigate away from leftPhoto so it is no longer mounted.
      rerender(
        <BridgeSessionProvider renewalIntervalMs={30}>
          <Harness showLeft={false} />
        </BridgeSessionProvider>,
      );

      const srcCountBeforeTimer = activeSrcHistory.length;
      const unmountsBeforeTimer = activeUnmounts;

      // Advance clock into the 30s SWR renewal window (exp was +60s, advance +40s -> 20s left).
      fakeNowMs += 40_000;

      // Wait for real renewal timer -> 401 -> session refresh (tok-v2) -> successful retry!
      await waitFor(
        () => {
          expect(signedLocalIdsByCall.length).toBeGreaterThanOrEqual(3);
        },
        { timeout: 1500 },
      );

      // Renewal calls MUST ONLY contain ACTIVE/L0/001 and NEVER the unmounted LEFT/L0/001!
      for (const batchIds of signedLocalIdsByCall.slice(1)) {
        expect(batchIds).toEqual(["ACTIVE/L0/001"]);
      }

      // Already-loaded active photo stayed pinned to the exact same <img> DOM node (zero flash!).
      const currentActiveImg = getByTestId("active").querySelector("img");
      expect(currentActiveImg).toBe(activeImg);
      expect(currentActiveImg?.getAttribute("src")).toContain("sig=tok1-1");
      expect(activeSrcHistory.length).toBe(srcCountBeforeTimer);
      expect(activeUnmounts).toBe(unmountsBeforeTimer);
    } finally {
      Date.now = originalDateNow;
    }
  });
});
