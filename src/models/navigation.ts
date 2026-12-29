export type NavIconName =
  | "calendar-days"
  | "images"
  | "book"
  | "calendar"
  | "users"
  | "wand"
  | "sparkles"
  | "trash"
  | "code";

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
        label: "照片日历",
        description: "按月、按年查看每日照片与整理进度",
        icon: "calendar-days",
      },
      {
        href: "/photos",
        label: "照片瀑布流",
        description: "按天分组浏览照片与故事卡片",
        icon: "images",
      },
      {
        href: "/stories",
        label: "每日故事",
        description: "故事时间线与全文检索",
        icon: "book",
      },
      {
        href: "/day",
        label: "单日剧场",
        description: "时间轴、地点与场景章节",
        icon: "calendar",
      },
      {
        href: "/people",
        label: "人物",
        description: "人物角色与昵称映射",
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
        description: "AI 筛片、编辑故事并同步云端",
        icon: "wand",
      },
      {
        href: "/curation",
        label: "连拍审片",
        description: "连拍比对与精选",
        icon: "sparkles",
      },
      {
        href: "/staging",
        label: "待删队列",
        description: "批量移入最近删除",
        icon: "trash",
      },
      {
        href: "/memories-api",
        label: "记忆 API",
        description: "只读回忆接口调试",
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
    return { title: "照片日历", breadcrumbs: [] };
  }
  if (normalized === "/photos") {
    return {
      title: "照片瀑布流",
      breadcrumbs: [{ href: "/", label: "照片日历" }],
    };
  }
  if (normalized === "/stories") {
    return {
      title: "每日故事",
      breadcrumbs: [{ href: "/", label: "照片日历" }],
    };
  }
  if (normalized === "/organize") {
    return {
      title: "每日整理",
      breadcrumbs: [{ href: "/", label: "照片日历" }],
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
        { href: "/", label: "照片日历" },
        { href: "/organize", label: "每日整理" },
      ],
    };
  }
  if (normalized === "/day") {
    return {
      title: "单日剧场",
      breadcrumbs: [
        { href: "/", label: "照片日历" },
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
        { href: "/", label: "照片日历" },
        { href: "/stories", label: "每日故事" },
        { href: "/day", label: "单日剧场" },
      ],
    };
  }
  const navItem = findNavItem(normalized);
  if (navItem) {
    return {
      title: navItem.label,
      breadcrumbs: [{ href: "/", label: "照片日历" }],
    };
  }
  return { title: "照片日历", breadcrumbs: [] };
}
