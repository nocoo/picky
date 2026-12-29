export interface R2PurgeDrainResult {
  readonly pendingKeys: string[];
  readonly purgedCount: number;
  readonly remainingCount: number;
  readonly failed: boolean;
}

/**
 * Dual indexed NOT EXISTS predicate verifying an R2 object key is unreferenced by any photo row.
 * Splitting thumb/preview checks lets SQLite use BOTH partial covering indexes
 * (`idx_photos_r2_thumb_key` and `idx_photos_r2_preview_key`) instead of scanning `photos`.
 */
export function sqlKeyUnreferencedInPhotos(keyExpr: string): string {
  return `(
    NOT EXISTS (
      SELECT 1 FROM photos p_ref_t
      WHERE p_ref_t.r2_thumb_key IS NOT NULL AND p_ref_t.r2_thumb_key = ${keyExpr}
    )
    AND NOT EXISTS (
      SELECT 1 FROM photos p_ref_p
      WHERE p_ref_p.r2_preview_key IS NOT NULL AND p_ref_p.r2_preview_key = ${keyExpr}
    )
  )`;
}

interface PendingPurgeRow {
  object_key: string;
  mutation_id: string;
}

/**
 * Drains `r2_purge_queue` across pages of 100 keys using UUID `mutation_id` CAS:
 * - Every row in `r2_purge_queue` serves as a permanent tombstone (`409 KEY_PENDING_PURGE` on reuse).
 * - After `media.delete(keys)` succeeds, marks `purged_at` ONLY for rows whose `mutation_id` still
 *   matches what this drainer observed before deleting. If a delayed PUT re-armed the row with a
 *   fresh `mutation_id` while this drainer was between `media.delete` and `UPDATE`, the stale
 *   confirmation affects 0 rows and the re-armed purge remains pending for immediate deletion.
 */
export async function drainR2PurgeQueue(
  db: D1Database,
  media: R2Bucket,
  maxPages = 50,
): Promise<R2PurgeDrainResult> {
  const PAGE_SIZE = 100;
  let purgedCount = 0;

  for (let page = 0; page < maxPages; page += 1) {
    const rows = await db
      .prepare(
        `SELECT q.object_key, q.mutation_id
         FROM r2_purge_queue q
         WHERE q.purged_at IS NULL
           AND ${sqlKeyUnreferencedInPhotos("q.object_key")}
         ORDER BY q.queued_at ASC
         LIMIT ?`,
      )
      .bind(PAGE_SIZE)
      .all<PendingPurgeRow>();

    const slice = rows.results;
    if (slice.length === 0) {
      return { pendingKeys: [], purgedCount, remainingCount: 0, failed: false };
    }

    const keys = slice.map((r) => r.object_key);
    try {
      await media.delete(keys);
    } catch {
      const remRow = await db
        .prepare("SELECT COUNT(*) AS cnt FROM r2_purge_queue WHERE purged_at IS NULL")
        .first<{ cnt: number }>();
      return {
        pendingKeys: keys,
        purgedCount,
        remainingCount: remRow?.cnt ?? keys.length,
        failed: true,
      };
    }

    const now = Math.floor(Date.now() / 1000);
    const casStatements = slice.map((row) =>
      db
        .prepare(
          "UPDATE r2_purge_queue SET purged_at = ? WHERE object_key = ? AND mutation_id = ? AND purged_at IS NULL",
        )
        .bind(now, row.object_key, row.mutation_id),
    );
    const results = await db.batch(casStatements);
    let confirmed = 0;
    for (const res of results) {
      if ((res.meta?.changes ?? 0) > 0) confirmed += 1;
    }
    purgedCount += confirmed;

    // Only exit early when fewer than PAGE_SIZE were found AND every single one confirmed cleanly
    // (if any row was re-armed concurrently, loop again to immediately delete the late-written object).
    if (slice.length < PAGE_SIZE && confirmed === slice.length) {
      return { pendingKeys: [], purgedCount, remainingCount: 0, failed: false };
    }
  }

  const remainingRow = await db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM r2_purge_queue q
       WHERE q.purged_at IS NULL
         AND ${sqlKeyUnreferencedInPhotos("q.object_key")}`,
    )
    .first<{ cnt: number }>();
  const remainingCount = remainingRow?.cnt ?? 0;

  return {
    pendingKeys: [],
    purgedCount,
    remainingCount,
    failed: false,
  };
}
