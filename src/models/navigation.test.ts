import { describe, expect, test } from "bun:test";
import { NAV_GROUPS, findNavItem } from "./navigation.ts";

describe("navigation model", () => {
  test("exposes all core MVP sections without internal quiz metaphors", () => {
    const allItems = NAV_GROUPS.flatMap((g) => g.items);
    const paths = allItems.map((item) => item.href);
    expect(paths).toContain("/");
    expect(paths).toContain("/photos");
    expect(paths).toContain("/stories");
    expect(paths).toContain("/organize");
    expect(paths).toContain("/day");
    expect(paths).toContain("/people");
    expect(paths).toContain("/curation");
    expect(paths).toContain("/staging");
    expect(paths).toContain("/memories-api");
    expect(findNavItem("/")?.label).toBe("照片日历");
    expect(findNavItem("/photos")?.label).toBe("照片瀑布流");

    for (const item of allItems) {
      expect(item.label).not.toContain("做题");
    }
  });

  test("resolves nested day and organize paths back to their primary nav items", () => {
    const dayItem = findNavItem("/day/2026-11-28");
    expect(dayItem?.href).toBe("/day");
    expect(dayItem?.label).toBe("单日剧场");

    const organizeItem = findNavItem("/organize/2026-11-28");
    expect(organizeItem?.href).toBe("/organize");
    expect(organizeItem?.label).toBe("每日整理");
  });

  test("does not match partial prefix segments like /daylight", () => {
    expect(findNavItem("/daylight")).toBeUndefined();
    expect(findNavItem("/people-extra")).toBeUndefined();
  });
});
