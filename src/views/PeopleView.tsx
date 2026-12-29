import { Badge, Button, Field, Input, LayerCard } from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
import { Code } from "@nocoo/basalt/components/code";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import { SectionRule } from "@nocoo/basalt/components/section-rule";
import { Check, Pencil, RefreshCw, Users, X } from "@nocoo/basalt/icons";
import { type FormEvent, useState } from "react";
import { PeopleSkeletonGrid } from "../components/PageSkeletons.tsx";
import { PhotoFrame } from "../components/PhotoFrame.tsx";
import { type PersonRecord, formatRelationshipLabel } from "../models/album.ts";
import { computeMasonryAspectRatio, distributeMiniWaterfallColumns } from "../models/masonry.ts";
import { useCompactViewport } from "../viewmodels/ViewportContext.tsx";
import { type PersonEditPayload, usePeopleDirectory } from "../viewmodels/usePeopleDirectory.ts";

interface EditSnapshot {
  readonly displayName: string;
  readonly externalAlias: string;
  readonly relationship: string;
}

function normalizeOptional(raw: string): string | null {
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function PersonCard({
  person,
  saving,
  onSave,
}: {
  person: PersonRecord;
  saving: boolean;
  onSave: (personId: number, payload: PersonEditPayload) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [initial, setInitial] = useState<EditSnapshot>({
    displayName: "",
    externalAlias: "",
    relationship: "",
  });
  const [displayName, setDisplayName] = useState(person.displayName ?? "");
  const [externalAlias, setExternalAlias] = useState(person.externalAlias ?? "");
  const [relationship, setRelationship] = useState(person.relationship ?? "");

  const startEdit = () => {
    const snap: EditSnapshot = {
      displayName: person.displayName ?? "",
      externalAlias: person.externalAlias ?? "",
      relationship: person.relationship ?? "",
    };
    setInitial(snap);
    setDisplayName(snap.displayName);
    setExternalAlias(snap.externalAlias);
    setRelationship(snap.relationship);
    setEditing(true);
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const nextDisplay = normalizeOptional(displayName);
    const nextExternal = normalizeOptional(externalAlias);
    const nextRel = normalizeOptional(relationship);

    const payload: {
      display_name?: string | null;
      external_alias?: string | null;
      relationship?: string | null;
    } = {};

    if (nextDisplay !== normalizeOptional(initial.displayName)) {
      payload.display_name = nextDisplay;
    }
    if (nextExternal !== normalizeOptional(initial.externalAlias)) {
      payload.external_alias = nextExternal;
    }
    if (nextRel !== normalizeOptional(initial.relationship)) {
      payload.relationship = nextRel;
    }

    if (Object.keys(payload).length === 0) {
      setEditing(false);
      return;
    }

    const ok = await onSave(person.id, payload);
    if (ok) {
      setEditing(false);
    }
  };

  // Match strict backend privacy rules: external preview NEVER falls back to private displayName.
  const previewDisplay = displayName.trim() || person.roleHint || `未命名 #${person.id}`;
  const previewExternal = externalAlias.trim() || person.roleHint || `未命名 #${person.id}`;
  const samples = person.samplePhotos.slice(0, 4);

  return (
    <LayerCard>
      <LayerCard.Body className="flex flex-1 flex-col justify-between gap-basalt-card">
        <div className="flex items-start gap-basalt-layout-sm">
          <div className="size-16 shrink-0 overflow-hidden rounded-basalt-md border border-basalt-border">
            {person.coverPhoto ? (
              <PhotoFrame
                photo={person.coverPhoto}
                desiredSize="thumb"
                compactPlaceholder
                className="size-full"
                imgClassName="size-full object-contain"
              />
            ) : (
              <div className="flex size-full items-center justify-center bg-basalt-muted/40 text-basalt-muted-foreground">
                <Users aria-hidden="true" className="size-5" />
              </div>
            )}
          </div>

          <div className="min-w-0 flex-1 space-y-basalt-space-md">
            <div className="flex items-center justify-between gap-basalt-space-lg">
              <h3 className="truncate text-basalt-lg font-semibold text-basalt-foreground">
                {person.effectiveDisplayLabel}
              </h3>
              {!editing ? (
                <Button size="sm" variant="ghost" onClick={startEdit} className="shrink-0">
                  <Pencil aria-hidden="true" className="mr-1 size-3.5" />
                  编辑昵称
                </Button>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-basalt-space-md">
              <Badge tone="neutral" variant="soft">
                识别角色：{person.roleHint ?? "未设定"}
              </Badge>
              <Badge tone="info" variant="soft">
                对外别名：{person.effectiveExternalLabel}
              </Badge>
              <Badge tone="neutral" variant="soft">
                关系：{formatRelationshipLabel(person.relationship)}
              </Badge>
            </div>
            <p className="text-basalt-xs tabular-nums text-basalt-muted-foreground">
              关联 {person.photoCount} 张照片 · 占位符 <Code>{`{{p:${person.id}}}`}</Code>
            </p>
          </div>
        </div>

        {!editing ? (
          samples.length > 0 ? (
            <div className="grid grid-cols-2 items-start gap-basalt-space-md">
              {distributeMiniWaterfallColumns(samples, 2).map((col, colIdx) => (
                <div key={colIdx} className="flex flex-col gap-basalt-space-md">
                  {col.map((photo) => {
                    const ratio = computeMasonryAspectRatio(photo.pixelWidth, photo.pixelHeight);
                    return (
                      <div
                        key={photo.localId}
                        className="w-full overflow-hidden rounded-basalt-sm bg-basalt-muted/40"
                        style={{ aspectRatio: String(ratio) }}
                      >
                        <PhotoFrame
                          photo={photo}
                          desiredSize="thumb"
                          compactPlaceholder
                          className="size-full"
                          imgClassName="size-full object-contain"
                        />
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          ) : (
            <div className="flex h-16 items-center justify-center rounded-basalt-sm border border-dashed border-basalt-border/60 bg-basalt-muted/20 text-basalt-xs text-basalt-muted-foreground">
              暂无关联示例照片
            </div>
          )
        ) : null}
      </LayerCard.Body>

      {editing ? (
        <LayerCard.Well>
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-basalt-layout">
            <Field label="展示昵称">
              <Input
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                placeholder={person.roleHint ?? "如：小团子"}
                maxLength={64}
              />
            </Field>
            <Field label="对外脱敏别名">
              <Input
                value={externalAlias}
                onChange={(e) => setExternalAlias(e.target.value)}
                placeholder={person.roleHint ?? "如：小朋友"}
                maxLength={64}
              />
            </Field>
            <Field label="关系">
              <Input
                value={relationship}
                onChange={(e) => setRelationship(e.target.value)}
                placeholder="child / partner / elder / friend"
                maxLength={32}
              />
            </Field>

            <div className="space-y-basalt-space-sm rounded-basalt-sm border border-basalt-border/60 bg-basalt-secondary/60 p-basalt-card-sm text-basalt-xs text-basalt-muted-foreground">
              <div>
                相册：<span className="font-medium text-basalt-foreground">{previewDisplay}</span>
              </div>
              <div>
                API：<span className="font-medium text-basalt-foreground">{previewExternal}</span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-basalt-space-lg">
              <Button size="sm" variant="ghost" disabled={saving} onClick={() => setEditing(false)}>
                <X aria-hidden="true" className="mr-1 size-3.5" />
                取消
              </Button>
              <Button size="sm" type="submit" loading={saving}>
                <Check aria-hidden="true" className="mr-1 size-3.5" />
                保存
              </Button>
            </div>
          </form>
        </LayerCard.Well>
      ) : null}
    </LayerCard>
  );
}

export function PeopleView() {
  const compact = useCompactViewport();
  const { people, loading, error, savingIds, updatePerson, refresh } = usePeopleDirectory();

  return (
    <div className="space-y-basalt-layout-lg">
      {!compact ? (
        <PageHeader
          title="人物"
          actions={
            <Button size="icon-sm" variant="secondary" aria-label="刷新" onClick={refresh}>
              <RefreshCw aria-hidden="true" className="size-3.5" />
            </Button>
          }
        />
      ) : (
        <div className="flex items-center justify-end">
          <Button size="icon-sm" variant="secondary" aria-label="刷新" onClick={refresh}>
            <RefreshCw aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      )}

      {error ? (
        <Banner
          tone="danger"
          title="加载人物列表失败"
          description={error}
          action={<Banner.Action onClick={refresh}>重试</Banner.Action>}
        />
      ) : null}

      <SectionRule
        title="人物目录"
        actions={
          <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">
            共 {people.length} 位角色 / 人物
          </span>
        }
      >
        {loading && people.length === 0 ? (
          <PeopleSkeletonGrid count={3} />
        ) : people.length === 0 ? (
          <LayerCard>
            <LayerCard.Empty
              title="暂无人物"
              icon={<Users aria-hidden="true" className="size-5" />}
            />
          </LayerCard>
        ) : (
          <div className="grid grid-cols-1 gap-basalt-layout md:grid-cols-2 xl:grid-cols-3">
            {people.map((person) => (
              <PersonCard
                key={person.id}
                person={person}
                saving={savingIds.has(person.id)}
                onSave={updatePerson}
              />
            ))}
          </div>
        )}
      </SectionRule>
    </div>
  );
}
