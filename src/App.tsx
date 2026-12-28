import {
  Badge,
  ContentIsland,
  LayerCard,
  LinkProvider,
  Sidebar,
  SidebarBrand,
  SidebarDrawer,
  SidebarFooter,
  SidebarGroup,
  SidebarHeader,
  SidebarItem,
  SidebarNav,
  SidebarProvider,
  SidebarToggle,
  SidebarUser,
  ThemeProvider,
  ThemeToggle,
  Toaster,
  TooltipProvider,
} from "@nocoo/basalt";
import { AppHeader, AppHeaderMenuButton } from "@nocoo/basalt/components/app-header";
import { AppMain, AppShell, AppSkipLink } from "@nocoo/basalt/components/app-shell";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import { Calendar, Clock, Code2, Sparkles, Trash2, Users } from "@nocoo/basalt/icons";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { BrowserRouter, Link, Route, Routes, useLocation } from "react-router";
import { version } from "../package.json";
import { NAV_GROUPS, type NavIconName, findNavItem } from "./models/navigation.ts";

export interface LiveStatus {
  status: string;
  version: string;
  environment: string;
  database: { connected: boolean };
  media: { connected: boolean };
}

function renderNavIcon(icon: NavIconName): ReactNode {
  const cls = "size-basalt-icon-lg shrink-0";
  switch (icon) {
    case "clock":
      return <Clock aria-hidden="true" className={cls} />;
    case "calendar":
      return <Calendar aria-hidden="true" className={cls} />;
    case "users":
      return <Users aria-hidden="true" className={cls} />;
    case "sparkles":
      return <Sparkles aria-hidden="true" className={cls} />;
    case "trash":
      return <Trash2 aria-hidden="true" className={cls} />;
    case "code":
      return <Code2 aria-hidden="true" className={cls} />;
  }
}

function AppLink({
  href,
  children,
  ...rest
}: {
  href: string;
  children?: ReactNode;
  [key: string]: unknown;
}) {
  if (/^(https?:|mailto:|tel:)/.test(href)) {
    return (
      <a href={href} {...rest}>
        {children}
      </a>
    );
  }
  return (
    <Link to={href} {...rest}>
      {children}
    </Link>
  );
}

function isLiveStatus(value: unknown): value is LiveStatus {
  if (typeof value !== "object" || value === null) return false;
  const obj = value as Record<string, unknown>;
  const db = obj.database as Record<string, unknown> | undefined;
  const media = obj.media as Record<string, unknown> | undefined;
  return (
    typeof obj.status === "string" &&
    typeof obj.environment === "string" &&
    typeof db?.connected === "boolean" &&
    typeof media?.connected === "boolean"
  );
}

function useIsCompactViewport(): boolean {
  const [compact, setCompact] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return false;
    }
    return window.matchMedia("(max-width: 767px)").matches;
  });

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 767px)");
    const update = () => setCompact(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  return compact;
}

function LiveOverviewCard({ live, error }: { live: LiveStatus | null; error: string | null }) {
  return (
    <LayerCard className="p-basalt-space-lg space-y-basalt-space-md">
      <div className="flex flex-wrap items-center justify-between gap-basalt-space-sm">
        <div>
          <h2 className="text-base font-semibold text-basalt-foreground">云端与本机连通状态</h2>
          <p className="text-sm text-basalt-muted-foreground">
            M0 底座校验：本机 Dev 通过 Remote Bindings 直连生产 D1（picky-db）与 R2（picky-media）。
          </p>
        </div>
        {live ? (
          <Badge tone={live.status === "ok" ? "success" : "danger"} variant="soft">
            {live.status === "ok" ? "已连通" : "部分或全部不可用"}
          </Badge>
        ) : null}
      </div>
      {error && !live ? <p className="text-sm text-basalt-destructive">{error}</p> : null}
      {live ? (
        <div className="grid grid-cols-1 gap-basalt-space-md sm:grid-cols-3">
          <LayerCard.Well className="p-basalt-space-md">
            <div className="text-xs text-basalt-muted-foreground">运行环境</div>
            <div className="mt-1 font-mono text-sm font-medium">{live.environment}</div>
          </LayerCard.Well>
          <LayerCard.Well className="p-basalt-space-md">
            <div className="text-xs text-basalt-muted-foreground">Cloudflare D1 (picky-db)</div>
            <div className="mt-1 font-mono text-sm font-medium">
              {live.database.connected ? "connected" : "disconnected"}
            </div>
          </LayerCard.Well>
          <LayerCard.Well className="p-basalt-space-md">
            <div className="text-xs text-basalt-muted-foreground">Cloudflare R2 (picky-media)</div>
            <div className="mt-1 font-mono text-sm font-medium">
              {live.media.connected ? "connected" : "disconnected"}
            </div>
          </LayerCard.Well>
        </div>
      ) : !error ? (
        <p className="text-sm text-basalt-muted-foreground">正在探测 /api/live ...</p>
      ) : null}
    </LayerCard>
  );
}

