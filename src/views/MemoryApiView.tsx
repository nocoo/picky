import { Badge, Button, Field, Input, LayerCard, SegmentControl } from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
import { Code, CodeBlock } from "@nocoo/basalt/components/code";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import { SectionRule } from "@nocoo/basalt/components/section-rule";
import { Play, ShieldAlert, ShieldCheck } from "@nocoo/basalt/icons";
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
  { value: "external", label: "对外别名" },
  { value: "display", label: "相册昵称" },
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
    <div className="space-y-basalt-layout-lg">
      {!compact ? <PageHeader title="记忆 API" /> : null}

      <div className="flex flex-wrap items-center gap-basalt-space-md text-basalt-xs text-basalt-muted-foreground">
        {aliasMode === "external" ? (
          <Badge tone="info" variant="soft">
            <ShieldCheck aria-hidden="true" className="mr-1 size-3" />
            只读脱敏（对外）
          </Badge>
        ) : (
          <Badge tone="warning" variant="soft">
            <ShieldAlert aria-hidden="true" className="mr-1 size-3" />
            含私密昵称（仅本机调试）
          </Badge>
        )}
        <Code>/api/v1/memories/*</Code>
        <Code>Bearer $PICKY_MEMORY_API_KEY</Code>
      </div>

      <LayerCard>
        <LayerCard.Body className="flex flex-wrap items-center justify-between gap-basalt-layout-sm">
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
        </LayerCard.Body>

        <LayerCard.Well className="space-y-basalt-layout-sm">
          {endpoint === "day" ? (
            <div className="space-y-basalt-layout">
              <div className="flex flex-col gap-basalt-layout sm:flex-row sm:items-end sm:gap-x-basalt-layout-sm">
                <Field label="日期" className="flex-1">
                  <Input
                    value={dayKey}
                    onChange={(e) => setDayKey(e.target.value)}
                    placeholder="2026-12-26"
                  />
                </Field>
                <Button onClick={executePreview} loading={loading} className="shrink-0">
                  <Play aria-hidden="true" className="mr-1.5 size-3.5" />
                  运行
                </Button>
              </div>
              {availableDays.length > 0 ? (
                <div className="flex flex-wrap items-center gap-basalt-space-md">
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
            <div className="flex flex-col gap-basalt-layout sm:flex-row sm:items-end sm:gap-x-basalt-layout-sm">
              <Field label="开始" className="flex-1">
                <Input value={fromDate} onChange={(e) => setFromDate(e.target.value)} />
              </Field>
              <Field label="结束（≤90 天）" className="flex-1">
                <Input value={toDate} onChange={(e) => setToDate(e.target.value)} />
              </Field>
              <Button onClick={executePreview} loading={loading} className="shrink-0">
                <Play aria-hidden="true" className="mr-1.5 size-3.5" />
                运行
              </Button>
            </div>
          ) : null}

          {endpoint === "on-this-day" ? (
            <div className="flex flex-col gap-basalt-layout sm:flex-row sm:items-end sm:gap-x-basalt-layout-sm">
              <Field label="月日 (MM-DD)" className="flex-1">
                <Input
                  value={monthDay}
                  onChange={(e) => setMonthDay(e.target.value)}
                  placeholder="12-26"
                />
              </Field>
              <Button onClick={executePreview} loading={loading} className="shrink-0">
                <Play aria-hidden="true" className="mr-1.5 size-3.5" />
                运行
              </Button>
            </div>
          ) : null}

          {endpoint === "search" ? (
            <div className="grid grid-cols-1 gap-basalt-layout sm:grid-cols-[1fr_140px_140px_auto] sm:items-end sm:gap-x-basalt-layout-sm">
              <Field label="关键词">
                <Input
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="餐厅 / 公园 / 银杏"
                />
              </Field>
              <Field label="分类">
                <Input
                  value={searchCategory}
                  onChange={(e) => setSearchCategory(e.target.value)}
                  placeholder="people / food"
                />
              </Field>
              <Field label="城市">
                <Input
                  value={searchCity}
                  onChange={(e) => setSearchCity(e.target.value)}
                  placeholder="北京"
                />
              </Field>
              <Button onClick={executePreview} loading={loading} className="shrink-0">
                <Play aria-hidden="true" className="mr-1.5 size-3.5" />
                运行
              </Button>
            </div>
          ) : null}
        </LayerCard.Well>
      </LayerCard>

      <div className="grid grid-cols-1 gap-basalt-layout xl:grid-cols-12 xl:items-start">
        <SectionRule title="外部调用示例 (cURL)" className="min-w-0 xl:col-span-5">
          <CodeBlock title={`GET /api/v1/memories/${relativeEndpointPath}`}>
            {curlCommand}
          </CodeBlock>
        </SectionRule>

        <SectionRule
          title="实时返回结果"
          className="min-w-0 xl:col-span-7"
          actions={
            statusMs !== null ? (
              <Badge tone="success" variant="soft">
                200 OK · {statusMs} ms
              </Badge>
            ) : null
          }
        >
          {error ? (
            <Banner tone="danger" title="请求返回错误" description={error} />
          ) : loading || !responseJson ? (
            <JsonResponseSkeleton />
          ) : (
            <CodeBlock title="application/json" lineNumbers>
              {responseJson}
            </CodeBlock>
          )}
        </SectionRule>
      </div>
    </div>
  );
}
