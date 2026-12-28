export interface PersonAliasRecord {
  readonly id: number;
  readonly roleHint: string | null;
  readonly displayName: string | null;
  readonly externalAlias: string | null;
}

export type AliasRenderMode = "display" | "external";

export type PeopleLookup = readonly PersonAliasRecord[] | ReadonlyMap<number, PersonAliasRecord>;

export function resolvePersonLabel(
  person: PersonAliasRecord | undefined,
  fallbackId: number,
  mode: AliasRenderMode = "display",
): string {
  if (!person) {
    return `未命名 #${fallbackId}`;
  }
  if (mode === "external") {
    // Privacy boundary: external mode must NEVER fall back to private displayName.
    if (person.externalAlias && person.externalAlias.trim()) {
      return person.externalAlias.trim();
    }
    if (person.roleHint && person.roleHint.trim()) {
      return person.roleHint.trim();
    }
    return `未命名 #${person.id}`;
  }
  if (person.displayName && person.displayName.trim()) {
    return person.displayName.trim();
  }
  if (person.roleHint && person.roleHint.trim()) {
    return person.roleHint.trim();
  }
  return `未命名 #${person.id}`;
}

export function renderPeoplePlaceholders(
  template: string,
  people: PeopleLookup,
  mode: AliasRenderMode = "display",
): string {
  let byId: ReadonlyMap<number, PersonAliasRecord>;
  if (Array.isArray(people)) {
    const map = new Map<number, PersonAliasRecord>();
    for (const person of people) {
      map.set(person.id, person);
    }
    byId = map;
  } else {
    byId = people as ReadonlyMap<number, PersonAliasRecord>;
  }
  return template.replace(/\{\{p:(\d+)\}\}/g, (match, rawId: string) => {
    const id = Number(rawId);
    if (!Number.isSafeInteger(id) || id <= 0) {
      return match;
    }
    return resolvePersonLabel(byId.get(id), id, mode);
  });
}
