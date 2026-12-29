import * as v from "valibot";
import { errorJson } from "../errors.ts";
import { drainR2PurgeQueue } from "../r2-purge.ts";
import type { Env } from "../types.ts";

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

const UpdateSyncPolicySchema = v.object({
  sync_policy: v.picklist(["inherit", "none", "thumb_only", "hd_preview"]),
});

function isValidCalendarDate(dayKey: string): boolean {
  if (!DAY_KEY_RE.test(dayKey)) return false;
  const parts = dayKey.split("-").map(Number);
  const year = parts[0] ?? 0;
  const month = parts[1] ?? 0;
  const day = parts[2] ?? 0;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() + 1 === month && dt.getUTCDate() === day;
}

export async function handleUpdateDaySyncPolicy(
  request: Request,
  env: Env,
  dayKey: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (!isValidCalendarDate(dayKey)) {
    return errorJson("BAD_REQUEST", "Invalid day key (expected YYYY-MM-DD)", 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return errorJson("BAD_REQUEST", "Invalid JSON payload", 400);
  }

  const parsed = v.safeParse(UpdateSyncPolicySchema, rawBody);
  if (!parsed.success) {
    return errorJson("VALIDATION_ERROR", parsed.issues[0]?.message ?? "Invalid sync_policy", 400);
  }

  const existing = await env.DB.prepare("SELECT day_key FROM days WHERE day_key = ?")
    .bind(dayKey)
    .first<{ day_key: string }>();
  if (!existing) {
    return errorJson("NOT_FOUND", `Day ${dayKey} not found`, 404);
  }

  const policy = parsed.output.sync_policy;
  const now = Math.floor(Date.now() / 1000);
  const purgeMutationId = crypto.randomUUID();
  const statements: D1PreparedStatement[] = [
    env.DB.prepare("UPDATE days SET sync_policy = ? WHERE day_key = ?").bind(policy, dayKey),
  ];

  // Enqueue R2 objects and clear D1 columns inside the EXACT SAME atomic D1 transaction so
  // concurrent ingest cannot race between a pre-read snapshot and D1 update, and failed R2
  // purges persist in `r2_purge_queue` with a unique CAS mutation_id.
  if (policy === "none") {
    statements.push(
      env.DB.prepare(
        `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
         SELECT p.r2_thumb_key, ?, ?, NULL FROM photos p
         WHERE p.day_key = ? AND p.r2_thumb_key IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM photos other
             WHERE other.day_key != ?
               AND (other.r2_thumb_key = p.r2_thumb_key OR other.r2_preview_key = p.r2_thumb_key)
           )
         ON CONFLICT(object_key) DO UPDATE SET
           mutation_id = excluded.mutation_id,
           queued_at = excluded.queued_at,
           purged_at = NULL`,
      ).bind(purgeMutationId, now, dayKey, dayKey),
      env.DB.prepare(
        `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
         SELECT p.r2_preview_key, ?, ?, NULL FROM photos p
         WHERE p.day_key = ? AND p.r2_preview_key IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM photos other
             WHERE other.day_key != ?
               AND (other.r2_thumb_key = p.r2_preview_key OR other.r2_preview_key = p.r2_preview_key)
           )
         ON CONFLICT(object_key) DO UPDATE SET
           mutation_id = excluded.mutation_id,
           queued_at = excluded.queued_at,
           purged_at = NULL`,
      ).bind(purgeMutationId, now, dayKey, dayKey),
      env.DB.prepare(
        `UPDATE photos
         SET cloud_sync_tier = 'none', r2_thumb_key = NULL, r2_preview_key = NULL
         WHERE day_key = ?`,
      ).bind(dayKey),
    );
  } else if (policy === "thumb_only") {
    statements.push(
      env.DB.prepare(
        `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
         SELECT p.r2_preview_key, ?, ?, NULL FROM photos p
         WHERE p.day_key = ? AND p.r2_preview_key IS NOT NULL
           AND NOT EXISTS (
             SELECT 1 FROM photos other
             WHERE other.day_key != ?
               AND (other.r2_thumb_key = p.r2_preview_key OR other.r2_preview_key = p.r2_preview_key)
           )
         ON CONFLICT(object_key) DO UPDATE SET
           mutation_id = excluded.mutation_id,
           queued_at = excluded.queued_at,
           purged_at = NULL`,
      ).bind(purgeMutationId, now, dayKey, dayKey),
      env.DB.prepare(
        `UPDATE photos
         SET cloud_sync_tier = CASE WHEN r2_thumb_key IS NOT NULL THEN 'thumb_only' ELSE 'none' END,
             r2_preview_key = NULL
         WHERE day_key = ?`,
      ).bind(dayKey),
    );
  }

  const results = await env.DB.batch(statements);
  const updatedPhotos =
    policy === "none"
      ? (results[3]?.meta?.changes ?? 0)
      : policy === "thumb_only"
        ? (results[2]?.meta?.changes ?? 0)
        : 0;

  const purge = await drainR2PurgeQueue(env.DB, env.MEDIA);
  if (purge.failed) {
    return Response.json(
      {
        dayKey,
        syncPolicy: policy,
        updatedPhotos,
        purgedR2Keys: purge.purgedCount,
        remainingR2PurgeKeys: purge.remainingCount,
        r2PurgeFailed: true,
        pendingPurgeKeys: purge.pendingKeys,
      },
      { status: 502 },
    );
  }

  if (purge.remainingCount > 0 && ctx) {
    ctx.waitUntil(drainR2PurgeQueue(env.DB, env.MEDIA, 200).catch(() => {}));
  }

  return Response.json({
    dayKey,
    syncPolicy: policy,
    updatedPhotos,
    purgedR2Keys: purge.purgedCount,
    remainingR2PurgeKeys: purge.remainingCount,
  });
}
