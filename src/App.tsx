import {
  Badge,
  Button,
  ContentIsland,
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
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@nocoo/basalt";
import { AppHeader, AppHeaderMenuButton } from "@nocoo/basalt/components/app-header";
import { AppMain, AppShell, AppSkipLink } from "@nocoo/basalt/components/app-shell";
import { Banner } from "@nocoo/basalt/components/banner";
import {
  Calendar,
  Clock,
  Cloud,
  CloudOff,
  Code2,
  Laptop,
  Sparkles,
  Trash2,
  Users,
} from "@nocoo/basalt/icons";
import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from "react-router";
import { version } from "../package.json";
import { NAV_GROUPS, type NavIconName, findNavItem } from "./models/navigation.ts";
import { BridgeSessionProvider, useBridgeSession } from "./viewmodels/BridgeSessionContext.tsx";
import { ViewportProvider } from "./viewmodels/ViewportContext.tsx";
import { CurationView } from "./views/CurationView.tsx";
import { DayTheaterView } from "./views/DayTheaterView.tsx";
import { MemoriesView } from "./views/MemoriesView.tsx";
import { MemoryApiView } from "./views/MemoryApiView.tsx";
import { PeopleView } from "./views/PeopleView.tsx";
import { StagingView } from "./views/StagingView.tsx";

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

function SidebarContent({
  activeHref,
  isDrawer,
  userName,
  userEmail,
  onNavigate,
}: {
  activeHref: string;
  isDrawer: boolean;
  userName: string;
  userEmail: string;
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
        <SidebarUser name={userName} subtitle={userEmail} />
      </SidebarFooter>
    </>
  );
}

function BridgeStatusControls() {
  const {
    bridgeOnline,
    bridgeProbing,
    bridgeHealth,
    forceOfflinePreview,
    setForceOfflinePreview,
    refreshBridgeStatus,
  } = useBridgeSession();

  const statusTone = forceOfflinePreview ? "warning" : bridgeOnline ? "success" : "neutral";
  const statusText = forceOfflinePreview
    ? "离线降级预览"
    : bridgeOnline
      ? "Mac Bridge 在线"
      : "云端 R2 模式";
  const tooltipDetail = forceOfflinePreview
    ? "当前已开启模拟离线：全部图片强制走云端 R2 或仅本机占位卡片。"
    : bridgeOnline && bridgeHealth
      ? `已连接 ${bridgeHealth.deviceId} · Apple Photos ${bridgeHealth.assetCount.toLocaleString()} 张已授权，点击重新探测。`
      : "未检测到本机 Mac Bridge，自动使用云端 R2 预览；点击重新探测。";

  return (
    <div className="flex items-center gap-1.5">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="sm"
            variant="ghost"
            loading={bridgeProbing}
            onClick={() => void refreshBridgeStatus()}
            aria-label="探测本机 Mac Bridge 连接状态"
            className="px-2"
          >
            {forceOfflinePreview ? (
              <CloudOff aria-hidden="true" className="mr-1.5 size-3.5 text-basalt-warning" />
            ) : bridgeOnline ? (
              <Laptop aria-hidden="true" className="mr-1.5 size-3.5 text-basalt-success" />
            ) : (
              <Cloud aria-hidden="true" className="mr-1.5 size-3.5 text-basalt-muted-foreground" />
            )}
            <Badge tone={statusTone} variant="soft">
              {statusText}
            </Badge>
          </Button>
        </TooltipTrigger>
        <TooltipContent>{tooltipDetail}</TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            size="sm"
            variant={forceOfflinePreview ? "secondary" : "ghost"}
            onClick={() => setForceOfflinePreview(!forceOfflinePreview)}
            aria-pressed={forceOfflinePreview}
            className="hidden sm:inline-flex"
          >
            {forceOfflinePreview ? "恢复 Bridge 直出" : "模拟离线"}
          </Button>
        </TooltipTrigger>
        <TooltipContent>切换强制云端 R2 降级渲染，验证无 Mac 在线时的浏览体验</TooltipContent>
      </Tooltip>
    </div>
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
  const { session } = useBridgeSession();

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
                  userName={userName}
                  userEmail={userEmail}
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
              />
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
                  <BridgeStatusControls />
                  {envName === "local" ? (
                    <Badge tone="warning" variant="soft" className="hidden lg:inline-flex">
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
                className="p-basalt-space-lg md:p-basalt-layout"
              >
                {(live && live.status !== "ok") || liveError ? (
                  <div className="mb-basalt-space-md">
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
                  <Route path="/" element={<MemoriesView />} />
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
