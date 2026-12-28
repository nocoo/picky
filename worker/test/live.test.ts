import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Miniflare } from "miniflare";
import worker from "../src/index.ts";
import type { Env } from "../src/types.ts";
import { createTestMiniflare } from "./create-miniflare.ts";

describe("Worker M0 routing and /api/live", () => {
  let mf: Miniflare;
  let baseEnv: Env;

  beforeAll(async () => {
    mf = createTestMiniflare();
    const db = (await mf.getD1Database("DB")) as unknown as D1Database;
    const media = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
    baseEnv = {
      ENVIRONMENT: "test",
      CF_ACCESS_TEAM_DOMAIN: "nocoo",
      CF_ACCESS_AUD: "test-aud",
      LOCAL_USER_EMAIL: "test@example.test",
      BRIDGE_KEY: "test-bridge-key",
      MEMORY_API_KEY: "test-memory-api-key",
      BRIDGE_SECRET_ENC_KEY: "0123456789abcdef0123456789abcdef",
      DB: db,
      MEDIA: media,
      ASSETS: {
        fetch: async () => new Response("spa-html", { status: 200 }),
      } as unknown as Fetcher,
    };
  });

  afterAll(async () => {
    await mf.dispose();
  });

  test("returns 200 with D1 and R2 health and Cache-Control: no-store", async () => {
    const res = await worker.fetch(new Request("https://picky.dev.hexly.ai/api/live"), baseEnv);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("ok");
    expect(body.environment).toBe("test");
    expect(body.database).toEqual({ connected: true });
    expect(body.media).toEqual({ connected: true });
  });

  test("reports D1 false while R2 remains true on D1-only failure", async () => {
    const brokenDbEnv: Env = {
      ...baseEnv,
      DB: {
        prepare: () => ({
          first: async () => {
            throw new Error("d1 down");
          },
        }),
      } as unknown as D1Database,
    };
    const res = await worker.fetch(new Request("https://picky.dev.hexly.ai/api/live"), brokenDbEnv);
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("unavailable");
    expect(body.database).toEqual({ connected: false });
    expect(body.media).toEqual({ connected: true });
  });

  test("reports R2 false while D1 remains true on R2-only failure", async () => {
    const brokenR2Env: Env = {
      ...baseEnv,
      MEDIA: {
        list: async () => {
          throw new Error("r2 down");
        },
      } as unknown as R2Bucket,
    };
    const res = await worker.fetch(new Request("https://picky.dev.hexly.ai/api/live"), brokenR2Env);
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe("unavailable");
    expect(body.database).toEqual({ connected: true });
    expect(body.media).toEqual({ connected: false });
  });

  test("returns 405 with Allow: GET and no-store for POST /api/live", async () => {
    const res = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/live", { method: "POST" }),
      baseEnv,
    );
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("GET");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("returns 404 with no-store for authenticated unknown /api/* route", async () => {
    const res = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/nope", {
        headers: { "cf-connecting-ip": "127.0.0.1" },
      }),
      baseEnv,
    );
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("forwards authenticated non-API routes to ASSETS SPA fallback", async () => {
    const res = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/day/2026-11-28", {
        headers: { "cf-connecting-ip": "127.0.0.1" },
      }),
      baseEnv,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("spa-html");
    expect(res.headers.get("cache-control")).toBeNull();
  });
});
