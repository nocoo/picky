import {
  Badge,
  Button,
  ContentIsland,
  LinkProvider,
  Sidebar,
  SidebarBrand,
  SidebarCard,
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
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@nocoo/basalt";
import { AppHeader, AppHeaderMenuButton, HexlyLink } from "@nocoo/basalt/components/app-header";
import { AppMain, AppShell, AppSkipLink } from "@nocoo/basalt/components/app-shell";
import { AvatarInitials } from "@nocoo/basalt/components/avatar";
import { Banner } from "@nocoo/basalt/components/banner";
import {
  BookOpen,
  Calendar,
  CalendarDays,
  Cloud,
  CloudOff,
  Code2,
  Images,
  Laptop,
  RefreshCw,
  Sparkles,
  Trash2,
  Users,
  WandSparkles,
} from "@nocoo/basalt/icons";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from "react-router";
import { version } from "../package.json";
import {
  NAV_GROUPS,
  type NavIconName,
  findNavItem,
  resolvePageChrome,
} from "./models/navigation.ts";
import { BridgeSessionProvider, useBridgeSession } from "./viewmodels/BridgeSessionContext.tsx";
import { ViewportProvider } from "./viewmodels/ViewportContext.tsx";
import { CalendarView } from "./views/CalendarView.tsx";
import { CurationView } from "./views/CurationView.tsx";
import { DayTheaterView } from "./views/DayTheaterView.tsx";
import { MemoryApiView } from "./views/MemoryApiView.tsx";
import { OrganizeDayView } from "./views/OrganizeDayView.tsx";
import { PeopleView } from "./views/PeopleView.tsx";
import { PhotosView } from "./views/PhotosView.tsx";
import { StagingView } from "./views/StagingView.tsx";
import { StoriesView } from "./views/StoriesView.tsx";

export interface LiveStatus {
  status: string;
  version: string;
  environment: string;
  database: { connected: boolean };
  media: { connected: boolean };
}

const CF_ACCESS_LOGOUT_URL = "/cdn-cgi/access/logout";

function renderNavIcon(icon: NavIconName): ReactNode {
  const cls = "size-basalt-icon-lg shrink-0";
  switch (icon) {
    case "calendar-days":
      return <CalendarDays aria-hidden="true" className={cls} strokeWidth={1.5} />;
    case "images":
      return <Images aria-hidden="true" className={cls} strokeWidth={1.5} />;
    case "book":
      return <BookOpen aria-hidden="true" className={cls} strokeWidth={1.5} />;
    case "calendar":
      return <Calendar aria-hidden="true" className={cls} strokeWidth={1.5} />;
    case "users":
      return <Users aria-hidden="true" className={cls} strokeWidth={1.5} />;
    case "wand":
      return <WandSparkles aria-hidden="true" className={cls} strokeWidth={1.5} />;
    case "sparkles":
      return <Sparkles aria-hidden="true" className={cls} strokeWidth={1.5} />;
    case "trash":
      return <Trash2 aria-hidden="true" className={cls} strokeWidth={1.5} />;
    case "code":
      return <Code2 aria-hidden="true" className={cls} strokeWidth={1.5} />;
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
  if (/^(https?:|mailto:|tel:|\/cdn-cgi\/)/.test(href)) {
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

function SidebarMonitoringCard({
  live,
  liveError,
  envName,
}: {
  live: LiveStatus | null;
  liveError: string | null;
  envName: string | undefined;
}) {
  const {
    sessionLoading,
    bridgeOnline,
    bridgeProbing,
    bridgeHealth,
    forceOfflinePreview,
    setForceOfflinePreview,
    refreshBridgeStatus,
  } = useBridgeSession();

  const cloudDegraded = Boolean((live && live.status !== "ok") || liveError);
  const cloudReady = Boolean(live && live.status === "ok" && !liveError);

  const bridgeDotClass = forceOfflinePreview
    ? "bg-basalt-warning-solid"
    : bridgeOnline
      ? "bg-basalt-success-solid"
      : "bg-basalt-muted-foreground";

  const bridgeStatusText = forceOfflinePreview
    ? "离线降级预览"
    : bridgeOnline
      ? "Mac Bridge 在线"
      : sessionLoading || bridgeProbing
        ? "Bridge 探测中"
        : "云端 R2 模式";

  const bridgeDetail = forceOfflinePreview
    ? "云端 R2 预览"
    : bridgeOnline && bridgeHealth
      ? `${bridgeHealth.assetCount.toLocaleString()} 张 · v${bridgeHealth.version}`
      : sessionLoading || bridgeProbing
        ? "检测本机通道..."
        : "云端 R2 预览";

  const cloudDotClass = cloudDegraded
    ? "bg-basalt-danger-solid"
    : cloudReady
      ? "bg-basalt-success-solid"
      : "bg-basalt-muted-foreground";

  const cloudStatusText = cloudDegraded
    ? "D1 · R2 告警"
    : cloudReady
      ? "D1 · R2 正常"
      : "云端探测中";

  const collapsedDot = cloudDegraded
    ? "danger"
    : forceOfflinePreview
      ? "warning"
      : bridgeOnline
        ? "success"
        : "neutral";

  const collapsedIcon = forceOfflinePreview ? (
    <CloudOff aria-hidden="true" strokeWidth={1.5} />
  ) : bridgeOnline ? (
    <Laptop aria-hidden="true" strokeWidth={1.5} />
  ) : (
    <Cloud aria-hidden="true" strokeWidth={1.5} />
  );

  const collapsedTooltip = `${bridgeStatusText} · ${cloudStatusText}${envName === "local" ? " · DEV" : ""}`;

  return (
    <SidebarCard
      collapsedIcon={collapsedIcon}
      dot={collapsedDot}
      tooltip={collapsedTooltip}
      className="space-y-basalt-space-lg"
    >
      <div className="flex items-center justify-between gap-basalt-space-lg">
        <div className="flex min-w-0 items-center gap-basalt-space-md">
          <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${bridgeDotClass}`} />
          <span className="truncate text-basalt-xs font-semibold text-basalt-foreground">
            {bridgeStatusText}
          </span>
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="icon-sm"
              variant="ghost"
              disabled={bridgeProbing}
              onClick={() => void refreshBridgeStatus()}
              aria-label="探测本机 Mac Bridge 连接状态"
              className="size-6 shrink-0 text-basalt-muted-foreground hover:text-basalt-foreground"
            >
              <RefreshCw
                aria-hidden="true"
                className={bridgeProbing ? "size-3.5 animate-spin" : "size-3.5"}
              />
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">
            {bridgeOnline && bridgeHealth
              ? `已连接 ${bridgeHealth.deviceId} · 重新探测 Bridge`
              : "重新探测本机 Mac Bridge"}
          </TooltipContent>
        </Tooltip>
      </div>

      <p className="truncate text-basalt-xs tabular-nums text-basalt-muted-foreground">
        {bridgeDetail}
      </p>

      <div className="flex flex-wrap items-center justify-between gap-x-basalt-space-lg gap-y-basalt-space-md border-t border-basalt-border/50 pt-basalt-space-lg">
        <div className="flex shrink-0 items-center gap-basalt-space-md">
          <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${cloudDotClass}`} />
          <span
            className={`whitespace-nowrap text-basalt-xs ${
              cloudDegraded ? "font-medium text-basalt-danger" : "text-basalt-muted-foreground"
            }`}
          >
            {cloudStatusText}
          </span>
        </div>
        {envName === "local" ? (
          <Badge tone="warning" variant="soft" className="shrink-0 whitespace-nowrap">
            DEV · LIVE DATA
          </Badge>
        ) : null}
      </div>

      <Button
        size="sm"
        variant={forceOfflinePreview ? "secondary" : "outline"}
        onClick={() => setForceOfflinePreview(!forceOfflinePreview)}
        aria-pressed={forceOfflinePreview}
        className="w-full justify-center"
      >
        {forceOfflinePreview ? (
          <>
            <Laptop aria-hidden="true" className="mr-1.5 size-3.5" />
            恢复 Bridge 直出
          </>
        ) : (
          <>
            <CloudOff aria-hidden="true" className="mr-1.5 size-3.5" />
            模拟离线
          </>
        )}
      </Button>
    </SidebarCard>
  );
}

function SidebarContent({
  activeHref,
  isDrawer,
  userName,
  userEmail,
  live,
  liveError,
  envName,
  onNavigate,
}: {
  activeHref: string;
  isDrawer: boolean;
  userName: string;
  userEmail: string;
  live: LiveStatus | null;
  liveError: string | null;
  envName: string | undefined;
  onNavigate?: () => void;
}) {
  return (
    <>
      <SidebarHeader>
        <SidebarBrand
          logo={
            <img
              src="/brand/mark-32.png"
              width={32}
              height={32}
              alt=""
              className="size-full object-contain"
            />
          }
          name="Picky"
          version={`v${version}`}
          action={
            isDrawer ? <SidebarToggle mode="dismiss" onDismiss={onNavigate} /> : <SidebarToggle />
          }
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
        <SidebarMonitoringCard live={live} liveError={liveError} envName={envName} />
        <SidebarUser
          name={userName}
          email={userEmail}
          avatar={<AvatarInitials name={userName} colorKey={userEmail || userName} decorative />}
          signOutHref={CF_ACCESS_LOGOUT_URL}
          signOutLabel="退出登录"
        />
      </SidebarFooter>
    </>
  );
}

export function AppFrame() {
  const location = useLocation();
  const current = findNavItem(location.pathname) ?? NAV_GROUPS[0].items[0];
  const chrome = resolvePageChrome(location.pathname);
  const compact = useIsCompactViewport();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const [live, setLive] = useState<LiveStatus | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const { session } = useBridgeSession();

  useEffect(() => {
    if (location.pathname) {
      setDrawerOpen(false);
    }
  }, [location.pathname]);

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

  const envName = live?.environment ?? session?.environment;
  const userName = session?.user.name ?? "Nocoo";
  const userEmail = session?.user.email ?? "nocoo@gmail.com";

  return (
    <ViewportProvider value={compact}>
      <SidebarProvider storageKey="picky:sidebar">
        <AppShell layout="responsive">
          <AppSkipLink href="#main-content">跳到主内容</AppSkipLink>
          {compact ? (
            <SidebarDrawer
              id="picky-navigation"
              open={drawerOpen}
              onOpenChange={setDrawerOpen}
              returnFocusRef={menuButtonRef}
              title="Picky 主导航"
              description="选择功能分区"
            >
              <Sidebar resizable={false}>
                <SidebarContent
                  activeHref={current.href}
                  isDrawer
                  userName={userName}
                  userEmail={userEmail}
                  live={live}
                  liveError={liveError}
                  envName={envName}
                  onNavigate={() => setDrawerOpen(false)}
                />
              </Sidebar>
            </SidebarDrawer>
          ) : (
            <Sidebar>
              <SidebarContent
                activeHref={current.href}
                isDrawer={false}
                userName={userName}
                userEmail={userEmail}
                live={live}
                liveError={liveError}
                envName={envName}
              />
            </Sidebar>
          )}
          <AppMain id="main-content" tabIndex={-1}>
            <AppHeader
              breadcrumbs={chrome.breadcrumbs.length > 0 ? [...chrome.breadcrumbs] : undefined}
              breadcrumbsLabel="页面路径"
              title={chrome.title}
              titleAs={compact ? "h1" : "span"}
              density={compact ? "compact" : "default"}
              leading={
                compact ? (
                  <AppHeaderMenuButton
                    ref={menuButtonRef}
                    label="打开导航菜单"
                    aria-controls="picky-navigation"
                    onClick={() => setDrawerOpen(true)}
                  />
                ) : undefined
              }
              actions={
                <>
                  <HexlyLink
                    project="picky"
                    name="Picky"
                    label="在 hexly.ai 查看 Picky"
                    newTabLabel="（新标签页打开）"
                  />
                  <ThemeToggle
                    aria-label="切换明暗主题"
                    labels={{ light: "切换到浅色", dark: "切换到深色", system: "跟随系统主题" }}
                  />
                </>
              }
            />
            <div className="flex min-h-0 min-w-0 flex-1 flex-col px-basalt-space-lg pb-basalt-space-lg md:px-basalt-layout-sm md:pb-basalt-layout-sm">
              <ContentIsland className="flex flex-col [scrollbar-gutter:stable]">
                {(live && live.status !== "ok") || liveError ? (
                  <div className="mb-basalt-layout-lg shrink-0">
                    <Banner
                      tone="danger"
                      size="sm"
                      title="云端依赖健康告警"
                      description={
                        live
                          ? `D1: ${live.database.connected ? "connected" : "disconnected"} · R2: ${live.media.connected ? "connected" : "disconnected"}`
                          : (liveError ?? "服务健康探测失败")
                      }
                    />
                  </div>
                ) : null}
                <Routes>
                  <Route path="/" element={<CalendarView />} />
                  <Route path="/photos" element={<PhotosView />} />
                  <Route path="/stories" element={<StoriesView />} />
                  <Route path="/organize" element={<OrganizeDayView />} />
                  <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
                  <Route path="/day" element={<DayTheaterView />} />
                  <Route path="/day/:dayKey" element={<DayTheaterView />} />
                  <Route path="/people" element={<PeopleView />} />
                  <Route path="/memories-api" element={<MemoryApiView />} />
                  <Route path="/curation" element={<CurationView />} />
                  <Route path="/staging" element={<StagingView />} />
                  <Route path="*" element={<Navigate to="/" replace />} />
                </Routes>
              </ContentIsland>
            </div>
          </AppMain>
        </AppShell>
      </SidebarProvider>
    </ViewportProvider>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <LinkProvider render={AppLink}>
        <TooltipProvider>
          <BridgeSessionProvider>
            <BrowserRouter>
              <Toaster />
              <AppFrame />
            </BrowserRouter>
          </BridgeSessionProvider>
        </TooltipProvider>
      </LinkProvider>
    </ThemeProvider>
  );
}
