import { tokenizeForFts } from "./fts.ts";
import { type PersonAliasRecord, renderPeoplePlaceholders } from "./people-render.ts";

interface PersonRow {
  id: number;
  role_hint: string | null;
  display_name: string | null;
  external_alias: string | null;
}

interface PhotoFtsSourceRow {
  local_id: string;
  day_key: string;
  asset_status: string;
  place_label: string | null;
  caption_zh: string | null;
  scene_tags_json: string | null;
  ocr_text: string | null;
  story_title: string | null;
  story_body: string | null;
  day_place_summary: string | null;
}

interface FacePersonRow {
  photo_id: string;
  person_id: number;
}

interface SceneFtsRow {
  photo_id: string;
  scene_title: string | null;
  story_snippet: string | null;
  place_label: string | null;
}

interface DirtyRow {
  photo_id: string;
  mutation_id: string;
}

export interface FtsDrainResult {
  readonly indexed: number;
  readonly remaining: number;
}

function parseJsonStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function extractPlaceholderIds(text: string): number[] {
  const ids: number[] = [];
  const re = /\{\{p:(\d+)\}\}/g;
  for (const match of text.matchAll(re)) {
    const id = Number(match[1]);
    if (Number.isSafeInteger(id) && id > 0) {
      ids.push(id);
    }
  }
  return ids;
}

export const FTS_DRAIN_SLICE_SIZE = 40;

/**
 * Drains `fts_dirty_photos` into BOTH `memory_fts` (full album index) and `memory_fts_external`
 * (privacy-safe external Day-Memory index that excludes private `display_name`) using ABA-free
 * UUID `mutation_id` CAS inside atomic `db.batch()` slices.
 */
