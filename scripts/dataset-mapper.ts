import { createHash } from "node:crypto";
import * as v from "valibot";
import {
  IngestBatchSchema,
  MAX_ATOMIC_STATEMENTS,
  MAX_CLUSTER_MEMBERS,
  MAX_D1_PARAM_BYTES,
  MAX_SCENE_MEMBERS,
  estimateIngestStatements,
  estimateMaxIngestParamBytes,
} from "../worker/src/schemas/ingest-schema.ts";

export interface RawPhotoFace {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly captureQuality?: number;
}

export interface RawPhotoItem {
  readonly index: number;
  readonly id: string;
  readonly filename: string;
  readonly day: string;
  readonly creationDate: string;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly isFavorite?: boolean;
  readonly isScreenshot?: boolean;
  readonly isLivePhoto?: boolean;
  readonly hasAdjustments?: boolean;
  readonly hasLocation?: boolean;
  readonly lat?: number | null;
  readonly lng?: number | null;
  readonly placeLabel?: string | null;
  readonly origBytes?: number | null;
  readonly ocrText?: string | null;
  readonly aestheticsScore?: number | null;
  readonly isUtility?: boolean;
  readonly laplacian512?: number | null;
  readonly faceCount?: number;
  readonly maxFaceQuality?: number | null;
  readonly faces?: readonly RawPhotoFace[];
  readonly thumb512Path?: string;
  readonly thumb1024Path?: string;
}

export interface RawV3Photo {
  readonly index: number;
  readonly id: string;
  readonly day: string;
  readonly protected?: boolean;
  readonly effective_category: string;
  readonly category_probs: Record<string, number>;
  readonly action: string;
  readonly verdict_reason?: string;
  readonly cluster_index?: number | null;
  readonly stage1: {
    readonly blur: number;
    readonly pflaw?: number | null;
    readonly qual_score: number;
  };
  readonly vision?: {
    readonly topLabels?: readonly string[];
  };
}

export interface RawV3ClusterMember {
  readonly photo_index: number;
  readonly choice_prob?: number | null;
  readonly rank_score?: number | null;
  readonly sharp_score?: number | null;
  readonly expr_score?: number | null;
  readonly redundant_prob?: number | null;
}

export interface RawV3Cluster {
  readonly cluster_index: number;
  readonly day: string;
  readonly span_sec: number;
  readonly photo_indices: readonly number[];
  readonly winner_index: number;
  readonly winner_confidence?: number | null;
  readonly distinct_multi?: number | null;
  readonly is_people?: boolean;
  readonly members_ranked: readonly RawV3ClusterMember[];
}

export interface RawV3Results {
  readonly photos: readonly RawV3Photo[];
  readonly clusters: readonly RawV3Cluster[];
}

export interface RawExp4Bench {
  readonly task_a?: Record<string, { readonly status?: number; readonly content?: string }>;
  readonly task_b?: Record<string, { readonly status?: number; readonly content?: string }>;
}

export type SyncPolicy = "none" | "thumb_only" | "hd_preview";

export interface DatasetInput {
  readonly photos: readonly RawPhotoItem[];
  readonly v3: RawV3Results;
  readonly exp4?: RawExp4Bench;
  readonly dayPolicies?: Readonly<Record<string, SyncPolicy>>;
  readonly defaultPolicy?: SyncPolicy;
  readonly mediaContentHashes?: Readonly<Record<string, string>>;
  readonly publishNonce?: string;
  /** Optional per-localRelativePath version nonce override (used when re-publishing tombstoned keys). */
  readonly keyNonces?: Readonly<Record<string, string>>;
  readonly facePersonAssignments?: Readonly<Record<string, number>>;
  readonly nowSec?: number;
  readonly snapshotAt?: number;
  readonly deviceId?: string;
  readonly libraryId?: string;
}

export interface MediaUploadSpec {
  readonly key: string;
  readonly localRelativePath: string;
  readonly contentType: "image/jpeg";
}

export interface MappedDatasetPlan {
  readonly mediaUploads: MediaUploadSpec[];
  readonly batches: Record<string, unknown>[];
}

const BENCH_MODEL_PRIORITY = [
  "auto/gemini-4-neon",
  "auto/gpt-6.1-terra",
  "auto/gpt-6-luna",
] as const;

// Conservative statement budget leaving generous headroom under MAX_ATOMIC_STATEMENTS (500).
const TARGET_STATEMENTS_PER_BATCH = 420;
const PHOTO_BATCH_SIZE = 40;
const DAY_BATCH_SIZE = 80;
const FACE_BATCH_SIZE = 120;
const CLUSTER_MEMBERS_CHUNK = MAX_CLUSTER_MEMBERS;
/** Leaves generous headroom below MAX_D1_PARAM_BYTES (1.5 MiB) for single-scene & multi-scene JSON payloads. */
const MAX_SINGLE_SCENE_PARAM_BYTES = 1_350_000;
const MAX_SCENE_BATCH_PARAM_BYTES = 1_400_000;

function encodedPhotoIdBytes(id: string): number {
  return Buffer.byteLength(JSON.stringify(id), "utf8") + 1;
}

function hashLocalId(localId: string): string {
  return createHash("sha256").update(localId).digest("hex").slice(0, 24);
}

function hashLibraryScope(libraryId: string): string {
  return createHash("sha256").update(libraryId).digest("hex").slice(0, 8);
}

/** Deterministic cluster ID derived from day + sorted member local_ids (globally unique via Apple Photos UUIDs, preserved stably across 0011 library-ownership upgrades!). */
function deriveStableClusterId(dayKey: string, memberLocalIds: readonly string[]): string {
  const canonical = [...memberLocalIds].sort().join("|");
  const digest = createHash("sha256").update(`${dayKey}:${canonical}`).digest("hex").slice(0, 12);
  return `cluster-${dayKey}-${digest}`;
}

function deriveSceneId(dayKey: string, seqIndex: number, libraryId?: string): string {
  return libraryId
    ? `scene-${hashLibraryScope(libraryId)}-${dayKey}-${seqIndex}`
    : `scene-${dayKey}-${seqIndex}`;
}

/** Deterministic positive 31-bit integer face ID derived from (local_id, faceIndex), independent of array order. */
function deriveStableFaceId(localId: string, faceIndex: number, usedIds: Set<number>): number {
  let nonce = 0;
  while (true) {
    const digest = createHash("sha256").update(`${localId}:${faceIndex}:${nonce}`).digest();
    const candidate = ((digest.readUInt32BE(0) & 0x7fff_ffff) % 2_000_000_000) + 1;
    if (!usedIds.has(candidate)) {
      usedIds.add(candidate);
      return candidate;
    }
    nonce += 1;
  }
}

