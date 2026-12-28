import { describe, expect, test } from "bun:test";
import { type PersonAliasRecord, renderPeoplePlaceholders } from "../src/people-render.ts";

describe("renderPeoplePlaceholders", () => {
  const people: readonly PersonAliasRecord[] = [
    { id: 1, roleHint: "child", displayName: "小团子", externalAlias: "宝宝" },
    { id: 2, roleHint: "mother", displayName: "妈妈", externalAlias: "   " },
    { id: 3, roleHint: "grandparent", displayName: "  ", externalAlias: null },
    { id: 4, roleHint: null, displayName: null, externalAlias: null },
  ];

  test("replaces repeated {{p:id}} placeholders with display_name and clean fallbacks", () => {
    const template =
      "{{p:1}} 和 {{p:2}} 在餐厅，{{p:1}} 笑着看向 {{p:3}}，旁边是 {{p:4}} 和 {{p:99}}。";
    expect(renderPeoplePlaceholders(template, people, "display")).toBe(
      "小团子 和 妈妈 在餐厅，小团子 笑着看向 grandparent，旁边是 未命名 #4 和 未命名 #99。",
    );
  });

  test("uses non-blank external_alias in external mode and falls back to display_name", () => {
    expect(renderPeoplePlaceholders("{{p:1}} 与 {{p:2}} 合影", people, "external")).toBe(
      "宝宝 与 妈妈 合影",
    );
  });

  test("preserves malformed, zero, or unsafe integer placeholders verbatim", () => {
    const raw = "{{p:0}} {{p:abc}} {{p:99999999999999999999999}} {{p:}}";
    expect(renderPeoplePlaceholders(raw, people, "display")).toBe(raw);
  });
});
