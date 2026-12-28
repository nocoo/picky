import { Button, LayerCard } from "@nocoo/basalt";
import { Empty } from "@nocoo/basalt/components/empty";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import { Sparkles, Trash2 } from "@nocoo/basalt/icons";
import { Link } from "react-router";
import { useCompactViewport } from "../viewmodels/ViewportContext.tsx";

export function M5PendingView({ section }: { section: "curation" | "staging" }) {
  const compact = useCompactViewport();
  const isCuration = section === "curation";
  return (
    <div className="space-y-basalt-layout">
      {!compact ? (
        <PageHeader
          title={isCuration ? "精选整理" : "待删队列"}
          description={
            isCuration
              ? "相似连拍多留审片、1:1 人脸放大与 Blink Diff 快捷键工作台（即将于 M5 接入）。"
              : "跨端暂存待删集合与 Mac Bridge 单次安全提交至 Apple Photos 最近删除（即将于 M5 接入）。"
          }
        />
      ) : null}
      <LayerCard>
        <Empty
          title={isCuration ? "精选整理暗房工作台 · M5 接入中" : "待删队列与安全提交 · M5 接入中"}
          description="M4 已完整打通时光回忆、单日剧场、人物昵称映射与 Day-Memory API；下一步 M5 将接入快捷键暗房审片与跨端删除链路。"
          icon={
            isCuration ? (
              <Sparkles aria-hidden="true" className="size-5" />
            ) : (
              <Trash2 aria-hidden="true" className="size-5" />
            )
          }
          action={
            <Button asChild size="sm" variant="secondary">
              <Link to="/">返回时光回忆</Link>
            </Button>
          }
        />
      </LayerCard>
    </div>
  );
}