function WorkspacePage({ live, error }: { live: LiveStatus | null; error: string | null }) {
  const location = useLocation();
  const current = findNavItem(location.pathname) ?? NAV_GROUPS[0].items[0];
  return (
    <div className="space-y-basalt-layout-md">
      <div className="hidden md:block">
        <PageHeader title={current.label} description={current.description} />
      </div>
      <LiveOverviewCard live={live} error={error} />
    </div>
  );
}

function SidebarContent({
  activeHref,
  isDrawer,
  onNavigate,
}: {
  activeHref: string;
  isDrawer: boolean;
  onNavigate?: () => void;
}) {
  return (
    <>
      <SidebarHeader>
        <SidebarBrand
          logo={
            <span
              aria-hidden="true"
              className="flex size-full items-center justify-center rounded-sm bg-basalt-primary text-xs font-bold text-basalt-primary-foreground"
            >
              P
            </span>
          }
          name="Picky"
          version={`v${version}`}
          action={<SidebarToggle mode={isDrawer ? "dismiss" : "toggle"} />}
        />
      </SidebarHeader>
      <SidebarNav aria-label="Picky 主导航">
        {NAV_GROUPS.map((group) => (
          <SidebarGroup key={group.label} label={group.label} count={group.items.length}>
            {group.items.map((item) => (
              <SidebarItem
                key={item.href}
                active={activeHref === item.href}
                href={item.href}
                icon={renderNavIcon(item.icon)}
                label={item.label}
                onClick={onNavigate}
              />
            ))}
          </SidebarGroup>
        ))}
      </SidebarNav>
      <SidebarFooter>
        <SidebarUser name="Nocoo" subtitle="nocoo@gmail.com" />
      </SidebarFooter>
    </>
  );
}

export function AppFrame() {
  const location = useLocation();
  const current = findNavItem(location.pathname) ?? NAV_GROUPS[0].items[0];
  const compact = useIsCompactViewport();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const [live, setLive] = useState<LiveStatus | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/live", { signal: controller.signal })
      .then(async (res) => {
        const parsed: unknown = await res.json().catch(() => null);
        if (isLiveStatus(parsed)) {
          setLive(parsed);
          if (!res.ok) setLiveError(`HTTP ${res.status}`);
          return;
        }
        throw new Error(res.ok ? "无效的 /api/live 响应格式" : `HTTP ${res.status}`);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setLiveError(err instanceof Error ? err.message : "无法连接 /api/live");
      });
    return () => controller.abort();
  }, []);

  return (
    <SidebarProvider storageKey="picky:sidebar">
      <AppShell layout="responsive">
        <AppSkipLink href="#main-content">跳到主内容</AppSkipLink>
        {compact ? (
          <SidebarDrawer
            open={drawerOpen}
            onOpenChange={setDrawerOpen}
            returnFocusRef={menuButtonRef}
            title="Picky 主导航"
            description="选择功能分区"
          >
            <Sidebar>
              <SidebarContent
                activeHref={current.href}
                isDrawer
                onNavigate={() => setDrawerOpen(false)}
              />
            </Sidebar>
          </SidebarDrawer>
        ) : (
          <Sidebar>
            <SidebarContent activeHref={current.href} isDrawer={false} />
          </Sidebar>
        )}
        <AppMain id="main-content" tabIndex={-1}>
          <AppHeader
            title={current.label}
            titleAs={compact ? "h1" : "span"}
            density={compact ? "compact" : "default"}
            leading={
              compact ? (
                <AppHeaderMenuButton
                  ref={menuButtonRef}
                  aria-label="打开导航菜单"
                  onClick={() => setDrawerOpen(true)}
                />
              ) : undefined
            }
            actions={
              <div className="flex items-center gap-basalt-space-sm">
                {live?.environment === "local" ? (
                  <Badge tone="warning" variant="soft">
                    DEV · LIVE DATA
                  </Badge>
                ) : null}
                <ThemeToggle aria-label="切换明暗主题" />
              </div>
            }
          />
          <div className="flex min-h-0 min-w-0 flex-1 flex-col md:px-basalt-layout-sm md:pb-basalt-layout-sm">
            <ContentIsland
              mobileSurface="edge-to-edge"
              className="p-basalt-space-lg md:p-basalt-layout-md"
            >
              <Routes>
                <Route path="*" element={<WorkspacePage live={live} error={liveError} />} />
              </Routes>
            </ContentIsland>
          </div>
        </AppMain>
      </AppShell>
    </SidebarProvider>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <LinkProvider render={AppLink}>
        <TooltipProvider>
          <BrowserRouter>
            <Toaster />
            <AppFrame />
          </BrowserRouter>
        </TooltipProvider>
      </LinkProvider>
    </ThemeProvider>
  );
}
