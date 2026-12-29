import { version } from "../../package.json";
import { authenticateBridge, authenticateMemoryApi, authenticateUser } from "./auth.ts";
import { errorJson } from "./errors.ts";
import {
  handleGetCalendar,
  handleGetDayDetail,
  handleGetDaysByKeys,
  handleGetPhotoDetail,
  handleListDays,
  handleListPeople,
  handleOnThisDay,
  handlePatchPerson,
  handleSearchAlbum,
} from "./routes/album.ts";
import {
  handleGetCurationQueue,
  handleSubmitTriageDecisions,
  handleTogglePhotoFavorite,
} from "./routes/curation.ts";
import { handleUpdateDaySyncPolicy } from "./routes/days-policy.ts";
import {
  handleBridgeConsumeDeleteGrant,
  handleBridgePendingDeleteJobs,
  handleCancelDeleteJob,
  handleClaimDeleteJob,
  handleCompleteDeleteJob,
  handleCreateDeleteJob,
  handleCreateReconcileChallenge,
  handleGetStaging,
  handleReconcileDeleteJob,
} from "./routes/delete-jobs.ts";
import { drainDirtyMemoryFts } from "./fts-index.ts";
import { handleBridgeGetSyncPolicies, handleBridgeIngest } from "./routes/ingest.ts";
import {
  handleBridgeMediaAbandon,
  handleBridgeMediaUpload,
  handleGetMedia,
} from "./routes/media.ts";
import { handleMemoryApiRoute } from "./routes/memories-api.ts";
import { handleOrganizeCommit } from "./routes/organize-commit.ts";
import { handleBridgeRegister, handleGetSession } from "./routes/session.ts";
import type { Env } from "./types.ts";

const BRIDGE_MEDIA_PREFIX = "/api/bridge/media/";
const USER_MEDIA_PREFIX = "/api/media/";
const MEMORIES_V1_PREFIX = "/api/v1/memories/";
const MEMORIES_PREVIEW_PREFIX = "/api/memories-preview/";
const DAY_POLICY_RE = /^\/api\/days\/([^/]+)\/sync-policy$/;
const DAY_ORGANIZE_COMMIT_RE = /^\/api\/days\/([^/]+)\/organize-commit$/;
const DAY_DETAIL_RE = /^\/api\/days\/([^/]+)$/;
const PHOTO_FAVORITE_RE = /^\/api\/photos\/([^/]+)\/favorite$/;
const PHOTO_DETAIL_RE = /^\/api\/photos\/([^/]+)$/;
const PERSON_DETAIL_RE = /^\/api\/people\/([^/]+)$/;
const USER_DELETE_JOB_CLAIM_RE = /^\/api\/delete-jobs\/([^/]+)\/claim$/;
const USER_DELETE_JOB_CANCEL_RE = /^\/api\/delete-jobs\/([^/]+)\/cancel$/;
const USER_DELETE_JOB_COMPLETE_RE = /^\/api\/delete-jobs\/([^/]+)\/complete$/;
const USER_DELETE_JOB_RECONCILE_CHALLENGE_RE = /^\/api\/delete-jobs\/([^/]+)\/reconcile-challenge$/;
const USER_DELETE_JOB_RECONCILE_RE = /^\/api\/delete-jobs\/([^/]+)\/reconcile$/;
const BRIDGE_DELETE_JOB_CLAIM_RE = /^\/api\/bridge\/delete-jobs\/([^/]+)\/claim$/;
const BRIDGE_DELETE_JOB_CONSUME_GRANT_RE = /^\/api\/bridge\/delete-jobs\/([^/]+)\/consume-grant$/;
const BRIDGE_DELETE_JOB_COMPLETE_RE = /^\/api\/bridge\/delete-jobs\/([^/]+)\/complete$/;

function safeDecodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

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

