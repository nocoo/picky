import { describe, expect, it } from "bun:test";
import {
  BridgeClientError,
  BridgeCloudClient,
  buildBridgeHeaders,
} from "../../scripts/bridge-client.ts";

describe("BridgeCloudClient production Access Service Token and strict response schemas", () => {
  it("requires CF Access Service Token on production URLs and rejects half-configured tokens", () => {
    expect(() =>
      buildBridgeHeaders({
        cloudUrl: "https://picky.hexly.ai",
        bridgeKey: "bk-123",
      }),
    ).toThrow(BridgeClientError);

    expect(() =>
      buildBridgeHeaders({
        cloudUrl: "https://picky.dev.hexly.ai",
        bridgeKey: "bk-123",
        cfAccessClientId: "only-id",
      }),
    ).toThrow(/CF_ACCESS_CLIENT_ID/);

    const prodHeaders = buildBridgeHeaders({
      cloudUrl: "https://picky.hexly.ai",
      bridgeKey: "bk-123",
      cfAccessClientId: "cf-id",
      cfAccessClientSecret: "cf-sec",
    });
    expect(prodHeaders["x-picky-bridge-key"]).toBe("bk-123");
    expect(prodHeaders["cf-access-client-id"]).toBe("cf-id");
    expect(prodHeaders["cf-access-client-secret"]).toBe("cf-sec");

    const devHeaders = buildBridgeHeaders({
      cloudUrl: "https://picky.dev.hexly.ai",
      bridgeKey: "bk-123",
    });
    expect(devHeaders["x-picky-bridge-key"]).toBe("bk-123");
    expect(devHeaders["cf-access-client-id"]).toBeUndefined();
  });

  it("rejects Cloudflare Access 302 login redirects, HTML login pages, and malformed business acknowledgements", async () => {
    const redirectClient = new BridgeCloudClient({
      cloudUrl: "https://picky.dev.hexly.ai",
      bridgeKey: "bk-123",
      fetchImpl: (async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://nocoo.cloudflareaccess.com/cdn-cgi/access/login" },
        })) as unknown as typeof fetch,
    });
    await expect(redirectClient.getSyncPolicies()).rejects.toThrow(/Unexpected HTTP 302 redirect/);

    const htmlLoginClient = new BridgeCloudClient({
      cloudUrl: "https://picky.dev.hexly.ai",
      bridgeKey: "bk-123",
      fetchImpl: (async () =>
        new Response("<html><body>Sign in</body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        })) as unknown as typeof fetch,
    });
    await expect(
      htmlLoginClient.uploadMedia("thumbs/512/a.jpg", new Uint8Array([1, 2]), "image/jpeg"),
    ).rejects.toThrow(/Expected JSON response/);

    // Invalid policy value or array policies
    const badPolicyClient = new BridgeCloudClient({
      cloudUrl: "https://picky.dev.hexly.ai",
      bridgeKey: "bk-123",
      fetchImpl: (async () =>
        Response.json({ policies: { "2026-12-26": "bogus_tier" } })) as unknown as typeof fetch,
    });
    await expect(badPolicyClient.getSyncPolicies()).rejects.toThrow(
      /Invalid \/api\/bridge\/sync-policies/,
    );

    const arrayPolicyClient = new BridgeCloudClient({
      cloudUrl: "https://picky.dev.hexly.ai",
      bridgeKey: "bk-123",
      fetchImpl: (async () => Response.json({ policies: [] })) as unknown as typeof fetch,
    });
    await expect(arrayPolicyClient.getSyncPolicies()).rejects.toThrow(
      /Invalid \/api\/bridge\/sync-policies/,
    );

    // Mismatched deviceId on register
    const wrongDeviceClient = new BridgeCloudClient({
      cloudUrl: "https://picky.dev.hexly.ai",
      bridgeKey: "bk-123",
      fetchImpl: (async () =>
        Response.json({ registered: true, deviceId: "other-mac" })) as unknown as typeof fetch,
    });
    await expect(
      wrongDeviceClient.registerDevice({
        device_id: "mac-m5",
        bridge_url: "https://picky-bridge.dev.hexly.ai",
        bridge_secret: "s".repeat(64),
      }),
    ).rejects.toThrow(/acknowledgement mismatch/);

    // Upload byte size mismatch
    const wrongSizeClient = new BridgeCloudClient({
      cloudUrl: "https://picky.dev.hexly.ai",
      bridgeKey: "bk-123",
      fetchImpl: (async () =>
        Response.json({
          uploaded: true,
          key: "thumbs/512/a.jpg",
          size: 999,
        })) as unknown as typeof fetch,
    });
    await expect(
      wrongSizeClient.uploadMedia("thumbs/512/a.jpg", new Uint8Array([1, 2]), "image/jpeg"),
    ).rejects.toThrow(/Upload acknowledgement mismatch/);

    // Non-numeric counts on ingest
    const badCountsClient = new BridgeCloudClient({
      cloudUrl: "https://picky.dev.hexly.ai",
      bridgeKey: "bk-123",
      fetchImpl: (async () =>
        Response.json({ ok: true, counts: { photos: "bad" } })) as unknown as typeof fetch,
    });
    await expect(badCountsClient.ingestBatch({ photos: [] })).rejects.toThrow(
      /Invalid \/api\/bridge\/ingest/,
    );
  });

  it("validates structured JSON success fields on register, sync-policies, upload, and ingest", async () => {
    let seenRedirectMode: RequestRedirect | undefined;
    const okClient = new BridgeCloudClient({
      cloudUrl: "https://picky.hexly.ai",
      bridgeKey: "bk-123",
      cfAccessClientId: "cf-id",
      cfAccessClientSecret: "cf-sec",
      fetchImpl: (async (input: URL | RequestInfo, init?: RequestInit) => {
        seenRedirectMode = init?.redirect;
        const url = String(input);
        if (url.endsWith("/api/bridge/register")) {
          return Response.json({ registered: true, deviceId: "mac-m5" });
        }
        if (url.endsWith("/api/bridge/sync-policies")) {
          return Response.json({ policies: { "2026-12-26": "none" } });
        }
        if (url.includes("/api/bridge/media/")) {
          return Response.json({ uploaded: true, key: "thumbs/512/a.jpg", size: 2 });
        }
        return Response.json({ ok: true, counts: { photos: 1, ftsIndexed: 1 } });
      }) as unknown as typeof fetch,
    });

    const reg = await okClient.registerDevice({
      device_id: "mac-m5",
      bridge_url: "https://picky-bridge.dev.hexly.ai",
      bridge_secret: "s".repeat(64),
    });
    expect(reg.registered).toBe(true);
    expect(seenRedirectMode).toBe("manual");

    const policies = await okClient.getSyncPolicies();
    expect(policies["2026-12-26"]).toBe("none");

    const up = await okClient.uploadMedia("thumbs/512/a.jpg", new Uint8Array([1, 2]), "image/jpeg");
    expect(up.uploaded).toBe(true);

    const ing = await okClient.ingestBatch({ photos: [] });
    expect(ing.ok).toBe(true);
  });
});
