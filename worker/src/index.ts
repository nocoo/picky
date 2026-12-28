import { version } from "../../package.json";
import { errorJson } from "./errors.ts";
import type { Env } from "./types.ts";

async function probeD1(db: D1Database): Promise<boolean> {
  try {
    await db.prepare("SELECT 1").first();
    return true;
  } catch {
    return false;
  }
}

async function probeR2(media: R2Bucket): Promise<boolean> {
  try {
    await media.list({ limit: 1 });
    return true;
  } catch {
    return false;
  }
}

async function handleLive(env: Env): Promise<Response> {
  const [dbOk, mediaOk] = await Promise.all([probeD1(env.DB), probeR2(env.MEDIA)]);
  const ok = dbOk && mediaOk;
  return Response.json(
    {
      status: ok ? "ok" : "unavailable",
      version,
      environment: env.ENVIRONMENT,
      database: { connected: dbOk },
      media: { connected: mediaOk },
    },
    { status: ok ? 200 : 503 },
  );
}

async function handleFetch(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const { pathname } = url;

  if (pathname === "/api/live") {
    if (request.method !== "GET") {
      const res = errorJson(
        "METHOD_NOT_ALLOWED",
        `${request.method} not allowed for /api/live`,
        405,
      );
      const headers = new Headers(res.headers);
      headers.set("Allow", "GET");
      return new Response(res.body, { status: 405, headers });
    }
    return handleLive(env);
  }

  if (pathname.startsWith("/api/")) {
    return errorJson("NOT_FOUND", `No route: ${request.method} ${pathname}`, 404);
  }

  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const response = await handleFetch(request, env);
    if (new URL(request.url).pathname.startsWith("/api/")) {
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    return response;
  },
} satisfies ExportedHandler<Env>;
