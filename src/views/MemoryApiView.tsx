import { Badge, Button, Field, Input, LayerCard, SegmentControl } from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
import { Code, CodeBlock } from "@nocoo/basalt/components/code";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import { SectionRule } from "@nocoo/basalt/components/section-rule";
import { Play, ShieldCheck } from "@nocoo/basalt/icons";
import { JsonResponseSkeleton } from "../components/PageSkeletons.tsx";
import { useCompactViewport } from "../viewmodels/ViewportContext.tsx";
import {
  type AliasMode,
  type MemoryApiEndpoint,
  useMemoryApiExplorer,
} from "../viewmodels/useMemoryApiExplorer.ts";

const ENDPOINT_OPTIONS = [
  { value: "day", label: "单日记忆 /day/:day" },
  { value: "range", label: "日期范围 /range" },
  { value: "on-this-day", label: "历史今日 /on-this-day" },
  { value: "search", label: "语义检索 /search" },
] as const;

const ALIAS_MODE_OPTIONS = [
  { value: "external", label: "对外别名（external · 默认）" },
  { value: "display", label: "相册昵称（display）" },
] as const;

export function MemoryApiView() {
  const compact = useCompactViewport();
  const {
    endpoint,
    setEndpoint,
    aliasMode,
    setAliasMode,
    dayKey,
    setDayKey,
    fromDate,
    setFromDate,
    toDate,
    setToDate,
    monthDay,
    setMonthDay,
    searchQuery,
    setSearchQuery,
    searchCategory,
    setSearchCategory,
    searchCity,
    setSearchCity,
    availableDays,
    relativeEndpointPath,
    curlCommand,
    loading,
    error,
    responseJson,
    statusMs,
    executePreview,
  } = useMemoryApiExplorer();

  return (
    <div className="space-y-basalt-space-lg">
      {!compact ? (
        <PageHeader
          title="记忆 API"
          description="面向个人 AI 助手与日记系统的只读 Day-Memory API v1：支持按天、范围、历史上的今天与结构化语义检索。"
        />
      ) : null}

      <Banner
        tone="info"
        size="sm"
        icon={<ShieldCheck aria-hidden="true" className="size-4" />}
        title="严格只读、独立脱敏检索 & 零密钥泄露"
        description={
          <span>
            外部调用方使用独立 <Code>Bearer $PICKY_MEMORY_API_KEY</Code> 访问{" "}
            <Code>/api/v1/memories/*</Code>，默认 <Code>alias_mode=external</Code>{" "}
            不仅输出脱敏别名，搜索也严格隔离于独立脱敏索引，永不泄露私人昵称；本调试面板走已登录的{" "}
            <Code>/api/memories-preview/*</Code> 镜像通道。
          </span>
        }
      />

      <LayerCard className="space-y-basalt-space-md">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <SegmentControl
            appearance="surface"
            aria-label="选择 Day-Memory API 端点"
            value={endpoint}
            onValueChange={(val) => setEndpoint(val as MemoryApiEndpoint)}
            options={ENDPOINT_OPTIONS}
          />
          <SegmentControl
            appearance="surface"
            aria-label="人物渲染模式"
            value={aliasMode}
            onValueChange={(val) => setAliasMode(val as AliasMode)}
            options={ALIAS_MODE_OPTIONS}
          />
        </div>

        <LayerCard.Well className="space-y-basalt-space-sm p-basalt-space-md">
          {endpoint === "day" ? (
            <div className="space-y-basalt-space-sm">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                <Field label="目标日期 (YYYY-MM-DD)" className="flex-1">
                  <Input
                    value={dayKey}
                    onChange={(e) => setDayKey(e.target.value)}
                    placeholder="2026-12-26"
                  />
                </Field>
                <Button onClick={executePreview} loading={loading} className="shrink-0">
                  <Play aria-hidden="true" className="mr-1.5 size-3.5" />
                  实时调试
                </Button>
              </div>
              {availableDays.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-basalt-xs text-basalt-muted-foreground">快速切换：</span>
                  {availableDays.slice(0, 8).map((d) => (
                    <Button
                      key={d}
                      size="sm"
                      variant={d === dayKey ? "secondary" : "ghost"}
                      onClick={() => setDayKey(d)}
                    >
                      {d}
                    </Button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          {endpoint === "range" ? (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <Field label="开始日期 from" className="flex-1">
                <Input value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
              </Field>
              <Field label="结束日期 to（闭区间最多 90 个自然日）" className="flex-1">
                <Input value={toDate} onChange={(e) => setToDate(e.target.value)} />
              </Field>
              <Button onClick={executePreview} loading={loading} className="shrink-0">
                <Play aria-hidden="true" className="mr-1.5 size-3.5" />
                实时调试
              </Button>
            </div>
          ) : null}

          {endpoint === "on-this-day" ? (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <Field label="月日 md (MM-DD)" className="flex-1">
                <Input
                  value={monthDay}
                  onChange={(e) => setMonthDay(e.target.value)}
                  placeholder="12-26"
                />
              </Field>
              <Button onClick={executePreview} loading={loading} className="shrink-0">
                <Play aria-hidden="true" className="mr-1.5 size-3.5" />
                实时调试
              </Button>
            </div>
          ) : null}

          {endpoint === "search" ? (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-[1fr_140px_140px_auto] sm:items-end">
              <Field label="中文 / 英文检索词 q">
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="餐厅 / 公园 / 银杏"
                />
              </Field>
              <Field label="分类 category（可选）">
                <Input
                  value={searchCategory}
                  onChange={(e) => setSearchCategory(e.target.value)}
                  placeholder="people / food"
                />
              </Field>
              <Field label="城市 / 地点 city（可选）">
                <Input
                  value={searchCity}
                  onChange={(e) => setSearchCity(e.target.value)}
                  placeholder="北京"
                />
              </Field>
              <Button onClick={executePreview} loading={loading} className="shrink-0">
                <Play aria-hidden="true" className="mr-1.5 size-3.5" />
                实时调试
              </Button>
            </div>
          ) : null}
        </LayerCard.Well>
      </LayerCard>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12 xl:items-start">
        <section className="min-w-0 space-y-basalt-space-sm xl:col-span-5">
          <SectionRule title="外部调用示例 (cURL)" />
          <CodeBlock title={`GET /api/v1/memories/${relativeEndpointPath}`}>
            {curlCommand}
          </CodeBlock>
        </section>

        <section className="min-w-0 space-y-basalt-space-sm xl:col-span-7">
          <SectionRule
            title="实时返回结果"
            actions={
              statusMs !== null ? (
                <Badge tone="success" variant="soft">
                  200 OK · {statusMs} ms
                </Badge>
              ) : null
            }
          />
          {error ? (
            <Banner tone="danger" title="请求返回错误" description={error} />
          ) : loading || !responseJson ? (
            <JsonResponseSkeleton />
          ) : (
            <CodeBlock title="application/json" lineNumbers>
              {responseJson}
            </CodeBlock>
          )}
        </section>
      </div>
    </div>
  );
}
