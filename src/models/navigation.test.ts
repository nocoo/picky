import { describe, expect, test } from "bun:test";
import { NAV_GROUPS, findNavItem } from "./navigation.ts";

describe("navigation model", () => {
  test("exposes all core MVP sections without internal quiz metaphors", () => {
    const allItems = NAV_GROUPS.flatMap((g) => g.items);
    const paths = allItems.map((item) => item.href);
    expect(paths).toContain("/");
    expect(paths).toContain("/day");
    expect(paths).toContain("/people");
    expect(paths).toContain("/curation");
    expect(paths).toContain("/staging");
    expect(paths).toContain("/memories-api");

    for (const item of allItems) {
      expect(item.label).not.toContain("做题");
    }
  });

  test("resolves nested day paths back to single-day theater nav item", () => {
    const item = findNavItem("/day/2026-11-28");
    expect(item?.href).toBe("/day");
    expect(item?.label).toBe("单日剧场");
  });

  test("does not match partial prefix segments like /daylight", () => {
    expect(findNavItem("/daylight")).toBeUndefined();
    expect(findNavItem("/people-extra")).toBeUndefined();
  });
});