export async function drainDirtyMemoryFts(db: D1Database, maxPasses = 20): Promise<FtsDrainResult> {
  let totalIndexed = 0;
  // <= 40 photos -> at most 200 statements (2 DELETE + 2 INSERT + 1 CAS clear) in ONE db.batch().
  const SLICE_SIZE = FTS_DRAIN_SLICE_SIZE;

  for (let pass = 0; pass < maxPasses; pass += 1) {
    const dirtyRes = await db
      .prepare("SELECT photo_id, mutation_id FROM fts_dirty_photos ORDER BY updated_at ASC LIMIT ?")
      .bind(SLICE_SIZE)
      .all<DirtyRow>();

    if (dirtyRes.results.length === 0) {
      return { indexed: totalIndexed, remaining: 0 };
    }

    const slice = dirtyRes.results;
    const sliceIdsJson = JSON.stringify(slice.map((r) => r.photo_id));

    // Read people INSIDE each slice AFTER dirtyRes so people renames obey the exact same CAS
    // ordering as photos/faces/scenes.
    const [peopleRes, photosRes, facesRes, scenesRes] = await Promise.all([
      db.prepare("SELECT id, role_hint, display_name, external_alias FROM people").all<PersonRow>(),
      db
        .prepare(
          `SELECT
             p.local_id,
             p.day_key,
             p.asset_status,
             p.place_label,
             ai.caption_zh,
             ai.scene_tags_json,
             vs.ocr_text,
             d.story_title,
             d.story_body,
             d.place_summary AS day_place_summary
           FROM photos p
           LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
           LEFT JOIN photo_vision_signals vs ON vs.photo_id = p.local_id
           LEFT JOIN days d ON d.day_key = p.day_key
           WHERE p.local_id IN (SELECT value FROM json_each(?))`,
        )
        .bind(sliceIdsJson)
        .all<PhotoFtsSourceRow>(),
      db
        .prepare(
          `SELECT photo_id, person_id FROM photo_faces
           WHERE photo_id IN (SELECT value FROM json_each(?)) AND person_id IS NOT NULL`,
        )
        .bind(sliceIdsJson)
        .all<FacePersonRow>(),
      db
        .prepare(
          `SELECT sp.photo_id, s.scene_title, s.story_snippet, s.place_label
           FROM scene_photos sp
           JOIN scenes s ON s.id = sp.scene_id
           JOIN photos p ON p.local_id = sp.photo_id
           WHERE sp.photo_id IN (SELECT value FROM json_each(?))
             AND p.day_key = s.day_key`,
        )
        .bind(sliceIdsJson)
        .all<SceneFtsRow>(),
    ]);

    const personById = new Map<number, PersonAliasRecord>();
    for (const p of peopleRes.results) {
      personById.set(p.id, {
        id: p.id,
        roleHint: p.role_hint,
        displayName: p.display_name,
        externalAlias: p.external_alias,
      });
    }

    const photoById = new Map<string, PhotoFtsSourceRow>();
    for (const row of photosRes.results) {
      photoById.set(row.local_id, row);
    }

    const facePeopleByPhoto = new Map<string, Set<number>>();
    for (const face of facesRes.results) {
      let set = facePeopleByPhoto.get(face.photo_id);
      if (!set) {
        set = new Set<number>();
        facePeopleByPhoto.set(face.photo_id, set);
      }
      set.add(face.person_id);
    }

    const scenesByPhoto = new Map<string, SceneFtsRow[]>();
    for (const sc of scenesRes.results) {
      const list = scenesByPhoto.get(sc.photo_id) ?? [];
      list.push(sc);
      scenesByPhoto.set(sc.photo_id, list);
    }

    const statements: D1PreparedStatement[] = [];
    const activeFlags: boolean[] = [];

    for (const item of slice) {
      const id = item.photo_id;
      const expectedMut = item.mutation_id;

      statements.push(
        db
          .prepare(
            `DELETE FROM memory_fts
             WHERE photo_id = ?
               AND EXISTS (SELECT 1 FROM fts_dirty_photos WHERE photo_id = ? AND mutation_id = ?)`,
          )
          .bind(id, id, expectedMut),
        db
          .prepare(
            `DELETE FROM memory_fts_external
             WHERE photo_id = ?
               AND EXISTS (SELECT 1 FROM fts_dirty_photos WHERE photo_id = ? AND mutation_id = ?)`,
          )
          .bind(id, id, expectedMut),
      );

      const row = photoById.get(id);
      const isIndexable = row !== undefined && row.asset_status !== "deleted";
      activeFlags.push(isIndexable);

      if (isIndexable) {
        const linkedScenes = scenesByPhoto.get(id) ?? [];
        const rawSceneTexts = linkedScenes
          .flatMap((s) => [s.scene_title ?? "", s.story_snippet ?? ""])
          .filter(Boolean)
          .join(" ");
        const rawScenePlaces = linkedScenes
          .map((s) => s.place_label ?? "")
          .filter(Boolean)
          .join(" ");

        const rawStory = [row.story_title ?? "", row.story_body ?? "", rawSceneTexts]
          .filter(Boolean)
          .join(" ");
        const rawCaption = row.caption_zh ?? "";
        const rawTags = parseJsonStringArray(row.scene_tags_json).join(" ");

        const personIds = new Set<number>(facePeopleByPhoto.get(id) ?? []);
        for (const pid of extractPlaceholderIds(`${rawCaption} ${rawTags} ${rawStory}`)) {
          personIds.add(pid);
        }

        const displayNames: string[] = [];
        const externalNames: string[] = [];
        for (const pid of personIds) {
          const person = personById.get(pid);
          if (!person) continue;
          if (person.displayName) displayNames.push(person.displayName);
          if (person.externalAlias) {
            displayNames.push(person.externalAlias);
            externalNames.push(person.externalAlias);
          }
          if (person.roleHint) {
            displayNames.push(person.roleHint);
            externalNames.push(person.roleHint);
          }
        }

        const placeTok = tokenizeForFts(
          [row.place_label ?? "", row.day_place_summary ?? "", rawScenePlaces]
            .filter(Boolean)
            .join(" "),
        );
        const ocrTok = tokenizeForFts(row.ocr_text);

        const renderedCaptionDisp = renderPeoplePlaceholders(rawCaption, personById, "display");
        const renderedTagsDisp = renderPeoplePlaceholders(rawTags, personById, "display");
        const renderedStoryDisp = renderPeoplePlaceholders(rawStory, personById, "display");

        const renderedCaptionExt = renderPeoplePlaceholders(rawCaption, personById, "external");
        const renderedTagsExt = renderPeoplePlaceholders(rawTags, personById, "external");
        const renderedStoryExt = renderPeoplePlaceholders(rawStory, personById, "external");

        statements.push(
          db
            .prepare(
              `INSERT INTO memory_fts (photo_id, day_key, place_label, people_names, caption_zh, scene_tags, story_text, ocr_text)
               SELECT ?, ?, ?, ?, ?, ?, ?, ?
               WHERE EXISTS (SELECT 1 FROM fts_dirty_photos WHERE photo_id = ? AND mutation_id = ?)`,
            )
            .bind(
              row.local_id,
              row.day_key,
              placeTok,
              tokenizeForFts(displayNames.join(" ")),
              tokenizeForFts(renderedCaptionDisp),
              tokenizeForFts(renderedTagsDisp),
              tokenizeForFts(renderedStoryDisp),
              ocrTok,
              id,
              expectedMut,
            ),
          db
            .prepare(
              `INSERT INTO memory_fts_external (photo_id, day_key, place_label, people_names, caption_zh, scene_tags, story_text, ocr_text)
               SELECT ?, ?, ?, ?, ?, ?, ?, ?
               WHERE EXISTS (SELECT 1 FROM fts_dirty_photos WHERE photo_id = ? AND mutation_id = ?)`,
            )
            .bind(
              row.local_id,
              row.day_key,
              placeTok,
              tokenizeForFts(externalNames.join(" ")),
              tokenizeForFts(renderedCaptionExt),
              tokenizeForFts(renderedTagsExt),
              tokenizeForFts(renderedStoryExt),
              ocrTok,
              id,
              expectedMut,
            ),
        );
      }

      statements.push(
        db
          .prepare("DELETE FROM fts_dirty_photos WHERE photo_id = ? AND mutation_id = ?")
          .bind(id, expectedMut),
      );
    }

    const results = await db.batch(statements);
    let committedInPass = 0;
    let cursor = 0;
    for (let i = 0; i < slice.length; i += 1) {
      const isIndexable = activeFlags[i] === true;
      const casIndex = cursor + (isIndexable ? 4 : 2);
      const changes = results[casIndex]?.meta?.changes ?? 0;
      if (changes > 0) {
        committedInPass += 1;
      }
      cursor += isIndexable ? 5 : 3;
    }
    totalIndexed += committedInPass;
  }

  const remRow = await db
    .prepare("SELECT COUNT(*) AS cnt FROM fts_dirty_photos")
    .first<{ cnt: number }>();
  return { indexed: totalIndexed, remaining: remRow?.cnt ?? 0 };
}

