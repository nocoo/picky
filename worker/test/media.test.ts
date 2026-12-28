import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Miniflare } from "miniflare";
import worker from "../src/index.ts";
import { MAX_PREVIEW_UPLOAD_BYTES } from "../src/routes/media.ts";
import type { Env } from "../src/types.ts";
import { applyMigrations, createTestMiniflare } from "./create-miniflare.ts";

let mf: Miniflare;
let db: D1Database;
let media: R2Bucket;

function makeEnv(): Env {
  return {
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
      fetch: () => Promise.resolve(new Response("spa", { status: 200 })),
    } as unknown as Fetcher,
  };
}

beforeAll(async () => {
  mf = createTestMiniflare();
  db = await mf.getD1Database("DB");
  media = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
  await applyMigrations(db);
});

afterAll(async () => {
  await mf.dispose();
});

describe("M3 R2 private media upload and streaming", () => {
  const sampleJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);

  it("uploads preview via Bridge key and supports GET, HEAD, and 304 ETag with private immutable cache", async () => {
    const env = makeEnv();
    const key = "thumbs/512/hash-abc123-deadbeef0123.jpg";

    const putRes = await worker.fetch(
      new Request(`https://picky.dev.hexly.ai/api/bridge/media/${key}`, {
        method: "PUT",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "image/jpeg",
        },
        body: sampleJpeg,
      }),
      env,
    );
    expect(putRes.status).toBe(200);
    expect(putRes.headers.get("cache-control")).toBe("no-store");
    const putBody = (await putRes.json()) as { uploaded: boolean; key: string; size: number };
    expect(putBody.uploaded).toBe(true);
    expect(putBody.key).toBe(key);
    expect(putBody.size).toBe(sampleJpeg.byteLength);

    // HEAD returns metadata without body
    const headRes = await worker.fetch(
      new Request(`https://picky.dev.hexly.ai/api/media/${key}`, {
        method: "HEAD",
        headers: { "cf-connecting-ip": "127.0.0.1" },
      }),
      env,
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("image/jpeg");
    expect(headRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(headRes.headers.get("content-length")).toBe(String(sampleJpeg.byteLength));
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    // GET streams bytes with private immutable headers
    const getRes = await worker.fetch(
      new Request(`https://picky.dev.hexly.ai/api/media/${key}`, {
        method: "GET",
        headers: { "cf-connecting-ip": "127.0.0.1" },
      }),
      env,
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("content-type")).toBe("image/jpeg");
    expect(getRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
    const etag = getRes.headers.get("etag");
    expect(etag).toBeTruthy();
    const bytes = new Uint8Array(await getRes.arrayBuffer());
    expect(Array.from(bytes)).toEqual(Array.from(sampleJpeg));

    // Conditional If-None-Match returns 304 Not Modified
    const cachedRes = await worker.fetch(
      new Request(`https://picky.dev.hexly.ai/api/media/${key}`, {
        method: "GET",
        headers: {
          "cf-connecting-ip": "127.0.0.1",
          "if-none-match": etag ?? "",
        },
      }),
      env,
    );
    expect(cachedRes.status).toBe(304);
    expect(cachedRes.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
  });

  it("rejects unauthorized uploads, bad prefixes, traversal, bad mime, empty bodies, oversized bodies, and returns 500 JSON no-store on internal errors", async () => {
    const env = makeEnv();

    // Missing bridge key
    const noAuth = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/media/thumbs/512/a.jpg", {
        method: "PUT",
        headers: { "content-type": "image/jpeg" },
        body: sampleJpeg,
      }),
      env,
    );
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers.get("cache-control")).toBe("no-store");

    // Disallowed prefix
    const badPrefix = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/media/originals/raw.jpg", {
        method: "PUT",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "image/jpeg",
        },
        body: sampleJpeg,
      }),
      env,
    );
    expect(badPrefix.status).toBe(400);

    // Path traversal (%2e%2e)
    const traversal = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/media/thumbs/%2e%2e/secret.jpg", {
        method: "PUT",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "image/jpeg",
        },
        body: sampleJpeg,
      }),
      env,
    );
    expect(traversal.status).toBe(400);

    // Disallowed content type (SVG XSS vector)
    const svgUpload = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/media/thumbs/512/xss.jpg", {
        method: "PUT",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "image/svg+xml",
        },
        body: "<svg/>",
      }),
      env,
    );
    expect(svgUpload.status).toBe(415);

    // Empty body -> 400
    const emptyUpload = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/media/thumbs/512/empty.jpg", {
        method: "PUT",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "image/jpeg",
        },
        body: new Uint8Array(0),
      }),
      env,
    );
    expect(emptyUpload.status).toBe(400);

    // Oversized stream (4 MiB + 1 byte, without Content-Length header) -> 413 bounded read abort
    const oversizedStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const chunk = new Uint8Array(1024 * 1024);
        for (let i = 0; i < 4; i += 1) controller.enqueue(chunk);
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    });
    const oversizedUpload = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/media/thumbs/512/huge.jpg", {
        method: "PUT",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "image/jpeg",
        },
        body: oversizedStream,
      }),
      env,
    );
    expect(oversizedUpload.status).toBe(413);
    expect(MAX_PREVIEW_UPLOAD_BYTES).toBe(4 * 1024 * 1024);

    // Unauthenticated media GET in production mode -> 401 no-store
    const prodEnv: Env = { ...env, ENVIRONMENT: "production" };
    const unauthGet = await worker.fetch(
      new Request("https://picky.hexly.ai/api/media/thumbs/512/hash-abc123-deadbeef0123.jpg", {
        method: "GET",
      }),
      prodEnv,
    );
    expect(unauthGet.status).toBe(401);
    expect(unauthGet.headers.get("cache-control")).toBe("no-store");

    // Missing object -> 404 no-store
    const notFound = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/media/thumbs/512/missing.jpg", {
        method: "GET",
        headers: { "cf-connecting-ip": "127.0.0.1" },
      }),
      env,
    );
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("cache-control")).toBe("no-store");

    // Unhandled R2 error -> 500 JSON with Cache-Control: no-store
    const brokenMediaEnv: Env = {
      ...env,
      MEDIA: {
        get: () => Promise.reject(new Error("R2 outage")),
      } as unknown as R2Bucket,
    };
    const internalErr = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/media/thumbs/512/any.jpg", {
        method: "GET",
        headers: { "cf-connecting-ip": "127.0.0.1" },
      }),
      brokenMediaEnv,
    );
    expect(internalErr.status).toBe(500);
    expect(internalErr.headers.get("cache-control")).toBe("no-store");
    const errJson = (await internalErr.json()) as { error: { code: string } };
    expect(errJson.error.code).toBe("INTERNAL_ERROR");
  });
});
