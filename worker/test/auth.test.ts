import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from "jose";
import type { Miniflare } from "miniflare";
import { setAccessKeyResolverForTests } from "../src/auth.ts";
import { decryptSecret, encryptSecret, verifyBridgeSessionToken } from "../src/crypto.ts";
import worker from "../src/index.ts";
import { BRIDGE_SESSION_TTL_SEC, validateBridgeUrl } from "../src/routes/session.ts";
import type { Env } from "../src/types.ts";
import { applyMigrations, createTestMiniflare } from "./create-miniflare.ts";

describe("4-channel authentication, crypto, session, and bridge pairing", () => {
  let mf: Miniflare;
  let db: D1Database;
  let media: R2Bucket;
  let privateKey: CryptoKey;
  let otherPrivateKey: CryptoKey;

  function makeEnv(overrides: Partial<Env> = {}): Env {
    return {
      ENVIRONMENT: "production",
      CF_ACCESS_TEAM_DOMAIN: "nocoo",
      CF_ACCESS_AUD: "picky-prod-aud",
      LOCAL_USER_EMAIL: "",
      BRIDGE_KEY: "super-secret-bridge-key",
      MEMORY_API_KEY: "super-secret-memory-key",
      BRIDGE_SECRET_ENC_KEY: "0123456789abcdef0123456789abcdef",
      DB: db,
      MEDIA: media,
      ASSETS: {
        fetch: async () => new Response("spa-html", { status: 200 }),
      } as unknown as Fetcher,
      ...overrides,
    };
  }

  async function signAccessJwt(
    claims: { email?: string; sub?: string; aud?: string; iss?: string; expOffsetSec?: number },
    key: CryptoKey = privateKey,
  ): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    const jwt = new SignJWT({
      email: claims.email ?? "nocoo@gmail.com",
      name: "Nocoo",
    })
      .setProtectedHeader({ alg: "RS256", kid: "test-key-1" })
      .setSubject(claims.sub ?? "user-1")
      .setIssuer(claims.iss ?? "https://nocoo.cloudflareaccess.com")
      .setAudience(claims.aud ?? "picky-prod-aud")
      .setIssuedAt(now - 10)
      .setExpirationTime(now + (claims.expOffsetSec ?? 3600));
    return jwt.sign(key);
  }

  beforeAll(async () => {
    mf = createTestMiniflare();
    db = (await mf.getD1Database("DB")) as unknown as D1Database;
    media = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
    await applyMigrations(db);

    const pair = await generateKeyPair("RS256");
    privateKey = pair.privateKey;
    const jwk = await exportJWK(pair.publicKey);
    jwk.kid = "test-key-1";
    jwk.alg = "RS256";
    const localJwks = createLocalJWKSet({ keys: [jwk] });
    setAccessKeyResolverForTests(() => localJwks);

    const otherPair = await generateKeyPair("RS256");
    otherPrivateKey = otherPair.privateKey;
  });

  afterAll(async () => {
    setAccessKeyResolverForTests(null);
    await mf.dispose();
  });

  test("encryptSecret / decryptSecret round-trips and rejects tampered ciphertext or wrong key", async () => {
    const key = "0123456789abcdef0123456789abcdef";
    const cipher = await encryptSecret("top-secret-bridge-value", key);
    expect(await decryptSecret(cipher, key)).toBe("top-secret-bridge-value");
    await expect(decryptSecret(cipher, "wrong-key-0123456789abcdef")).rejects.toThrow();
    await expect(decryptSecret(`${cipher}tamper`, key)).rejects.toThrow();
    await expect(decryptSecret("invalid-format", key)).rejects.toThrow();
    await expect(encryptSecret("x", "short")).rejects.toThrow();
  });

  test("validateBridgeUrl strictly allows only local HTTPS bridge origins", () => {
    expect(validateBridgeUrl("https://picky-bridge.dev.hexly.ai")).toBe(
      "https://picky-bridge.dev.hexly.ai",
    );
    expect(validateBridgeUrl("https://127.0.0.1:7073")).toBe("https://127.0.0.1:7073");
    expect(validateBridgeUrl("http://picky-bridge.dev.hexly.ai")).toBeNull();
    expect(validateBridgeUrl("https://evil.example.com")).toBeNull();
    expect(validateBridgeUrl("https://picky-bridge.dev.hexly.ai/path")).toBeNull();
    expect(validateBridgeUrl("https://user:pass@picky-bridge.dev.hexly.ai")).toBeNull();
    expect(validateBridgeUrl("https://picky-bridge.dev.hexly.ai:99999")).toBeNull();
  });

  test("production rejects unauthenticated /api/session, missing Access config, and SPA requests", async () => {
    const env = makeEnv();
    expect(
      (await worker.fetch(new Request("https://picky.hexly.ai/api/session"), env)).status,
    ).toBe(401);
    expect((await worker.fetch(new Request("https://picky.hexly.ai/"), env)).status).toBe(401);

    const jwt = await signAccessJwt({});
    const missingAud = await worker.fetch(
      new Request("https://picky.hexly.ai/api/session", {
        headers: { "cf-access-jwt-assertion": jwt },
      }),
      makeEnv({ CF_ACCESS_AUD: "" }),
    );
    expect(missingAud.status).toBe(503);
  });

  test("production accepts valid RS256 Access JWT and rejects bad sig, aud, iss, and expiry", async () => {
    const env = makeEnv();
    const valid = await signAccessJwt({});
    const okRes = await worker.fetch(
      new Request("https://picky.hexly.ai/api/session", {
        headers: { "cf-access-jwt-assertion": valid },
      }),
      env,
    );
    expect(okRes.status).toBe(200);
    const body = (await okRes.json()) as {
      user: { email: string };
      bridge: { registered: boolean };
    };
    expect(body.user.email).toBe("nocoo@gmail.com");
    expect(body.bridge.registered).toBe(false);

    for (const badToken of [
      await signAccessJwt({}, otherPrivateKey),
      await signAccessJwt({ aud: "other-app" }),
      await signAccessJwt({ iss: "https://other.cloudflareaccess.com" }),
      await signAccessJwt({ expOffsetSec: -60 }),
    ]) {
      const res = await worker.fetch(
        new Request("https://picky.hexly.ai/api/session", {
          headers: { "cf-access-jwt-assertion": badToken },
        }),
        env,
      );
      expect(res.status).toBe(401);
    }
  });

  test("local dev auth only trusts loopback peer and never activates in production", async () => {
    const localEnv = makeEnv({ ENVIRONMENT: "local", LOCAL_USER_EMAIL: "nocoo@gmail.com" });
    expect(
      (
        await worker.fetch(
          new Request("https://picky.dev.hexly.ai/api/session", {
            headers: { "cf-connecting-ip": "127.0.0.1" },
          }),
          localEnv,
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await worker.fetch(
          new Request("https://picky.dev.hexly.ai/api/session", {
            headers: { "cf-connecting-ip": "203.0.113.10" },
          }),
          localEnv,
        )
      ).status,
    ).toBe(401);

    const prodEnv = makeEnv({ ENVIRONMENT: "production", LOCAL_USER_EMAIL: "nocoo@gmail.com" });
    expect(
      (
        await worker.fetch(
          new Request("https://picky.dev.hexly.ai/api/session", {
            headers: { "cf-connecting-ip": "127.0.0.1" },
          }),
          prodEnv,
        )
      ).status,
    ).toBe(401);
  });

  test("CSRF check blocks missing Origin, cross-origin, and cross-site mutations while allowing same-origin", async () => {
    const localEnv = makeEnv({ ENVIRONMENT: "local", LOCAL_USER_EMAIL: "nocoo@gmail.com" });
    const headerCases: Record<string, string>[] = [
      { "cf-connecting-ip": "127.0.0.1" },
      { "cf-connecting-ip": "127.0.0.1", origin: "https://evil.example" },
      {
        "cf-connecting-ip": "127.0.0.1",
        origin: "https://picky.dev.hexly.ai",
        "sec-fetch-site": "cross-site",
      },
    ];
    for (const headers of headerCases) {
      const res = await worker.fetch(
        new Request("https://picky.dev.hexly.ai/api/session", { method: "POST", headers }),
        localEnv,
      );
      expect(res.status).toBe(403);
    }

    const sameOrigin = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/session", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "127.0.0.1",
          origin: "https://picky.dev.hexly.ai",
          "sec-fetch-site": "same-origin",
        },
      }),
      localEnv,
    );
    expect(sameOrigin.status).toBe(405);
    expect(sameOrigin.headers.get("allow")).toBe("GET");
  });

  test("bridge registration validates URL, encrypts secret, rotates, and reports accurate session states", async () => {
    const env = makeEnv();
    const secret1 = "a".repeat(64);
    const secret2 = "b".repeat(64);

    // Reject external bridge URL -> 400
    const badUrlRes = await worker.fetch(
      new Request("https://picky.hexly.ai/api/bridge/register", {
        method: "PUT",
        headers: {
          "x-picky-bridge-key": "super-secret-bridge-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          device_id: "mac-m5",
          bridge_url: "https://attacker.example",
          bridge_secret: secret1,
        }),
      }),
      env,
    );
    expect(badUrlRes.status).toBe(400);

    // Fail-closed when BRIDGE_KEY missing -> 503
    expect(
      (
        await worker.fetch(
          new Request("https://picky.hexly.ai/api/bridge/register", {
            method: "PUT",
            headers: { "x-picky-bridge-key": "any", "content-type": "application/json" },
            body: JSON.stringify({
              device_id: "mac-m5",
              bridge_url: "https://picky-bridge.dev.hexly.ai",
              bridge_secret: secret1,
            }),
          }),
          makeEnv({ BRIDGE_KEY: "" }),
        )
      ).status,
    ).toBe(503);

    // Wrong BRIDGE_KEY -> 401
    expect(
      (
        await worker.fetch(
          new Request("https://picky.hexly.ai/api/bridge/register", {
            method: "PUT",
            headers: { "x-picky-bridge-key": "wrong-key", "content-type": "application/json" },
            body: JSON.stringify({
              device_id: "mac-m5",
              bridge_url: "https://picky-bridge.dev.hexly.ai",
              bridge_secret: secret1,
            }),
          }),
          env,
        )
      ).status,
    ).toBe(401);

    // Valid register + rotation
    for (const secret of [secret1, secret2]) {
      const regRes = await worker.fetch(
        new Request("https://picky.hexly.ai/api/bridge/register", {
          method: "PUT",
          headers: {
            "x-picky-bridge-key": "super-secret-bridge-key",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            device_id: "mac-m5",
            bridge_url: "https://picky-bridge.dev.hexly.ai",
            bridge_secret: secret,
          }),
        }),
        env,
      );
      expect(regRes.status).toBe(200);
    }

    const row = await db
      .prepare("SELECT secret_ciphertext FROM bridge_devices WHERE device_id = ?")
      .bind("mac-m5")
      .first<{ secret_ciphertext: string }>();
    expect(row?.secret_ciphertext).not.toContain(secret2);

    const jwt = await signAccessJwt({});
    const beforeSec = Math.floor(Date.now() / 1000);
    const sessRes = await worker.fetch(
      new Request("https://picky.hexly.ai/api/session", {
        headers: { "cf-access-jwt-assertion": jwt },
      }),
      env,
    );
    expect(sessRes.status).toBe(200);
    const sess = (await sessRes.json()) as {
      bridge: {
        registered: boolean;
        available: boolean;
        deviceId: string;
        bridgeUrl: string;
        sessionToken: string;
        expiresAt: number;
      };
    };
    expect(sess.bridge.registered).toBe(true);
    expect(sess.bridge.available).toBe(true);
    expect(sess.bridge.expiresAt).toBeGreaterThanOrEqual(beforeSec + BRIDGE_SESSION_TTL_SEC - 2);
    expect(sess.bridge.expiresAt).toBeLessThanOrEqual(beforeSec + BRIDGE_SESSION_TTL_SEC + 5);

    // Token verifies with rotated secret2, NOT old secret1, and honors exact expiry boundary
    expect(await verifyBridgeSessionToken(sess.bridge.sessionToken, secret1)).toBeNull();
    const verified = await verifyBridgeSessionToken(
      sess.bridge.sessionToken,
      secret2,
      sess.bridge.expiresAt - 1,
    );
    expect(verified?.sub).toBe("nocoo@gmail.com");
    expect(verified?.exp).toBe(sess.bridge.expiresAt);
    expect(
      await verifyBridgeSessionToken(sess.bridge.sessionToken, secret2, sess.bridge.expiresAt),
    ).toBeNull();
    expect(
      await verifyBridgeSessionToken(sess.bridge.sessionToken, secret2, sess.bridge.expiresAt + 1),
    ).toBeNull();

    // Missing enc key -> registered: true, available: false, error: CONFIG_ERROR
    const noKeySess = (await (
      await worker.fetch(
        new Request("https://picky.hexly.ai/api/session", {
          headers: { "cf-access-jwt-assertion": jwt },
        }),
        makeEnv({ BRIDGE_SECRET_ENC_KEY: "" }),
      )
    ).json()) as { bridge: { registered: boolean; available: boolean; error: string } };
    expect(noKeySess.bridge).toMatchObject({
      registered: true,
      available: false,
      error: "CONFIG_ERROR",
    });

    // Wrong enc key -> registered: true, available: false, error: DECRYPT_FAILED
    const badKeySess = (await (
      await worker.fetch(
        new Request("https://picky.hexly.ai/api/session", {
          headers: { "cf-access-jwt-assertion": jwt },
        }),
        makeEnv({ BRIDGE_SECRET_ENC_KEY: "fedcba9876543210fedcba9876543210" }),
      )
    ).json()) as { bridge: { registered: boolean; available: boolean; error: string } };
    expect(badKeySess.bridge).toMatchObject({
      registered: true,
      available: false,
      error: "DECRYPT_FAILED",
    });
  });

  test("Day-Memory API key supports GET/HEAD read-only and blocks writes and cross-channel access", async () => {
    const env = makeEnv();
    expect(
      (
        await worker.fetch(
          new Request("https://picky.hexly.ai/api/v1/memories/ping", {
            headers: { authorization: "Bearer super-secret-memory-key" },
          }),
          makeEnv({ MEMORY_API_KEY: "" }),
        )
      ).status,
    ).toBe(503);

    expect(
      (
        await worker.fetch(
          new Request("https://picky.hexly.ai/api/v1/memories/ping", {
            headers: { authorization: "Bearer nope" },
          }),
          env,
        )
      ).status,
    ).toBe(401);

    expect(
      (
        await worker.fetch(
          new Request("https://picky.hexly.ai/api/v1/memories/ping", {
            headers: { authorization: "Bearer super-secret-memory-key" },
          }),
          env,
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await worker.fetch(
          new Request("https://picky.hexly.ai/api/v1/memories/ping", {
            method: "HEAD",
            headers: { authorization: "Bearer super-secret-memory-key" },
          }),
          env,
        )
      ).status,
    ).toBe(200);

    expect(
      (
        await worker.fetch(
          new Request("https://picky.hexly.ai/api/v1/memories/ping", {
            method: "POST",
            headers: { authorization: "Bearer super-secret-memory-key" },
          }),
          env,
        )
      ).status,
    ).toBe(403);

    // Cross-channel isolation: bridge key cannot access /api/session or /api/v1/memories/*
    expect(
      (
        await worker.fetch(
          new Request("https://picky.hexly.ai/api/session", {
            headers: { "x-picky-bridge-key": "super-secret-bridge-key" },
          }),
          env,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await worker.fetch(
          new Request("https://picky.hexly.ai/api/v1/memories/ping", {
            headers: { "x-picky-bridge-key": "super-secret-bridge-key" },
          }),
          env,
        )
      ).status,
    ).toBe(401);

    // Memory API key cannot access /api/bridge/* or /api/session
    expect(
      (
        await worker.fetch(
          new Request("https://picky.hexly.ai/api/bridge/register", {
            method: "PUT",
            headers: { authorization: "Bearer super-secret-memory-key" },
          }),
          env,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await worker.fetch(
          new Request("https://picky.hexly.ai/api/session", {
            headers: { authorization: "Bearer super-secret-memory-key" },
          }),
          env,
        )
      ).status,
    ).toBe(401);
  });
});
