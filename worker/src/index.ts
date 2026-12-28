import { version } from "../../package.json";
import { authenticateBridge, authenticateMemoryApi, authenticateUser } from "./auth.ts";
import { errorJson } from "./errors.ts";
import { handleBridgeRegister, handleGetSession } from "./routes/session.ts";
import type { Env } from "./types.ts";

function methodNotAllowed(method: string, pathname: string, allow: string): Response {
  const res = errorJson("METHOD_NOT_ALLOWED", `${method} not allowed for ${pathname}`, 405);
  const headers = new Headers(res.headers);
  headers.set("Allow", allow);
  return new Response(res.body, { status: 405, headers });
}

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
  const method = request.method;

  if (pathname === "/api/live") {
    if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
    return handleLive(env);
  }

  if (pathname.startsWith("/api/bridge/")) {
    const denied = await authenticateBridge(request, env);
    if (denied) return denied;
    if (pathname === "/api/bridge/register") {
      if (method !== "PUT") return methodNotAllowed(method, pathname, "PUT");
      return handleBridgeRegister(request, env);
    }
    return errorJson("NOT_FOUND", `No route: ${method} ${pathname}`, 404);
  }

  if (pathname.startsWith("/api/v1/memories/")) {
    const denied = await authenticateMemoryApi(request, env);
    if (denied) return denied;
    if (pathname === "/api/v1/memories/ping") {
      return Response.json({ status: "ok", api: "day-memory-v1" });
    }
    return errorJson("NOT_FOUND", `No route: ${method} ${pathname}`, 404);
  }

  if (pathname.startsWith("/api/")) {
    const auth = await authenticateUser(request, env);
    if (auth instanceof Response) return auth;
    if (pathname === "/api/session") {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      return handleGetSession(auth, env);
    }
    return errorJson("NOT_FOUND", `No route: ${method} ${pathname}`, 404);
  }

  const auth = await authenticateUser(request, env);
  if (auth instanceof Response) return auth;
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
