import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

export function createTestMiniflare(): Miniflare {
  return new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default { fetch() { return new Response("ok") } }',
      d1Databases: ["DB"],
      r2Buckets: ["MEDIA"],
    }),
  );
}

/** Splits SQL migration text into statements while preserving strings, spaces at comments, and BEGIN..END trigger blocks. */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inLineComment = false;
  let inBlockComment = false;
  let blockDepth = 0;

  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        current += "\n";
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        current += " ";
        i += 1;
      }
      continue;
    }
    if (!inSingle && !inDouble) {
      if (ch === "-" && next === "-") {
        inLineComment = true;
        i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        i += 1;
        continue;
      }
      if (/[A-Za-z]/.test(ch) && (i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1] ?? ""))) {
        const rest = sql.slice(i);
        if (/^BEGIN(?![A-Za-z0-9_])/i.test(rest)) {
          blockDepth += 1;
        } else if (/^END(?![A-Za-z0-9_])/i.test(rest) && blockDepth > 0) {
          blockDepth -= 1;
        }
      }
      if (ch === ";" && blockDepth === 0) {
        const trimmed = current.trim();
        if (trimmed) statements.push(trimmed);
        current = "";
        continue;
      }
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && next === "'") {
        current += "''";
        i += 1;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && next === '"') {
        current += '""';
        i += 1;
        continue;
      }
      inDouble = !inDouble;
    }
    current += ch;
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

export async function applyMigrations(
  db: D1Database,
  options?: { fromPrefix?: string; toPrefix?: string },
): Promise<void> {
  const migrationsDir = resolve(import.meta.dir, "../migrations");
  const files = readdirSync(migrationsDir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .filter((name) => {
      const prefix = name.slice(0, 4);
      if (options?.fromPrefix && prefix < options.fromPrefix) return false;
      if (options?.toPrefix && prefix > options.toPrefix) return false;
      return true;
    });
  for (const file of files) {
    const sql = readFileSync(resolve(migrationsDir, file), "utf8");
    for (const stmt of splitSqlStatements(sql)) {
      await db.prepare(stmt).run();
    }
  }
}
