export type NavIconName =
  "images" | "book" | "calendar" | "users" | "wand" | "sparkles" | "trash" | "code";

export interface NavItem {
  readonly href: string;
  readonly label: string;
  readonly description: string;
  readonly icon: NavIconName;
}

export interface NavGroup {
  readonly label: string;
  readonly items: readonly NavItem[];
}

export const NAV_GROUPS: readonly NavGroup[] = [
  {
    label: "相册与回忆",
    items: [
      {
        href: "/",
        label: "照片瀑布流",
        description: "按天虚线分组浏览全库照片与日内故事卡片",
        icon: "images",
      },
      {
        href: "/stories",
        label: "每日故事",
        description: "按天回顾生活轨迹、每日故事与历史上的今天",
        icon: "book",
      },
      {
        href: "/day",
        label: "单日剧场",
        description: "单日时间轴、地点轨迹、场景章节与同步策略",
        icon: "calendar",
      },
      {
        href: "/people",
        label: "人物",
        description: "人物聚类与角色昵称映射",
        icon: "users",
      },
    ],
  },
  {
    label: "AI 整理与工作台",
    items: [
      {
        href: "/organize",
        label: "每日整理",
        description: "一屏 AI 质检筛选、编辑当日故事并一键同步云端",
        icon: "wand",
      },
      {
        href: "/curation",
        label: "连拍审片",
        description: "相似连拍多留暗房比对与 Blink Diff",
        icon: "sparkles",
      },
      {
        href: "/staging",
        label: "待删队列",
        description: "跨端暂存待删集合与本机单次安全提交",
        icon: "trash",
      },
      {
        href: "/memories-api",
        label: "记忆 API",
        description: "开放每日人生回忆只读接口与受控分享",
        icon: "code",
      },
    ],
  },
];

export interface PageBreadcrumb {
  readonly href?: string;
  readonly label: string;
}

export interface PageChrome {
  readonly title: string;
  readonly breadcrumbs: readonly PageBreadcrumb[];
}

export function findNavItem(pathname: string): NavItem | undefined {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") || "/" : pathname;
  const all = NAV_GROUPS.flatMap((g) => g.items);
  if (normalized === "/") {
    return all.find((item) => item.href === "/");
  }
  return all.find(
    (item) =>
      item.href !== "/" && (normalized === item.href || normalized.startsWith(`${item.href}/`)),
  );
}

export function resolvePageChrome(pathname: string): PageChrome {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, "") || "/" : pathname;
  if (normalized === "/") {
    return { title: "照片瀑布流", breadcrumbs: [] };
  }
  if (normalized === "/stories") {
    return {
      title: "每日故事",
      breadcrumbs: [{ href: "/", label: "照片瀑布流" }],
    };
  }
  if (normalized === "/organize") {
    return {
      title: "每日整理",
      breadcrumbs: [{ href: "/", label: "照片瀑布流" }],
    };
  }
  if (normalized.startsWith("/organize/")) {
    const rawDayKey = normalized.slice("/organize/".length).split("/")[0] ?? "";
    let decodedDayKey: string;
    try {
      decodedDayKey = decodeURIComponent(rawDayKey);
    } catch {
      decodedDayKey = rawDayKey;
    }
    return {
      title: decodedDayKey || "每日整理",
      breadcrumbs: [
        { href: "/", label: "照片瀑布流" },
        { href: "/organize", label: "每日整理" },
      ],
    };
  }
  if (normalized === "/day") {
    return {
      title: "单日剧场",
      breadcrumbs: [
        { href: "/", label: "照片瀑布流" },
        { href: "/stories", label: "每日故事" },
      ],
    };
  }
  if (normalized.startsWith("/day/")) {
    const rawDayKey = normalized.slice("/day/".length).split("/")[0] ?? "";
    let decodedDayKey: string;
    try {
      decodedDayKey = decodeURIComponent(rawDayKey);
    } catch {
      decodedDayKey = rawDayKey;
    }
    return {
      title: decodedDayKey || "单日剧场",
      breadcrumbs: [
        { href: "/", label: "照片瀑布流" },
        { href: "/stories", label: "每日故事" },
        { href: "/day", label: "单日剧场" },
      ],
    };
  }
  const navItem = findNavItem(normalized);
  if (navItem) {
    return {
      title: navItem.label,
      breadcrumbs: [{ href: "/", label: "照片瀑布流" }],
    };
  }
  return { title: "照片瀑布流", breadcrumbs: [] };
}