/**
 * Builds the 4 statements that mark all photos affected by a person rename as dirty.
 * Designed to be included inside the SAME atomic `db.batch()` as `UPDATE people` so no
 * crash/error window can leave stale FTS rows without a durable dirty mark.
 */
export function buildMarkPersonFtsDirtyStatements(
  db: D1Database,
  personId: number,
  mutationId: string,
  now: number,
): D1PreparedStatement[] {
  const placeholder = `{{p:${personId}}}`;
  return [
    db
      .prepare(
        `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
         SELECT DISTINCT photo_id, ?, ? FROM photo_faces
         WHERE person_id = ? AND EXISTS (SELECT 1 FROM people WHERE id = ?)
         ON CONFLICT(photo_id) DO UPDATE SET mutation_id = excluded.mutation_id, updated_at = excluded.updated_at`,
      )
      .bind(mutationId, now, personId, personId),
    db
      .prepare(
        `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
         SELECT DISTINCT photo_id, ?, ? FROM photo_ai_analysis
         WHERE (INSTR(COALESCE(caption_zh, ''), ?) > 0 OR INSTR(COALESCE(scene_tags_json, ''), ?) > 0)
           AND EXISTS (SELECT 1 FROM people WHERE id = ?)
         ON CONFLICT(photo_id) DO UPDATE SET mutation_id = excluded.mutation_id, updated_at = excluded.updated_at`,
      )
      .bind(mutationId, now, placeholder, placeholder, personId),
    db
      .prepare(
        `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
         SELECT DISTINCT p.local_id, ?, ? FROM photos p
         JOIN days d ON d.day_key = p.day_key
         WHERE (INSTR(COALESCE(d.story_title, ''), ?) > 0 OR INSTR(COALESCE(d.story_body, ''), ?) > 0)
           AND EXISTS (SELECT 1 FROM people WHERE id = ?)
         ON CONFLICT(photo_id) DO UPDATE SET mutation_id = excluded.mutation_id, updated_at = excluded.updated_at`,
      )
      .bind(mutationId, now, placeholder, placeholder, personId),
    db
      .prepare(
        `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
         SELECT DISTINCT sp.photo_id, ?, ? FROM scene_photos sp
         JOIN scenes s ON s.id = sp.scene_id
         WHERE (INSTR(COALESCE(s.scene_title, ''), ?) > 0 OR INSTR(COALESCE(s.story_snippet, ''), ?) > 0)
           AND EXISTS (SELECT 1 FROM people WHERE id = ?)
         ON CONFLICT(photo_id) DO UPDATE SET mutation_id = excluded.mutation_id, updated_at = excluded.updated_at`,
      )
      .bind(mutationId, now, placeholder, placeholder, personId),
  ];
}

export async function rebuildMemoryFtsForPerson(
  db: D1Database,
  personId: number,
  maxPasses = 20,
): Promise<FtsDrainResult> {
  const now = Math.floor(Date.now() / 1000);
  const mutationId = crypto.randomUUID();
  await db.batch(buildMarkPersonFtsDirtyStatements(db, personId, mutationId, now));
  return drainDirtyMemoryFts(db, maxPasses);
}