function detectUti(filename: string): string | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".heic") || lower.endsWith(".heif")) return "public.heic";
  if (lower.endsWith(".png")) return "public.png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "public.jpeg";
  if (lower.endsWith(".webp")) return "org.webmproject.webp";
  if (lower.endsWith(".dng") || lower.endsWith(".raw")) return "com.adobe.raw-image";
  return null;
}

function parseIsoSeconds(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

function normalizeRolePlaceholders(text: string): string {
  return text
    .replaceAll("小家伙", "{{p:1}}")
    .replaceAll("小萌娃", "{{p:1}}")
    .replaceAll("宝宝", "{{p:1}}")
    .replaceAll("孩子", "{{p:1}}")
    .replaceAll("妈妈", "{{p:2}}")
    .replaceAll("长辈们", "{{p:3}}");
}

function stripJsonFence(raw: string): string {
  return raw
    .replace(/^```json\s*/i, "")
    .replace(/```\s*$/, "")
    .trim();
}

interface ParsedTaskAResult {
  readonly model: string;
  readonly captions: Map<number, { scene: string; desc: string; tags: string[] }>;
}

function parseTaskACaptions(exp4?: RawExp4Bench): ParsedTaskAResult | null {
  if (!exp4?.task_a) return null;
  for (const model of BENCH_MODEL_PRIORITY) {
    const entry = exp4.task_a[model];
    if (!entry || entry.status !== 200 || !entry.content?.trim()) continue;
    try {
      const list = JSON.parse(stripJsonFence(entry.content)) as Array<{
        id?: string;
        scene?: string;
        desc?: string;
        tags?: string[];
      }>;
      if (!Array.isArray(list)) continue;
      const captions = new Map<number, { scene: string; desc: string; tags: string[] }>();
      for (const item of list) {
        const m = /^P(\d+)$/i.exec(item.id ?? "");
        if (!m?.[1]) continue;
        const desc = normalizeRolePlaceholders((item.desc ?? "").trim());
        const tags = Array.isArray(item.tags)
          ? item.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
          : [];
        if (!desc && tags.length === 0) continue;
        captions.set(Number(m[1]), {
          scene: item.scene ?? "",
          desc,
          tags,
        });
      }
      if (captions.size > 0) {
        return { model, captions };
      }
    } catch {
      // Try next candidate model
    }
  }
  return null;
}

interface ParsedDayStory {
  readonly model: string;
  readonly day_title?: string;
  readonly day_story?: string;
  readonly scenes?: ReadonlyArray<{
    readonly title?: string;
    readonly photo_ids?: readonly string[];
    readonly summary?: string;
    readonly decision_tip?: string;
  }>;
}

function parseTaskBStory(exp4?: RawExp4Bench): ParsedDayStory | null {
  if (!exp4?.task_b) return null;
  for (const model of BENCH_MODEL_PRIORITY) {
    const entry = exp4.task_b[model];
    if (!entry || entry.status !== 200 || !entry.content?.trim()) continue;
    try {
      const parsed = JSON.parse(stripJsonFence(entry.content)) as Omit<ParsedDayStory, "model">;
      if (
        parsed &&
        typeof parsed === "object" &&
        ((typeof parsed.day_title === "string" && parsed.day_title.trim().length > 0) ||
          (typeof parsed.day_story === "string" && parsed.day_story.trim().length > 0))
      ) {
        return { ...parsed, model };
      }
    } catch {
      // Try next candidate model
    }
  }
  return null;
}

function defaultCategoryCaption(category: string, filename: string): string {
  switch (category) {
    case "people":
      return `人物日常瞬间 (${filename})`;
    case "food":
      return `餐桌美食打卡 (${filename})`;
    case "document":
      return `重要文档与票据资料 (${filename})`;
    case "screenshot":
      return `屏幕信息截图 (${filename})`;
    default:
      return `生活随手记录 (${filename})`;
  }
}

function buildAutoDayStory(
  dayKey: string,
  dayPhotos: readonly { raw: RawPhotoItem; v3: RawV3Photo }[],
): { title: string; body: string; activities: string[]; moods: string[] } {
  const cats = new Set(dayPhotos.map((p) => p.v3.effective_category));
  const count = dayPhotos.length;
  const activities: string[] = [];
  const moods: string[] = [];
  if (cats.has("people")) {
    activities.push("人物记录");
    moods.push("温馨");
  }
  if (cats.has("food")) {
    activities.push("美食记录");
    moods.push("日常");
  }
  if (cats.has("document")) {
    activities.push("资料留档");
    moods.push("专注");
  }
  if (cats.has("scenery_life")) {
    activities.push("生活随拍");
    moods.push("松弛");
  }
  if (cats.has("screenshot")) {
    activities.push("信息摘录");
  }
  if (activities.length === 0) activities.push("生活片段");
  if (moods.length === 0) moods.push("记录");

  const title = cats.has("document")
    ? `${dayKey.slice(5)} 重要资料留档与日常`
    : cats.has("food") && count <= 2
      ? `${dayKey.slice(5)} 一顿随手记录的餐食`
      : `${dayKey.slice(5)} 生活记录 (${count} 张)`;

  const summaryParts: string[] = [];
  if (cats.has("people")) summaryParts.push("记录了当天的人物日常片段");
  if (cats.has("food")) summaryParts.push("拍下了当天的餐桌美味");
  if (cats.has("document")) summaryParts.push("整理保存了需要留底的重要资料与票据");
  if (cats.has("scenery_life")) summaryParts.push("随手定格了生活细节与风景");
  if (summaryParts.length === 0) summaryParts.push(`当天共拍下 ${count} 张照片`);

  return {
    title,
    body: `${summaryParts.join("，")}，共留下 ${count} 张时光切片。`,
    activities,
    moods,
  };
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function assertBatchBudget(batch: Record<string, unknown>, label: string): void {
  const parsed = v.safeParse(IngestBatchSchema, batch);
  if (!parsed.success) {
    throw new Error(
      `Batch schema validation failed (${label}): ${parsed.issues[0]?.message ?? "invalid"}`,
    );
  }
  const stmts = estimateIngestStatements(parsed.output);
  if (stmts > MAX_ATOMIC_STATEMENTS) {
    throw new Error(
      `Batch statement budget exceeded (${label}): ${stmts} > ${MAX_ATOMIC_STATEMENTS}`,
    );
  }
  const maxParamBytes = estimateMaxIngestParamBytes(parsed.output);
  if (maxParamBytes > MAX_D1_PARAM_BYTES) {
    throw new Error(
      `Batch D1 parameter byte budget exceeded (${label}): ${maxParamBytes} > ${MAX_D1_PARAM_BYTES}`,
    );
  }
}

export function deriveDatasetSnapshotAt(
  photos: readonly Pick<RawPhotoItem, "creationDate">[],
): number {
  let maxTs = 0;
  for (const p of photos) {
    const ts = parseIsoSeconds(p.creationDate);
    if (ts > maxTs) maxTs = ts;
  }
  return maxTs > 0 ? maxTs : 1;
}

/**
 * P2-2: Resolves an explicit, persistent dataset capture timestamp from CLI env or manifest.json.
 * Refuses to silently fall back to max(creationDate) (which cannot represent restores or upgrades
 * of historical photos captured years earlier) or wall-clock Date.now().
 */
export function resolveRequiredManifestSnapshotAt(params: {
  envSnapshotAt?: string | undefined;
  manifestSnapshotAt?: unknown;
  manifestPath: string;
}): number {
  const rawEnv = params.envSnapshotAt?.trim();
  if (rawEnv && rawEnv.length > 0) {
    const parsed = Number(rawEnv);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw new Error(
        `Invalid PICKY_SNAPSHOT_AT value (${rawEnv}): must be a positive Unix timestamp in seconds.`,
      );
    }
    return parsed;
  }
  if (
    typeof params.manifestSnapshotAt === "number" &&
    Number.isFinite(params.manifestSnapshotAt) &&
    params.manifestSnapshotAt > 0
  ) {
    return params.manifestSnapshotAt;
  }
  throw new Error(
    `Missing persistent dataset snapshotAt: set PICKY_SNAPSHOT_AT or add {"snapshotAt": <unix_seconds>} to ${params.manifestPath} so historical exports and restores maintain deterministic ordering without falling back to creationDate or Date.now().`,
  );
}

export function mapDatasetToIngestPlan(input: DatasetInput): MappedDatasetPlan {
  // P1-1 + P1-2: Never stamp wall-clock Date.now() onto static historical dataset exports — neither
  // onto photos.synced_at nor onto AI analysis (triage_at/captioned_at) or triage_decisions
  // (decided_at) — so replaying an older export can NEVER resurrect deleted photos or overwrite
  // newer `document` protection classifications!
  const normalizedLibraryId = input.libraryId?.trim() || undefined;
  const datasetTs = input.snapshotAt ?? input.nowSec ?? deriveDatasetSnapshotAt(input.photos);
  const photoSyncedAt = datasetTs;
  const defaultPolicy: SyncPolicy = input.defaultPolicy ?? "hd_preview";
  const dayPolicies = input.dayPolicies ?? {};
  const contentHashes = input.mediaContentHashes ?? {};
  const faceAssignments = input.facePersonAssignments ?? {};
  const taskAResult = parseTaskACaptions(input.exp4);
  const deepDayStory = parseTaskBStory(input.exp4);

  // Strict bidirectional 1-to-1 integrity validation across photos, v3.photos, and v3.clusters
  const rawByIndex = new Map<number, RawPhotoItem>();
  const seenLocalIds = new Set<string>();
  for (const p of input.photos) {
    if (rawByIndex.has(p.index)) {
      throw new Error(`Duplicate photo index ${p.index} (${p.id})`);
    }
    if (seenLocalIds.has(p.id)) {
      throw new Error(`Duplicate photo local_id ${p.id}`);
    }
    seenLocalIds.add(p.id);
    rawByIndex.set(p.index, p);
  }

  const v3ByIndex = new Map<number, RawV3Photo>();
  const seenV3Ids = new Set<string>();
  for (const vp of input.v3.photos) {
    if (v3ByIndex.has(vp.index)) {
      throw new Error(`Duplicate v3 photo index ${vp.index} (${vp.id})`);
    }
    if (seenV3Ids.has(vp.id)) {
      throw new Error(`Duplicate v3 photo id ${vp.id}`);
    }
    seenV3Ids.add(vp.id);
    v3ByIndex.set(vp.index, vp);
  }

  if (input.photos.length !== input.v3.photos.length) {
    throw new Error(
      `Photo/V3 count mismatch: photos=${input.photos.length} vs v3.photos=${input.v3.photos.length}`,
    );
  }

  for (const raw of input.photos) {
    const v3 = v3ByIndex.get(raw.index);
    if (!v3) {
      throw new Error(`Missing v3 analysis for photo index=${raw.index} id=${raw.id}`);
    }
    if (v3.id !== raw.id) {
      throw new Error(
        `Photo ID mismatch at index=${raw.index}: photos.json=${raw.id} vs v3=${v3.id}`,
      );
    }
    if (v3.day !== raw.day) {
      throw new Error(
        `Photo day mismatch at index=${raw.index} (${raw.id}): photos.json=${raw.day} vs v3=${v3.day}`,
      );
    }
  }

  // P2-1 + P2-3: Normalize clusters so every emitted burst cluster deterministically respects
  // MAX_CLUSTER_MEMBERS (200) and uses collision-free member-derived `stableId` keys (NEVER numeric
  // index math like `cluster_index * 1000 + partIdx` which collides with cluster 1!).
  interface NormalizedV3Cluster extends RawV3Cluster {
    readonly stableId: string;
  }
  const normalizedClusters: NormalizedV3Cluster[] = [];
  const seenClusterIndices = new Set<number>();
  const seenStableClusterIds = new Set<string>();
  const globalAssignedPhotoIndices = new Set<number>();
  const photoIndexToStableClusterId = new Map<number, string>();
  for (const c of input.v3.clusters) {
    if (seenClusterIndices.has(c.cluster_index)) {
      throw new Error(`Duplicate cluster_index ${c.cluster_index}`);
    }
    seenClusterIndices.add(c.cluster_index);
    if (c.photo_indices.length === 0) {
      throw new Error(`Cluster ${c.cluster_index} has empty photo_indices`);
    }
    const indexSet = new Set<number>();
    for (const idx of c.photo_indices) {
      const raw = rawByIndex.get(idx);
      if (!raw) {
        throw new Error(`Cluster ${c.cluster_index} references unknown photo_index=${idx}`);
      }
      if (raw.day !== c.day) {
        throw new Error(
          `Cluster ${c.cluster_index} day=${c.day} mismatches member photo_index=${idx} day=${raw.day}`,
        );
      }
      if (indexSet.has(idx)) {
        throw new Error(`Cluster ${c.cluster_index} has duplicate photo_index=${idx}`);
      }
      if (globalAssignedPhotoIndices.has(idx)) {
        throw new Error(
          `Photo index=${idx} (${raw.id}) assigned to multiple burst clusters (including ${c.cluster_index})`,
        );
      }
      indexSet.add(idx);
      globalAssignedPhotoIndices.add(idx);
    }
    if (!indexSet.has(c.winner_index)) {
      throw new Error(
        `Cluster ${c.cluster_index} winner_index=${c.winner_index} is not in photo_indices`,
      );
    }
    const rankedSet = new Set<number>();
    for (const m of c.members_ranked) {
      if (!indexSet.has(m.photo_index)) {
        throw new Error(
          `Cluster ${c.cluster_index} members_ranked references photo_index=${m.photo_index} not in photo_indices`,
        );
      }
      if (rankedSet.has(m.photo_index)) {
        throw new Error(
          `Cluster ${c.cluster_index} members_ranked has duplicate photo_index=${m.photo_index}`,
        );
      }
      rankedSet.add(m.photo_index);
    }
    if (rankedSet.size !== indexSet.size) {
      throw new Error(
        `Cluster ${c.cluster_index} members_ranked (${rankedSet.size}) does not match photo_indices (${indexSet.size})`,
      );
    }

    const parts =
      c.members_ranked.length <= MAX_CLUSTER_MEMBERS
        ? [c.members_ranked]
        : chunkArray(c.members_ranked, MAX_CLUSTER_MEMBERS);
    for (const partMembers of parts) {
      const partIndices = partMembers.map((m) => m.photo_index);
      const memberLocalIds = partIndices.map((idx) => {
        const raw = rawByIndex.get(idx);
        if (!raw)
          throw new Error(`Cluster ${c.cluster_index} references unknown photo_index=${idx}`);
        return raw.id;
      });
      const stableId = deriveStableClusterId(c.day, memberLocalIds);
      if (seenStableClusterIds.has(stableId)) {
        throw new Error(
          `Duplicate stable cluster ID ${stableId} for cluster_index=${c.cluster_index}`,
        );
      }
      seenStableClusterIds.add(stableId);
      for (const idx of partIndices) {
        photoIndexToStableClusterId.set(idx, stableId);
      }
      const winnerInPart = partIndices.includes(c.winner_index)
        ? c.winner_index
        : (partIndices[0] ?? c.winner_index);
      normalizedClusters.push({
        ...c,
        stableId,
        photo_indices: partIndices,
        winner_index: winnerInPart,
        winner_confidence: winnerInPart === c.winner_index ? c.winner_confidence : null,
        members_ranked: partMembers,
      });
    }
  }

  // Evaluate burst cluster keep recommendations from one authoritative rule keyed by unique stableId.
  const recommendedKeepPhotoIds = new Set<string>();
  const clusterRecommendations = new Map<string, Set<number>>();
  for (const c of normalizedClusters) {
    const keepIndices = new Set<number>();
    const distinctMulti = c.distinct_multi ?? 0;
    for (let rankIdx = 0; rankIdx < c.members_ranked.length; rankIdx += 1) {
      const m = c.members_ranked[rankIdx];
      if (!m) continue;
      const v3 = v3ByIndex.get(m.photo_index);
      if (!v3) continue;
      const isProtected = Boolean(v3.protected) || v3.action === "keep_protected";
      if (v3.action === "delete_high" && !isProtected) {
        continue;
      }
      const isWinner = m.photo_index === c.winner_index;
      const isMultiCandidate = distinctMulti >= 0.45 && rankIdx < 2 && v3.action !== "delete_high";
      if (isWinner || isProtected || v3.action === "keep" || isMultiCandidate) {
        keepIndices.add(m.photo_index);
        recommendedKeepPhotoIds.add(v3.id);
      }
    }
    clusterRecommendations.set(c.stableId, keepIndices);
  }

  const mediaUploads: MediaUploadSpec[] = [];
  const photosPayload: Record<string, unknown>[] = [];
  const visionPayload: Record<string, unknown>[] = [];
  const aiPayload: Record<string, unknown>[] = [];
  const facesPayload: Record<string, unknown>[] = [];
  const decisionsPayload: Record<string, unknown>[] = [];

  const photosByDay = new Map<string, Array<{ raw: RawPhotoItem; v3: RawV3Photo }>>();
  const usedFaceIds = new Set<number>();
  const personPhotoSets = new Map<number, Set<string>>([
    [1, new Set()],
    [2, new Set()],
    [3, new Set()],
  ]);
  const personCoverFace = new Map<number, number>();

  const sortedPhotos = [...input.photos].sort((a, b) => a.id.localeCompare(b.id));

  for (const raw of sortedPhotos) {
    const v3 = v3ByIndex.get(raw.index);
    if (!v3) continue;

    const list = photosByDay.get(raw.day) ?? [];
    list.push({ raw, v3 });
    photosByDay.set(raw.day, list);

    const policy = dayPolicies[raw.day] ?? defaultPolicy;
    const hash = hashLocalId(raw.id);

    const thumbRel = raw.thumb512Path;
    const previewRel = raw.thumb1024Path;
    const thumbHash = thumbRel ? contentHashes[thumbRel] : undefined;
    const previewHash = previewRel ? contentHashes[previewRel] : undefined;
    const thumbNonce = (thumbRel ? input.keyNonces?.[thumbRel] : undefined) ?? input.publishNonce;
    const previewNonce =
      (previewRel ? input.keyNonces?.[previewRel] : undefined) ?? input.publishNonce;

    const thumbKey =
      policy !== "none" && thumbRel
        ? `thumbs/512/${hash}${thumbHash ? `-${thumbHash}` : ""}${thumbNonce ? `-${thumbNonce}` : ""}.jpg`
        : null;
    const previewKey =
      policy === "hd_preview" && previewRel
        ? `previews/1024/${hash}${previewHash ? `-${previewHash}` : ""}${previewNonce ? `-${previewNonce}` : ""}.jpg`
        : null;

    const effectiveTier: SyncPolicy =
      policy === "none" ? "none" : previewKey ? "hd_preview" : thumbKey ? "thumb_only" : "none";

    if (thumbKey && thumbRel) {
      mediaUploads.push({
        key: thumbKey,
        localRelativePath: thumbRel,
        contentType: "image/jpeg",
      });
    }
    if (previewKey && previewRel) {
      mediaUploads.push({
        key: previewKey,
        localRelativePath: previewRel,
        contentType: "image/jpeg",
      });
    }

    const creationTs = parseIsoSeconds(raw.creationDate);
    const isProtected = Boolean(v3.protected) || v3.action === "keep_protected";
    const stableClusterId = photoIndexToStableClusterId.get(raw.index) ?? null;

    const hasExplicitFavorite = typeof raw.isFavorite === "boolean";
    const hasExplicitAdjustments = typeof raw.hasAdjustments === "boolean";
    photosPayload.push({
      local_id: raw.id,
      asset_hash: hash,
      filename: raw.filename,
      uti: detectUti(raw.filename),
      orig_bytes: raw.origBytes ?? null,
      creation_ts: creationTs,
      capture_tz_offset: 28800,
      day_key: raw.day,
      month_day: raw.day.slice(5),
      pixel_width: Math.max(1, raw.pixelWidth),
      pixel_height: Math.max(1, raw.pixelHeight),
      is_live_photo: raw.isLivePhoto ? 1 : 0,
      is_screenshot: raw.isScreenshot ? 1 : 0,
      ...(hasExplicitFavorite ? { is_favorite: raw.isFavorite ? 1 : 0 } : {}),
      ...(hasExplicitAdjustments ? { adjustments_state: raw.hasAdjustments ? 1 : 0 } : {}),
      burst_id: stableClusterId,
      ...(isProtected || raw.isFavorite === true || raw.hasAdjustments === true
        ? { can_delete: 0 }
        : hasExplicitFavorite && hasExplicitAdjustments
          ? { can_delete: 1 }
          : {}),
      lat: raw.lat ?? null,
      lng: raw.lng ?? null,
      geo_cell_key: null,
      place_label: raw.placeLabel ?? null,
      cloud_sync_tier: effectiveTier,
      r2_thumb_key: thumbKey,
      r2_preview_key: previewKey,
      asset_status: "active",
      synced_at: photoSyncedAt,
    });

    visionPayload.push({
      photo_id: raw.id,
      vision_version: 1,
      aesthetics_score: raw.aestheticsScore ?? null,
      is_utility: raw.isUtility ? 1 : 0,
      laplacian_512: raw.laplacian512 ?? null,
      face_count: raw.faceCount ?? raw.faces?.length ?? 0,
      max_face_quality: raw.maxFaceQuality ?? null,
      top_labels_json: v3.vision?.topLabels ? JSON.stringify(v3.vision.topLabels) : null,
      ocr_text: raw.ocrText ?? null,
      computed_at: datasetTs,
    });

    const captionInfo = taskAResult?.captions.get(raw.index);
    const hasModelDesc = Boolean(captionInfo?.desc);
    const captionZh = hasModelDesc
      ? (captionInfo?.desc ?? "")
      : defaultCategoryCaption(v3.effective_category, raw.filename);
    const tags = captionInfo?.tags.length
      ? captionInfo.tags
      : [
          v3.effective_category === "people"
            ? "人物"
            : v3.effective_category === "food"
              ? "美食"
              : v3.effective_category === "document"
                ? "文档"
                : "日常",
        ];

    aiPayload.push({
      photo_id: raw.id,
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: v3.effective_category,
      category_probs_json: JSON.stringify(v3.category_probs),
      blur_prob: v3.stage1.blur,
      pflaw_prob: v3.stage1.pflaw ?? null,
      qual_score: v3.stage1.qual_score,
      triage_at: datasetTs,
      caption_zh: captionZh,
      scene_tags_json: JSON.stringify(tags),
      caption_model: hasModelDesc && taskAResult ? taskAResult.model : "rule-fallback",
      captioned_at: datasetTs,
    });

    const faces = raw.faces ?? [];
    for (let fIdx = 0; fIdx < faces.length; fIdx += 1) {
      const f = faces[fIdx];
      if (!f) continue;
      const faceId = deriveStableFaceId(raw.id, fIdx, usedFaceIds);
      const assignedPerson = faceAssignments[`${raw.id}:${fIdx}`] ?? null;
      if (assignedPerson !== null) {
        const set = personPhotoSets.get(assignedPerson) ?? new Set<string>();
        set.add(raw.id);
        personPhotoSets.set(assignedPerson, set);
        if (!personCoverFace.has(assignedPerson)) {
          personCoverFace.set(assignedPerson, faceId);
        }
      }
      facesPayload.push({
        id: faceId,
        photo_id: raw.id,
        person_id: assignedPerson,
        bbox_x: f.x,
        bbox_y: f.y,
        bbox_w: f.w,
        bbox_h: f.h,
        capture_quality: f.captureQuality ?? null,
      });
    }

    let decision: string;
    if (isProtected) {
      decision = "protected";
    } else if (recommendedKeepPhotoIds.has(raw.id)) {
      decision = "keep";
    } else if (v3.action === "delete_high") {
      decision = "stage_delete";
    } else if (v3.action === "keep") {
      decision = "keep";
    } else {
      decision = "pending";
    }

    decisionsPayload.push({
      photo_id: raw.id,
      decision,
      decided_by: "ai",
      source_quiz_id: stableClusterId,
      decided_at: datasetTs,
    });
  }

  const peopleBasePayload = [
    {
      id: 1,
      role_hint: "孩子",
      display_name: null,
      external_alias: "孩子",
      relationship: "child",
      cover_face_id: null,
      photo_count: personPhotoSets.get(1)?.size ?? 0,
      source: "role_placeholder",
      created_at: datasetTs,
    },
    {
      id: 2,
      role_hint: "家人",
      display_name: null,
      external_alias: "家人",
      relationship: "partner",
      cover_face_id: null,
      photo_count: personPhotoSets.get(2)?.size ?? 0,
      source: "role_placeholder",
      created_at: datasetTs,
    },
    {
      id: 3,
      role_hint: "长辈",
      display_name: null,
      external_alias: "长辈",
      relationship: "family",
      cover_face_id: null,
      photo_count: personPhotoSets.get(3)?.size ?? 0,
      source: "role_placeholder",
      created_at: datasetTs,
    },
  ];

  const peopleCoverUpdates = peopleBasePayload
    .filter((p) => personCoverFace.has(p.id))
    .map((p) => ({ ...p, cover_face_id: personCoverFace.get(p.id) ?? null }));

  const daysPayload: Record<string, unknown>[] = [];
  interface MappedScene {
    readonly id: string;
    readonly day_key: string;
    readonly seq_index: number;
    readonly start_ts: number;
    readonly end_ts: number;
    readonly place_label: string | null;
    readonly scene_title: string;
    readonly story_snippet: string;
    readonly decision_tip: string;
    readonly cover_photo_id: string | null;
    readonly photo_count: number;
    readonly photo_ids: string[];
  }
  const scenesPayload: MappedScene[] = [];
  const activeSceneIdsByDay: Record<string, string[]> = {};
  const activeClusterIdsByDay: Record<string, string[]> = {};
  const photoToSceneId = new Map<string, string>();

  const sortedDays = Array.from(photosByDay.keys()).sort();
  for (const dayKey of sortedDays) {
    activeSceneIdsByDay[dayKey] = [];
    activeClusterIdsByDay[dayKey] = [];
    const items = (photosByDay.get(dayKey) ?? []).sort(
      (a, b) => parseIsoSeconds(a.raw.creationDate) - parseIsoSeconds(b.raw.creationDate),
    );
    const policy = dayPolicies[dayKey] ?? defaultPolicy;
    const dayClusters = normalizedClusters.filter((c) => c.day === dayKey);
    const pendingCleanup = items.filter(
      (p) => p.v3.action === "review" || p.v3.action === "review_cleanup",
    ).length;

    const highlights = [...items]
      .sort((a, b) => b.v3.stage1.qual_score - a.v3.stage1.qual_score)
      .slice(0, 3)
      .map((p) => p.raw.id);

    const firstExplicitPlace = items.find((p) => p.raw.placeLabel)?.raw.placeLabel ?? null;
    const isDeepDay = dayKey === "2026-11-28" && deepDayStory !== null;

    if (isDeepDay && deepDayStory) {
      daysPayload.push({
        day_key: dayKey,
        month_day: dayKey.slice(5),
        photo_count: items.length,
        pending_quiz_count: dayClusters.length + pendingCleanup,
        sync_policy: policy,
        place_summary: firstExplicitPlace,
        cities_json: null,
        story_title: normalizeRolePlaceholders(deepDayStory.day_title ?? "午间亲子时光"),
        story_body: normalizeRolePlaceholders(deepDayStory.day_story ?? ""),
        key_activities_json: JSON.stringify(["亲子午餐", "餐厅合影", "互动陪伴"]),
        mood_tags_json: JSON.stringify(["温馨", "亲子"]),
        highlight_ids_json: JSON.stringify(highlights),
        story_model: deepDayStory.model,
        story_tier: "deep",
        story_generated_at: datasetTs,
        triage_status: "unstarted",
      });

      const deepScenes = deepDayStory.scenes ?? [];
      let nextSeqIdx = 0;
      for (let sIdx = 0; sIdx < deepScenes.length; sIdx += 1) {
        const sc = deepScenes[sIdx];
        if (!sc) continue;
        const seenPhotoIds = new Set<string>();
        const dedupedPhotos: Array<{ id: string; ts: number }> = [];
        for (const tag of sc.photo_ids ?? []) {
          const m = /^P(\d+)$/i.exec(tag);
          if (!m?.[1]) continue;
          const rawPhoto = rawByIndex.get(Number(m[1]));
          if (!rawPhoto || rawPhoto.day !== dayKey || seenPhotoIds.has(rawPhoto.id)) continue;
          seenPhotoIds.add(rawPhoto.id);
          dedupedPhotos.push({
            id: rawPhoto.id,
            ts: parseIsoSeconds(rawPhoto.creationDate),
          });
        }
        if (dedupedPhotos.length === 0) continue;
        const chunks: Array<Array<{ id: string; ts: number }>> = [];
        let curChunk: Array<{ id: string; ts: number }> = [];
        let curChunkBytes = 256;
        for (const entry of dedupedPhotos) {
          const entryBytes = encodedPhotoIdBytes(entry.id);
          if (
            curChunk.length > 0 &&
            (curChunk.length >= MAX_SCENE_MEMBERS ||
              curChunkBytes + entryBytes > MAX_SINGLE_SCENE_PARAM_BYTES)
          ) {
            chunks.push(curChunk);
            curChunk = [];
            curChunkBytes = 256;
          }
          curChunk.push(entry);
          curChunkBytes += entryBytes;
        }
        if (curChunk.length > 0) chunks.push(curChunk);
        for (const chunk of chunks) {
          const seqIndex = nextSeqIdx;
          nextSeqIdx += 1;
          const sceneId = deriveSceneId(dayKey, seqIndex, normalizedLibraryId);
          const photoIds = chunk.map((item) => item.id);
          const timestamps = chunk.map((item) => item.ts);
          for (const pid of photoIds) photoToSceneId.set(pid, sceneId);
          activeSceneIdsByDay[dayKey]?.push(sceneId);
          scenesPayload.push({
            id: sceneId,
            day_key: dayKey,
            seq_index: seqIndex,
            start_ts: Math.min(...timestamps),
            end_ts: Math.max(...timestamps),
            place_label: firstExplicitPlace,
            scene_title: normalizeRolePlaceholders(sc.title ?? `场景 ${seqIndex + 1}`),
            story_snippet: normalizeRolePlaceholders(sc.summary ?? ""),
            decision_tip: normalizeRolePlaceholders(sc.decision_tip ?? ""),
            cover_photo_id: photoIds[0] ?? null,
            photo_count: photoIds.length,
            photo_ids: photoIds,
          });
        }
      }
    } else {
      const autoStory = buildAutoDayStory(dayKey, items);
      daysPayload.push({
        day_key: dayKey,
        month_day: dayKey.slice(5),
        photo_count: items.length,
        pending_quiz_count: dayClusters.length + pendingCleanup,
        sync_policy: policy,
        place_summary: firstExplicitPlace,
        cities_json: null,
        story_title: autoStory.title,
        story_body: autoStory.body,
        key_activities_json: JSON.stringify(autoStory.activities),
        mood_tags_json: JSON.stringify(autoStory.moods),
        highlight_ids_json: JSON.stringify(highlights),
        story_model: "rule-fallback",
        story_tier: "standard",
        story_generated_at: datasetTs,
        triage_status: "unstarted",
      });

      const groups: Array<Array<{ raw: RawPhotoItem; v3: RawV3Photo }>> = [];
      let lastGroupBytes = 256;
      for (const item of items) {
        const ts = parseIsoSeconds(item.raw.creationDate);
        const lastGroup = groups[groups.length - 1];
        const prevItem = lastGroup?.[lastGroup.length - 1];
        const itemIdBytes = encodedPhotoIdBytes(item.raw.id);
        if (
          !lastGroup ||
          !prevItem ||
          ts - parseIsoSeconds(prevItem.raw.creationDate) > 1800 ||
          lastGroup.length >= MAX_SCENE_MEMBERS ||
          lastGroupBytes + itemIdBytes > MAX_SINGLE_SCENE_PARAM_BYTES
        ) {
          groups.push([item]);
          lastGroupBytes = 256 + itemIdBytes;
        } else {
          lastGroup.push(item);
          lastGroupBytes += itemIdBytes;
        }
      }

      for (let sIdx = 0; sIdx < groups.length; sIdx += 1) {
        const grp = groups[sIdx] ?? [];
        if (grp.length === 0) continue;
        const sceneId = deriveSceneId(dayKey, sIdx, normalizedLibraryId);
        const photoIds = grp.map((g) => g.raw.id);
        for (const pid of photoIds) photoToSceneId.set(pid, sceneId);
        const timestamps = grp.map((g) => parseIsoSeconds(g.raw.creationDate));
        const leadCat = grp[0]?.v3.effective_category ?? "scenery_life";
        const sceneTitle =
          leadCat === "people"
            ? "人物日常片段"
            : leadCat === "food"
              ? "餐桌美食打卡"
              : leadCat === "document"
                ? "文档与票据留档"
                : leadCat === "screenshot"
                  ? "屏幕截图记录"
                  : "随拍场景";
        activeSceneIdsByDay[dayKey]?.push(sceneId);
        scenesPayload.push({
          id: sceneId,
          day_key: dayKey,
          seq_index: sIdx,
          start_ts: Math.min(...timestamps),
          end_ts: Math.max(...timestamps),
          place_label: grp.find((g) => g.raw.placeLabel)?.raw.placeLabel ?? null,
          scene_title: sceneTitle,
          story_snippet: `${sceneTitle}，包含 ${grp.length} 张照片。`,
          decision_tip:
            leadCat === "document"
              ? "已识别为文档/票据类照片，默认开启保护锁定。"
              : leadCat === "food"
                ? "美食打卡照可按需挑出构图最佳的一张。"
                : "连拍支持保留单张或多张。",
          cover_photo_id: photoIds[0] ?? null,
          photo_count: photoIds.length,
          photo_ids: photoIds,
        });
      }
    }
  }

  interface MappedCluster {
    readonly id: string;
    readonly day_key: string;
    readonly scene_id: string | null;
    readonly kind: string;
    readonly start_ts: number;
    readonly span_sec: number;
    readonly photo_count: number;
    readonly distinct_multi: number | null;
    readonly recommended_keep_count: number;
    readonly winner_photo_id: string | null;
    readonly winner_confidence: number | null;
    readonly stage2_model: string;
    readonly cluster_status: "pending";
    readonly updated_at: number;
    readonly members: Record<string, unknown>[];
  }
  const clustersPayload: MappedCluster[] = [];
  for (const c of normalizedClusters) {
    const memberPhotos = c.photo_indices
      .map((idx) => rawByIndex.get(idx))
      .filter((p): p is RawPhotoItem => Boolean(p));
    const winner = rawByIndex.get(c.winner_index);
    const stableId = c.stableId;
    if (!stableId || !winner || memberPhotos.length === 0) continue;

    activeClusterIdsByDay[c.day]?.push(stableId);
    const startTs = Math.min(...memberPhotos.map((p) => parseIsoSeconds(p.creationDate)));
    const sceneId = memberPhotos[0] ? (photoToSceneId.get(memberPhotos[0].id) ?? null) : null;
    const keepSet = clusterRecommendations.get(c.stableId) ?? new Set<number>();

    const members = c.members_ranked.map((m, rankIdx) => {
      const raw = rawByIndex.get(m.photo_index);
      if (!raw) {
        throw new Error(`Cluster ${c.cluster_index} missing photo_index=${m.photo_index}`);
      }
      return {
        photo_id: raw.id,
        rank_order: rankIdx + 1,
        choice_prob: m.choice_prob ?? null,
        rank_score: m.rank_score ?? null,
        sharp_score: m.sharp_score ?? null,
        expr_score: m.expr_score ?? null,
        redundant_prob: m.redundant_prob ?? null,
        recommended_keep: keepSet.has(m.photo_index) ? 1 : 0,
      };
    });

    clustersPayload.push({
      id: stableId,
      day_key: c.day,
      scene_id: sceneId,
      kind: c.is_people ? "people_burst" : "scene_burst",
      start_ts: startTs,
      span_sec: c.span_sec,
      photo_count: memberPhotos.length,
      distinct_multi: c.distinct_multi ?? null,
      recommended_keep_count: keepSet.size,
      winner_photo_id: winner.id,
      winner_confidence: c.winner_confidence ?? null,
      stage2_model: "gemini-decision-2",
      cluster_status: "pending",
      updated_at: datasetTs,
      members,
    });
  }

  // Pack FK-ordered atomic batches strictly under TARGET_STATEMENTS_PER_BATCH (<= 500):
  const batches: Record<string, unknown>[] = [];
  const pushBatch = (batch: Record<string, unknown>, label: string) => {
    const tagged = {
      snapshot_at: datasetTs,
      ...(normalizedLibraryId ? { library_id: normalizedLibraryId } : {}),
      ...batch,
    };
    assertBatchBudget(tagged, label);
    batches.push(tagged);
  };

  // 1) Base people (without cover_face_id) + days
  const dayChunks = chunkArray(daysPayload, DAY_BATCH_SIZE);
  for (let i = 0; i < Math.max(1, dayChunks.length); i += 1) {
    pushBatch(
      {
        ...(i === 0 ? { people: peopleBasePayload } : {}),
        days: dayChunks[i] ?? [],
      },
      `base-days-${i}`,
    );
  }

  // 2) Photos + vision + AI + triage_decisions packed dynamically by actual SQL statement budget
  let curPhotos: Record<string, unknown>[] = [];
  let curVision: Record<string, unknown>[] = [];
  let curAi: Record<string, unknown>[] = [];
  let curDecisions: Record<string, unknown>[] = [];
  let curPhotoCost = 0;
  const flushPhotos = () => {
    if (curPhotos.length === 0) return;
    pushBatch(
      {
        ...(normalizedLibraryId ? { library_id: normalizedLibraryId } : {}),
        photos: curPhotos,
        photo_vision_signals: curVision,
        photo_ai_analysis: curAi,
        triage_decisions: curDecisions,
      },
      `photos-${batches.length}`,
    );
    curPhotos = [];
    curVision = [];
    curAi = [];
    curDecisions = [];
    curPhotoCost = 0;
  };
  for (let i = 0; i < photosPayload.length; i += 1) {
    const p = photosPayload[i];
    if (!p) continue;
    const hasThumb = p.r2_thumb_key !== null;
    const hasPreview = p.r2_preview_key !== null;
    // Exact statement cost per photo tuple: 3 (photo) + hasThumb + hasPreview + 1 (vision) + 1 (ai) + 1 (decision) + 1 (dirty)
    const itemCost = 7 + (hasThumb ? 1 : 0) + (hasPreview ? 1 : 0);
    if (
      curPhotos.length > 0 &&
      (curPhotos.length >= PHOTO_BATCH_SIZE ||
        curPhotoCost + itemCost > TARGET_STATEMENTS_PER_BATCH)
    ) {
      flushPhotos();
    }
    curPhotos.push(p);
    const vItem = visionPayload[i];
    const aiItem = aiPayload[i];
    const dItem = decisionsPayload[i];
    if (vItem) curVision.push(vItem);
    if (aiItem) curAi.push(aiItem);
    if (dItem) curDecisions.push(dItem);
    curPhotoCost += itemCost;
  }
  flushPhotos();

  // 3) Faces (chunked cleanly) + people cover_face_id links
  const activeFaceIdsByPhoto: Record<string, number[]> = {};
  for (const photo of sortedPhotos) activeFaceIdsByPhoto[photo.id] = [];
  for (const face of facesPayload) {
    const pid = String(face.photo_id);
    const list = activeFaceIdsByPhoto[pid] ?? [];
    list.push(Number(face.id));
    activeFaceIdsByPhoto[pid] = list;
  }
  const faceChunks = chunkArray(facesPayload, FACE_BATCH_SIZE);
  for (let i = 0; i < faceChunks.length; i += 1) {
    const isLastFaceChunk = i === faceChunks.length - 1;
    pushBatch(
      {
        photo_faces: faceChunks[i] ?? [],
        ...(isLastFaceChunk && peopleCoverUpdates.length > 0 ? { people: peopleCoverUpdates } : {}),
      },
      `faces-${i}`,
    );
  }
  if (faceChunks.length === 0 && peopleCoverUpdates.length > 0) {
    pushBatch({ people: peopleCoverUpdates }, "people-covers");
  }

  // Reconcile vanished faces per photo AFTER all face chunks exist (handles >120 faces per photo cleanly!)
  const photoIdsToReconcile = Object.keys(activeFaceIdsByPhoto);
  for (const pidSlice of chunkArray(photoIdsToReconcile, 180)) {
    const faceMap: Record<string, number[]> = {};
    for (const pid of pidSlice) {
      faceMap[pid] = activeFaceIdsByPhoto[pid] ?? [];
    }
    pushBatch(
      { reconcile: { active_face_ids_by_photo: faceMap } },
      `reconcile-faces-${batches.length}`,
    );
  }

  // 4) Scenes packed dynamically — each scene (up to MAX_SCENE_MEMBERS=5,000 & MAX_SINGLE_SCENE_PARAM_BYTES)
  //    writes ALL members in ONE atomic single-request bulk json_each replace (4 SQL statements per scene),
  //    splitting across batches BEFORE exceeding either SQL statement count OR D1's single-parameter byte limit!
  let curScenes: MappedScene[] = [];
  let curSceneCost = 0;
  let curSceneParamBytes = 16;
  const flushScenes = () => {
    if (curScenes.length === 0) return;
    pushBatch({ scenes: curScenes }, `scenes-${batches.length}`);
    curScenes = [];
    curSceneCost = 0;
    curSceneParamBytes = 16;
  };
  for (const sc of scenesPayload) {
    const pieceCost = 4;
    const scBytes =
      Buffer.byteLength(JSON.stringify({ id: sc.id, day: sc.day_key, req: sc.photo_ids }), "utf8") +
      2;
    if (
      curScenes.length > 0 &&
      (curSceneCost + pieceCost > TARGET_STATEMENTS_PER_BATCH ||
        curSceneParamBytes + scBytes > MAX_SCENE_BATCH_PARAM_BYTES)
    ) {
      flushScenes();
    }
    curScenes.push(sc);
    curSceneCost += pieceCost;
    curSceneParamBytes += scBytes;
  }
  flushScenes();

  // 5) Burst clusters packed dynamically by actual SQL statement cost
  let curClusters: Record<string, unknown>[] = [];
  let curClusterCost = 0;
  const flushClusters = () => {
    if (curClusters.length === 0) return;
    pushBatch({ burst_clusters: curClusters }, `clusters-${batches.length}`);
    curClusters = [];
    curClusterCost = 0;
  };
  for (const cl of clustersPayload) {
    const memberChunks =
      cl.members.length > CLUSTER_MEMBERS_CHUNK
        ? chunkArray(cl.members, CLUSTER_MEMBERS_CHUNK)
        : [cl.members];
    for (let cIdx = 0; cIdx < memberChunks.length; cIdx += 1) {
      const partMembers = memberChunks[cIdx] ?? [];
      const mode = cIdx === 0 ? "replace" : "append";
      const piece: Record<string, unknown> = {
        ...cl,
        members: partMembers,
        members_mode: mode,
        ...(memberChunks.length > 1
          ? { required_photo_ids: cl.members.map((m) => m.photo_id) }
          : {}),
      };
      const pieceCost = 2 + partMembers.length;
      if (curClusters.length > 0 && curClusterCost + pieceCost > TARGET_STATEMENTS_PER_BATCH) {
        flushClusters();
      }
      curClusters.push(piece);
      curClusterCost += pieceCost;
    }
  }
  flushClusters();

  // 6) Final day-level snapshot reconciliation batch (prunes vanished scenes & clusters per synced day)
  if (sortedDays.length > 0) {
    for (const daySlice of chunkArray(sortedDays, 40)) {
      const sceneMap: Record<string, string[]> = {};
      const clusterMap: Record<string, string[]> = {};
      for (const dk of daySlice) {
        sceneMap[dk] = activeSceneIdsByDay[dk] ?? [];
        clusterMap[dk] = activeClusterIdsByDay[dk] ?? [];
      }
      pushBatch(
        {
          reconcile: {
            active_scene_ids_by_day: sceneMap,
            active_cluster_ids_by_day: clusterMap,
          },
        },
        `reconcile-${daySlice[0]}`,
      );
    }
  }

  if (input.deviceId && batches.length > 0) {
    const lastBatch = batches[batches.length - 1];
    if (lastBatch) {
      lastBatch.device_id = input.deviceId;
      assertBatchBudget(lastBatch, "final-with-device");
    }
  }

  return {
    mediaUploads,
    batches,
  };
}
