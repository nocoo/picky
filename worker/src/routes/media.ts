import { errorJson } from "../errors.ts";
import { drainR2PurgeQueue, sqlKeyUnreferencedInPhotos } from "../r2-purge.ts";
import { MAX_PREVIEW_UPLOAD_BYTES, validateMediaKey } from "../schemas/ingest-schema.ts";
import type { Env } from "../types.ts";

export { MAX_PREVIEW_UPLOAD_BYTES, validateMediaKey };

const ALLOWED_UPLOAD_CONTENT_TYPES = new Set(["image/webp", "image/jpeg", "image/png"]);

function normalizeMimeType(rawContentType: string | null): string | null {
  if (!rawContentType) return null;
  const mime = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return ALLOWED_UPLOAD_CONTENT_TYPES.has(mime) ? mime : null;
}

function etagMatches(ifNoneMatch: string | null, httpEtag: string): boolean {
  if (!ifNoneMatch) return false;
  const cleanTarget = httpEtag.replace(/^W\//, "");
  return ifNoneMatch
    .split(",")
    .map((part) => part.trim())
    .some((part) => part === "*" || part.replace(/^W\//, "") === cleanTarget);
}

type BoundedReadResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly reason: "too_large" | "empty" };

async function readBoundedBody(request: Request, maxBytes: number): Promise<BoundedReadResult> {
  if (!request.body) {
    return { ok: false, reason: "empty" };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    return { ok: false, reason: "empty" };
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

export async function handleBridgeMediaUpload(
  request: Request,
  env: Env,
  rawKey: string,
): Promise<Response> {
  const key = validateMediaKey(rawKey);
  if (!key) {
    return errorJson("BAD_REQUEST", "Invalid media key (must be under thumbs/ or previews/)", 400);
  }

  // Tombstone check: refuse overwriting a key currently queued for R2 deletion so an in-flight
  // async purge can never delete a freshly re-published object. Publish under a fresh key instead.
  const pendingPurge = await env.DB.prepare(
    "SELECT 1 AS pending FROM r2_purge_queue WHERE object_key = ?",
  )
    .bind(key)
    .first<{ pending: number }>();
  if (pendingPurge) {
    return errorJson(
      "KEY_PENDING_PURGE",
      "Object key is queued for purge; publish under a fresh versioned key",
      409,
    );
  }

  const contentType = normalizeMimeType(request.headers.get("content-type"));
  if (!contentType) {
    return errorJson(
      "UNSUPPORTED_MEDIA_TYPE",
      "Content-Type must be image/webp, image/jpeg, or image/png",
      415,
    );
  }

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredLen = Number(contentLengthHeader);
    if (!Number.isFinite(declaredLen) || declaredLen < 0) {
      return errorJson("BAD_REQUEST", "Invalid Content-Length", 400);
    }
    if (declaredLen > MAX_PREVIEW_UPLOAD_BYTES) {
      return errorJson("PAYLOAD_TOO_LARGE", "Preview exceeds 4 MiB upload limit", 413);
    }
  }

  const body = await readBoundedBody(request, MAX_PREVIEW_UPLOAD_BYTES);
  if (!body.ok) {
    if (body.reason === "too_large") {
      return errorJson("PAYLOAD_TOO_LARGE", "Preview exceeds 4 MiB upload limit", 413);
    }
    return errorJson("BAD_REQUEST", "Empty media payload", 400);
  }

  const stored = await env.MEDIA.put(key, body.bytes, {
    httpMetadata: { contentType },
    customMetadata: { uploadedAt: String(Math.floor(Date.now() / 1000)) },
  });

  // Post-PUT tombstone reconciliation: if a concurrent policy downgrade tombstoned this key while
  // MEDIA.put was in flight, re-arm the purge queue so a late write can never leak an orphaned R2
  // object, drain immediately, and reject with 409 KEY_PENDING_PURGE.
  const tombstonedAfterPut = await env.DB.prepare(
    "SELECT 1 AS pending FROM r2_purge_queue WHERE object_key = ?",
  )
    .bind(key)
    .first<{ pending: number }>();
  if (tombstonedAfterPut) {
    const now = Math.floor(Date.now() / 1000);
    const rearmMutationId = crypto.randomUUID();
    await env.DB.prepare(
      "UPDATE r2_purge_queue SET mutation_id = ?, purged_at = NULL, queued_at = ? WHERE object_key = ?",
    )
      .bind(rearmMutationId, now, key)
      .run();
    await drainR2PurgeQueue(env.DB, env.MEDIA);
    return errorJson(
      "KEY_PENDING_PURGE",
      "Object key was tombstoned during upload; late object purged, publish under a fresh versioned key",
      409,
    );
  }

  return Response.json({
    uploaded: true,
    key,
    size: body.bytes.byteLength,
    contentType,
    etag: stored?.httpEtag ?? null,
  });
}

/**
 * Enqueues unreferenced uploaded R2 keys for immediate deletion when a Bridge organize/sync
 * batch aborts after uploading previews, guaranteeing zero orphaned R2 objects without ever
 * touching keys referenced by live photos.
 */
export async function handleBridgeMediaAbandon(request: Request, env: Env): Promise<Response> {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return errorJson("BAD_REQUEST", "Invalid JSON payload", 400);
  }
  const rawKeys = (rawBody as { keys?: unknown })?.keys;
  if (!Array.isArray(rawKeys) || rawKeys.length === 0 || rawKeys.length > 200) {
    return errorJson("BAD_REQUEST", "keys must be a non-empty array of <= 200 media keys", 400);
  }
  const validKeys: string[] = [];
  const seen = new Set<string>();
  for (const item of rawKeys) {
    if (typeof item !== "string") {
      return errorJson("BAD_REQUEST", "Each key must be a string", 400);
    }
    const norm = validateMediaKey(item);
    if (!norm) {
      return errorJson("BAD_REQUEST", `Invalid media key: ${item}`, 400);
    }
    if (!seen.has(norm)) {
      seen.add(norm);
      validKeys.push(norm);
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const mutationId = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
     SELECT j.value, ?, ?, NULL
     FROM json_each(?) j
     WHERE ${sqlKeyUnreferencedInPhotos("j.value")}
     ON CONFLICT(object_key) DO UPDATE SET
       mutation_id = excluded.mutation_id,
       queued_at = excluded.queued_at,
       purged_at = NULL`,
  )
    .bind(mutationId, now, JSON.stringify(validKeys))
    .run();

  const purge = await drainR2PurgeQueue(env.DB, env.MEDIA);
  return Response.json({
    queued: validKeys.length,
    purged: purge.purgedCount,
    remaining: purge.remainingCount,
  });
}

function buildMediaHeaders(obj: R2Object): Headers {
  const mime =
    normalizeMimeType(obj.httpMetadata?.contentType ?? null) ?? "application/octet-stream";
  const headers = new Headers();
  headers.set("Content-Type", mime);
  headers.set("Cache-Control", "private, max-age=31536000, immutable");
  headers.set("ETag", obj.httpEtag);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Length", String(obj.size));
  return headers;
}

export async function handleGetMedia(
  request: Request,
  env: Env,
  rawKey: string,
): Promise<Response> {
  const key = validateMediaKey(rawKey);
  if (!key) {
    return errorJson("BAD_REQUEST", "Invalid media key", 400);
  }

  const isHead = request.method === "HEAD";
  const ifNoneMatch = request.headers.get("if-none-match");

  if (isHead || ifNoneMatch) {
    const meta = await env.MEDIA.head(key);
    if (!meta) {
      return errorJson("NOT_FOUND", "Media preview not found", 404);
    }
    const headers = buildMediaHeaders(meta);
    if (etagMatches(ifNoneMatch, meta.httpEtag)) {
      headers.delete("Content-Length");
      return new Response(null, { status: 304, headers });
    }
    if (isHead) {
      return new Response(null, { status: 200, headers });
    }
  }

  const obj = await env.MEDIA.get(key);
  if (!obj) {
    return errorJson("NOT_FOUND", "Media preview not found", 404);
  }
  const headers = buildMediaHeaders(obj);
  const bodyBytes = await obj.arrayBuffer();
  return new Response(bodyBytes, { status: 200, headers });
}
