export type NavIconName = "clock" | "calendar" | "users" | "sparkles" | "trash" | "code";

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
    label: "回忆浏览",
    items: [
      {
        href: "/",
        label: "时光回忆",
        description: "按天回顾生活时光与历史上的今天",
        icon: "clock",
      },
      {
        href: "/day",
        label: "单日剧场",
        description: "时间轴、地点轨迹、场景章节与每日还原故事",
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
    label: "整理与平台",
    items: [
      {
        href: "/curation",
        label: "精选整理",
        description: "相似连拍多留审片与废片筛查",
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
    return { title: "时光回忆", breadcrumbs: [] };
  }
  if (normalized === "/day") {
    return {
      title: "单日剧场",
      breadcrumbs: [{ href: "/", label: "时光回忆" }],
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
        { href: "/", label: "时光回忆" },
        { href: "/day", label: "单日剧场" },
      ],
    };
  }
  const navItem = findNavItem(normalized);
  if (navItem) {
    return {
      title: navItem.label,
      breadcrumbs: [{ href: "/", label: "时光回忆" }],
    };
  }
  return { title: "时光回忆", breadcrumbs: [] };
}
