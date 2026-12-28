import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { PhotoFrame } from "../components/PhotoFrame.tsx";
import { BridgeSessionProvider, useBridgeSession } from "./BridgeSessionContext.tsx";

describe("BridgeSessionContext 401 concurrent recovery, 105-photo persistent 401 halt, and offline abort lifecycle", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    window.sessionStorage.clear();
  });

  test("recovers ALL truly staggered photos after a 401 session refresh (R2-02)", async () => {
    let sessionCall = 0;
    const signCalls: string[] = [];
    const firstSignStarted: { resolve: (() => void) | null } = { resolve: null };
    const releaseFirstSign: { resolve: ((res: Response) => void) | null } = { resolve: null };
    const firstSignPromise = new Promise<void>((r) => {
      firstSignStarted.resolve = r;
    });

    globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        sessionCall += 1;
        return Promise.resolve(
          Response.json({
            user: { email: "nocoo@gmail.com", name: "Nocoo" },
            environment: "local",
            bridge: {
              registered: true,
              available: true,
              deviceId: "mac-1",
              bridgeUrl: "https://picky-bridge.dev.hexly.ai",
              sessionToken: `tok-${sessionCall}`,
              expiresAt: Math.floor(Date.now() / 1000) + 3600,
            },
          }),
        );
      }
      if (url.endsWith("/health")) {
        return Promise.resolve(
          Response.json({
            online: true,
            version: "0.2.0",
            deviceId: "mac-1",
            photosAuthorized: true,
            authorizationStatus: "authorized",
            assetCount: 100,
          }),
        );
      }
      if (url.endsWith("/media/sign")) {
        const auth = (init?.headers as Record<string, string>)?.authorization ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          items: Array<{ localId: string; size: string; allowNetwork?: boolean }>;
        };
        signCalls.push(`${auth}:${body.items.map((i) => i.localId).join(",")}`);
        if (auth === "Bearer tok-1" && !releaseFirstSign.resolve) {
          firstSignStarted.resolve?.();
          return new Promise<Response>((resolve) => {
            releaseFirstSign.resolve = resolve;
          });
        }
        const exp = Math.floor(Date.now() / 1000) + 300;
        return Promise.resolve(
          Response.json({
            exp,
            items: body.items.map((item) => ({
              localId: item.localId,
              size: item.size,
              allowNetwork: item.allowNetwork === true,
              exp,
              path: `/assets/${encodeURIComponent(item.localId)}/image?size=${item.size}&exp=${exp}&sig=ok`,
            })),
          }),
        );
      }
      return Promise.resolve(Response.json({}, { status: 404 }));
    }) as unknown as typeof fetch;

    const photoA = {
      localId: "A/L0/001",
      cloudSyncTier: "none" as const,
      r2ThumbKey: null,
      r2PreviewKey: null,
    };
    const photoB = {
      localId: "B/L0/001",
      cloudSyncTier: "none" as const,
      r2ThumbKey: null,
      r2PreviewKey: null,
    };

    const { container, rerender } = render(
      <BridgeSessionProvider>
        <PhotoFrame photo={photoA} desiredSize="thumb" />
      </BridgeSessionProvider>,
    );

    // Wait until A's /media/sign request is genuinely in-flight BEFORE mounting B!
    await firstSignPromise;
    rerender(
      <BridgeSessionProvider>
        <PhotoFrame photo={photoA} desiredSize="thumb" />
        <PhotoFrame photo={photoB} desiredSize="thumb" />
      </BridgeSessionProvider>,
    );

    // Now resolve A's in-flight sign with 401 -> refresh must recover BOTH A and B!
    releaseFirstSign.resolve?.(Response.json({ error: { code: "UNAUTHORIZED" } }, { status: 401 }));

    await waitFor(
      () => {
        expect(container.querySelectorAll("img").length).toBe(2);
      },
      { timeout: 3000 },
    );

    expect(sessionCall).toBe(2);
    expect(signCalls[0]).toBe("Bearer tok-1:A/L0/001");
    expect(signCalls.some((c) => c.startsWith("Bearer tok-2:") && c.includes("B/L0/001"))).toBe(
      true,
    );
  });

  test("halts signing and degrades to R2 on >100 photos when Bridge persistently returns 401 (R3-02)", async () => {
    let sessionCalls = 0;
    let signCalls = 0;

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        sessionCalls += 1;
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-1",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            sessionToken: `bad-tok-${sessionCalls}`,
            expiresAt: Math.floor(Date.now() / 1000) + 3600,
          },
        });
      }
      if (url.endsWith("/health")) {
        return Response.json({
          online: true,
          version: "0.2.0",
          deviceId: "mac-1",
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 105,
        });
      }
      if (url.endsWith("/media/sign")) {
        signCalls += 1;
        return Response.json({ error: { code: "UNAUTHORIZED" } }, { status: 401 });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const photos = Array.from({ length: 105 }, (_, i) => ({
      localId: `P${i}/L0/001`,
      cloudSyncTier: "thumb_only" as const,
      r2ThumbKey: `thumbs/512/p${i}.jpg`,
      r2PreviewKey: null,
    }));

    let latestOnline = true;
    function Gallery105() {
      const { bridgeOnline } = useBridgeSession();
      latestOnline = bridgeOnline;
      return (
        <>
          {photos.map((p) => (
            <PhotoFrame key={p.localId} photo={p} desiredSize="thumb" />
          ))}
        </>
      );
    }

    render(
      <BridgeSessionProvider>
        <Gallery105 />
      </BridgeSessionProvider>,
    );

    await waitFor(
      () => {
        expect(signCalls).toBe(2);
        expect(latestOnline).toBe(false);
      },
      { timeout: 3000 },
    );

    // Wait briefly to guarantee zero infinite retry loop after halting
    await new Promise((r) => setTimeout(r, 150));
    expect(sessionCalls).toBe(2);
    expect(signCalls).toBe(2);
    expect(latestOnline).toBe(false);
  });

  test("aborts active /media/sign request when simulated offline is enabled (R2-03)", async () => {
    const signSignals: AbortSignal[] = [];

    globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Promise.resolve(
          Response.json({
            user: { email: "nocoo@gmail.com", name: "Nocoo" },
            environment: "local",
            bridge: {
              registered: true,
              available: true,
              deviceId: "mac-1",
              bridgeUrl: "https://picky-bridge.dev.hexly.ai",
              sessionToken: "tok-live",
              expiresAt: Math.floor(Date.now() / 1000) + 3600,
            },
          }),
        );
      }
      if (url.endsWith("/health")) {
        return Promise.resolve(
          Response.json({
            online: true,
            version: "0.2.0",
            deviceId: "mac-1",
            photosAuthorized: true,
            authorizationStatus: "authorized",
            assetCount: 100,
          }),
        );
      }
      if (url.endsWith("/media/sign")) {
        if (init?.signal) signSignals.push(init.signal);
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return Promise.resolve(Response.json({}, { status: 404 }));
    }) as unknown as typeof fetch;

    let setOffline: ((next: boolean) => void) | null = null;
    function Harness() {
      const ctx = useBridgeSession();
      setOffline = ctx.setForceOfflinePreview;
      return (
        <PhotoFrame
          photo={{
            localId: "Z/L0/001",
            cloudSyncTier: "none",
            r2ThumbKey: null,
            r2PreviewKey: null,
          }}
          desiredSize="thumb"
        />
      );
    }

    render(
      <BridgeSessionProvider>
        <Harness />
      </BridgeSessionProvider>,
    );

    await waitFor(() => {
      expect(signSignals.length).toBeGreaterThanOrEqual(1);
    });

    act(() => {
      setOffline?.(true);
    });

    expect(signSignals.every((s) => s.aborted)).toBe(true);
  });

  test("ignores a delayed older /health probe after persistent 401 has already degraded Bridge to R2", async () => {
    let healthCall = 0;
    let signCalls = 0;
    const delayedHealth: { resolve: ((res: Response) => void) | null } = { resolve: null };

    globalThis.fetch = mock((input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Promise.resolve(
          Response.json({
            user: { email: "nocoo@gmail.com", name: "Nocoo" },
            environment: "local",
            bridge: {
              registered: true,
              available: true,
              deviceId: "mac-1",
              bridgeUrl: "https://picky-bridge.dev.hexly.ai",
              sessionToken: "tok",
              expiresAt: Math.floor(Date.now() / 1000) + 3600,
            },
          }),
        );
      }
      if (url.endsWith("/health")) {
        healthCall += 1;
        // Health #1 (initial) and #3 (after 401 session refresh) succeed immediately;
        // Health #2 (triggered by reportBridgeMediaFailure) is delayed until AFTER 401 exhaustion!
        if (healthCall === 2) {
          return new Promise<Response>((resolve) => {
            delayedHealth.resolve = resolve;
          });
        }
        return Promise.resolve(
          Response.json({
            online: true,
            version: "0.2.0",
            deviceId: "mac-1",
            photosAuthorized: true,
            authorizationStatus: "authorized",
            assetCount: 100,
          }),
        );
      }
      if (url.endsWith("/media/sign")) {
        signCalls += 1;
        return Promise.resolve(Response.json({ error: { code: "UNAUTHORIZED" } }, { status: 401 }));
      }
      return Promise.resolve(Response.json({}, { status: 404 }));
    }) as unknown as typeof fetch;

    const holder: { ctx: ReturnType<typeof useBridgeSession> | null } = { ctx: null };
    function Harness({ mountPhoto }: { mountPhoto: boolean }) {
      holder.ctx = useBridgeSession();
      return mountPhoto ? (
        <PhotoFrame
          photo={{
            localId: "STALE-HEALTH/L0/001",
            cloudSyncTier: "thumb_only",
            r2ThumbKey: "thumbs/512/s.jpg",
            r2PreviewKey: null,
          }}
          desiredSize="thumb"
        />
      ) : null;
    }

    const { rerender } = render(
      <BridgeSessionProvider>
        <Harness mountPhoto={false} />
      </BridgeSessionProvider>,
    );

    await waitFor(() => {
      expect(holder.ctx?.bridgeOnline).toBe(true);
    });

    // Step 1: Trigger media failure probe (Health #2 stays delayed)
    act(() => {
      holder.ctx?.reportBridgeMediaFailure();
    });
    await waitFor(() => {
      expect(delayedHealth.resolve).not.toBeNull();
    });

    // Step 2: Mount photo -> triggers 401 -> refresh -> 401 -> degrades bridgeOnline=false
    rerender(
      <BridgeSessionProvider>
        <Harness mountPhoto />
      </BridgeSessionProvider>,
    );
    await waitFor(
      () => {
        expect(signCalls).toBe(2);
        expect(holder.ctx?.bridgeOnline).toBe(false);
      },
      { timeout: 3000 },
    );

    // Step 3: Release delayed old Health #2 -> MUST be ignored (bridgeOnline stays false, 0 extra sign calls)
    await act(async () => {
      delayedHealth.resolve?.(
        Response.json({
          online: true,
          version: "0.2.0",
          deviceId: "mac-1",
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 100,
        }),
      );
      await new Promise((r) => setTimeout(r, 80));
    });

    expect(holder.ctx?.bridgeOnline).toBe(false);
    expect(signCalls).toBe(2);
  });

  test("transitions bridgeOnline from true to false when an active re-probe hits the 800ms timeout", async () => {
    let healthCall = 0;
    globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Promise.resolve(
          Response.json({
            user: { email: "nocoo@gmail.com", name: "Nocoo" },
            environment: "local",
            bridge: {
              registered: true,
              available: true,
              deviceId: "mac-1",
              bridgeUrl: "https://picky-bridge.dev.hexly.ai",
              sessionToken: "tok",
              expiresAt: Math.floor(Date.now() / 1000) + 3600,
            },
          }),
        );
      }
      if (url.endsWith("/health")) {
        healthCall += 1;
        if (healthCall === 1) {
          return Promise.resolve(
            Response.json({
              online: true,
              version: "0.2.0",
              deviceId: "mac-1",
              photosAuthorized: true,
              authorizationStatus: "authorized",
              assetCount: 100,
            }),
          );
        }
        // Second /health hangs until aborted by the 800ms timeout
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return Promise.resolve(Response.json({}, { status: 404 }));
    }) as unknown as typeof fetch;

    const holder: { ctx: ReturnType<typeof useBridgeSession> | null } = { ctx: null };
    function Harness() {
      holder.ctx = useBridgeSession();
      return null;
    }

    render(
      <BridgeSessionProvider>
        <Harness />
      </BridgeSessionProvider>,
    );

    await waitFor(() => {
      expect(holder.ctx?.bridgeOnline).toBe(true);
      expect(holder.ctx?.bridgeHealth?.deviceId).toBe("mac-1");
    });

    await act(async () => {
      await holder.ctx?.refreshBridgeStatus();
    });

    expect(holder.ctx?.bridgeOnline).toBe(false);
    expect(holder.ctx?.bridgeHealth).toBeNull();
    expect(holder.ctx?.bridgeProbing).toBe(false);
  });
});