async function handleFetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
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
    if (pathname === "/api/bridge/sync-policies") {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      return handleBridgeGetSyncPolicies(env);
    }
    if (pathname === "/api/bridge/ingest") {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      return handleBridgeIngest(request, env, ctx);
    }
    if (pathname === "/api/bridge/fts/drain") {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      let maxPasses = 20;
      const contentType = request.headers.get("content-type") ?? "";
      if (contentType.includes("application/json")) {
        let rawBody: unknown;
        try {
          rawBody = await request.json();
        } catch {
          return errorJson("BAD_REQUEST", "Invalid JSON payload", 400);
        }
        if (typeof rawBody === "object" && rawBody !== null && "max_passes" in rawBody) {
          const val = (rawBody as { max_passes?: unknown }).max_passes;
          if (typeof val !== "number" || !Number.isInteger(val) || val < 1 || val > 50) {
            return errorJson(
              "VALIDATION_ERROR",
              "max_passes must be an integer between 1 and 50",
              400,
            );
          }
          maxPasses = val;
        }
      }
      const fts = await drainDirtyMemoryFts(env.DB, maxPasses);
      return Response.json({
        indexed: fts.indexed,
        remaining: fts.remaining,
        done: fts.remaining === 0,
      });
    }
    if (pathname === "/api/bridge/delete-jobs/pending") {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      return handleBridgePendingDeleteJobs(env);
    }
    const bridgeClaimMatch = BRIDGE_DELETE_JOB_CLAIM_RE.exec(pathname);
    if (bridgeClaimMatch?.[1]) {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      const id = safeDecodeSegment(bridgeClaimMatch[1]);
      if (id === null) return errorJson("BAD_REQUEST", "Malformed delete job ID", 400);
      return handleClaimDeleteJob(request, env, id, "bridge_poll");
    }
    const bridgeConsumeMatch = BRIDGE_DELETE_JOB_CONSUME_GRANT_RE.exec(pathname);
    if (bridgeConsumeMatch?.[1]) {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      const id = safeDecodeSegment(bridgeConsumeMatch[1]);
      if (id === null) return errorJson("BAD_REQUEST", "Malformed delete job ID", 400);
      return handleBridgeConsumeDeleteGrant(request, env, id);
    }
    const bridgeCompleteMatch = BRIDGE_DELETE_JOB_COMPLETE_RE.exec(pathname);
    if (bridgeCompleteMatch?.[1]) {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      const id = safeDecodeSegment(bridgeCompleteMatch[1]);
      if (id === null) return errorJson("BAD_REQUEST", "Malformed delete job ID", 400);
      return handleCompleteDeleteJob(request, env, id, "bridge_poll", ctx);
    }
    if (pathname === "/api/bridge/media/abandon") {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      return handleBridgeMediaAbandon(request, env);
    }
    if (pathname.startsWith(BRIDGE_MEDIA_PREFIX)) {
      if (method !== "PUT") return methodNotAllowed(method, pathname, "PUT");
      return handleBridgeMediaUpload(request, env, pathname.slice(BRIDGE_MEDIA_PREFIX.length));
    }
    return errorJson("NOT_FOUND", `No route: ${method} ${pathname}`, 404);
  }

  if (pathname.startsWith(MEMORIES_V1_PREFIX)) {
    const denied = await authenticateMemoryApi(request, env);
    if (denied) return denied;
    return handleMemoryApiRoute(request, env, pathname.slice(MEMORIES_V1_PREFIX.length));
  }

  if (pathname.startsWith("/api/")) {
    const auth = await authenticateUser(request, env);
    if (auth instanceof Response) return auth;
    if (pathname === "/api/session") {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      return handleGetSession(auth, env);
    }
    if (pathname.startsWith(USER_MEDIA_PREFIX)) {
      if (method !== "GET" && method !== "HEAD") {
        return methodNotAllowed(method, pathname, "GET, HEAD");
      }
      return handleGetMedia(request, env, pathname.slice(USER_MEDIA_PREFIX.length));
    }
    if (pathname.startsWith(MEMORIES_PREVIEW_PREFIX)) {
      if (method !== "GET" && method !== "HEAD") {
        return methodNotAllowed(method, pathname, "GET, HEAD");
      }
      return handleMemoryApiRoute(request, env, pathname.slice(MEMORIES_PREVIEW_PREFIX.length));
    }
    if (pathname === "/api/calendar") {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      return handleGetCalendar(request, env);
    }
    if (pathname === "/api/days") {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      return handleListDays(request, env);
    }
    if (pathname === "/api/days/by-keys") {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      return handleGetDaysByKeys(request, env);
    }
    if (pathname === "/api/on-this-day") {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      return handleOnThisDay(request, env);
    }
    if (pathname === "/api/search") {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      return handleSearchAlbum(request, env);
    }
    if (pathname === "/api/people") {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      return handleListPeople(env);
    }
    if (pathname === "/api/curation/queue") {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      return handleGetCurationQueue(request, env);
    }
    if (pathname === "/api/triage/decisions") {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      return handleSubmitTriageDecisions(request, env);
    }
    if (pathname === "/api/staging") {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      return handleGetStaging(request, env);
    }
    if (pathname === "/api/delete-jobs") {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      return handleCreateDeleteJob(request, auth, env);
    }
    const claimJobMatch = USER_DELETE_JOB_CLAIM_RE.exec(pathname);
    if (claimJobMatch?.[1]) {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      const id = safeDecodeSegment(claimJobMatch[1]);
      if (id === null) return errorJson("BAD_REQUEST", "Malformed delete job ID", 400);
      return handleClaimDeleteJob(request, env, id, "user_direct");
    }
    const cancelJobMatch = USER_DELETE_JOB_CANCEL_RE.exec(pathname);
    if (cancelJobMatch?.[1]) {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      const id = safeDecodeSegment(cancelJobMatch[1]);
      if (id === null) return errorJson("BAD_REQUEST", "Malformed delete job ID", 400);
      return handleCancelDeleteJob(env, id);
    }
    const completeJobMatch = USER_DELETE_JOB_COMPLETE_RE.exec(pathname);
    if (completeJobMatch?.[1]) {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      const id = safeDecodeSegment(completeJobMatch[1]);
      if (id === null) return errorJson("BAD_REQUEST", "Malformed delete job ID", 400);
      return handleCompleteDeleteJob(request, env, id, "user_direct", ctx);
    }
    const reconcileChallengeMatch = USER_DELETE_JOB_RECONCILE_CHALLENGE_RE.exec(pathname);
    if (reconcileChallengeMatch?.[1]) {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      const id = safeDecodeSegment(reconcileChallengeMatch[1]);
      if (id === null) return errorJson("BAD_REQUEST", "Malformed delete job ID", 400);
      return handleCreateReconcileChallenge(env, id);
    }
    const reconcileJobMatch = USER_DELETE_JOB_RECONCILE_RE.exec(pathname);
    if (reconcileJobMatch?.[1]) {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      const id = safeDecodeSegment(reconcileJobMatch[1]);
      if (id === null) return errorJson("BAD_REQUEST", "Malformed delete job ID", 400);
      return handleReconcileDeleteJob(request, env, id, ctx);
    }
    const personMatch = PERSON_DETAIL_RE.exec(pathname);
    if (personMatch?.[1]) {
      if (method !== "PATCH") return methodNotAllowed(method, pathname, "PATCH");
      const id = safeDecodeSegment(personMatch[1]);
      if (id === null) return errorJson("BAD_REQUEST", "Malformed person ID", 400);
      return handlePatchPerson(request, env, id, ctx);
    }
    const photoFavoriteMatch = PHOTO_FAVORITE_RE.exec(pathname);
    if (photoFavoriteMatch?.[1]) {
      if (method !== "PATCH") return methodNotAllowed(method, pathname, "PATCH");
      const id = safeDecodeSegment(photoFavoriteMatch[1]);
      if (id === null) return errorJson("BAD_REQUEST", "Malformed photo ID", 400);
      return handleTogglePhotoFavorite(request, env, id);
    }
    const photoMatch = PHOTO_DETAIL_RE.exec(pathname);
    if (photoMatch?.[1]) {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      const id = safeDecodeSegment(photoMatch[1]);
      if (id === null) return errorJson("BAD_REQUEST", "Malformed photo ID", 400);
      return handleGetPhotoDetail(env, id);
    }
    const policyMatch = DAY_POLICY_RE.exec(pathname);
    if (policyMatch?.[1]) {
      if (method !== "PATCH") return methodNotAllowed(method, pathname, "PATCH");
      const day = safeDecodeSegment(policyMatch[1]);
      if (day === null) return errorJson("BAD_REQUEST", "Malformed day key", 400);
      return handleUpdateDaySyncPolicy(request, env, day, ctx);
    }
    const organizeCommitMatch = DAY_ORGANIZE_COMMIT_RE.exec(pathname);
    if (organizeCommitMatch?.[1]) {
      if (method !== "POST") return methodNotAllowed(method, pathname, "POST");
      const day = safeDecodeSegment(organizeCommitMatch[1]);
      if (day === null) return errorJson("BAD_REQUEST", "Malformed day key", 400);
      return handleOrganizeCommit(request, env, day, ctx);
    }
    const dayMatch = DAY_DETAIL_RE.exec(pathname);
    if (dayMatch?.[1]) {
      if (method !== "GET") return methodNotAllowed(method, pathname, "GET");
      const day = safeDecodeSegment(dayMatch[1]);
      if (day === null) return errorJson("BAD_REQUEST", "Malformed day key", 400);
      return handleGetDayDetail(env, day);
    }
    return errorJson("NOT_FOUND", `No route: ${method} ${pathname}`, 404);
  }

  const auth = await authenticateUser(request, env);
  if (auth instanceof Response) return auth;
  return env.ASSETS.fetch(request);
}

export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const isApi = new URL(request.url).pathname.startsWith("/api/");
    let response: Response;
    try {
      response = await handleFetch(request, env, ctx);
    } catch {
      response = errorJson("INTERNAL_ERROR", "Internal server error", 500);
    }
    if (isApi) {
      const headers = new Headers(response.headers);
      if (!headers.has("Cache-Control")) {
        headers.set("Cache-Control", "no-store");
      }
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
    return response;
  },
} satisfies ExportedHandler<Env>;
