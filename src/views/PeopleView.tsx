import { Badge, Button, Field, Input, LayerCard } from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
import { Code } from "@nocoo/basalt/components/code";
import { Empty } from "@nocoo/basalt/components/empty";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import { SectionRule } from "@nocoo/basalt/components/section-rule";
import { Check, Pencil, RefreshCw, ShieldCheck, Users, X } from "@nocoo/basalt/icons";
import { type FormEvent, useState } from "react";
import { PeopleSkeletonGrid } from "../components/PageSkeletons.tsx";
import { PhotoFrame } from "../components/PhotoFrame.tsx";
import { type PersonRecord, formatRelationshipLabel } from "../models/album.ts";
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
    <LayerCard className="flex flex-col justify-between gap-basalt-space-md">
      <div className="space-y-3">
        <div className="flex items-start gap-3">
          <div className="size-16 shrink-0 overflow-hidden rounded-md border border-basalt-border">
            {person.coverPhoto ? (
              <PhotoFrame photo={person.coverPhoto} desiredSize="thumb" className="size-full" />
            ) : (
              <div className="flex size-full items-center justify-center bg-basalt-muted/40 text-basalt-muted-foreground">
                <Users aria-hidden="true" className="size-5" />
              </div>
            )}
          </div>

          <div className="min-w-0 flex-1 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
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
            <div className="flex flex-wrap items-center gap-1.5">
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

        {editing ? (
          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-basalt-space-sm">
            <LayerCard.Well className="space-y-basalt-space-sm p-basalt-space-md">
              <Field
                label="相册展示昵称（display_name）"
                hint="留空则自动回退至模型角色提示；保存后立即刷新全部故事与中文搜索。"
              >
                <Input
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder={person.roleHint ?? "输入亲切昵称，例如「小团子」"}
                  maxLength={64}
                />
              </Field>
              <Field
                label="对外记忆 API 脱敏别名（external_alias）"
                hint="外部 Agent 调用 /api/v1/memories/* 时默认输出此别名（留空回退至角色提示，永不泄露私人昵称）。"
              >
                <Input
                  value={externalAlias}
                  onChange={(e) => setExternalAlias(e.target.value)}
                  placeholder={person.roleHint ?? "例如「小朋友」「伴侣」"}
                  maxLength={64}
                />
              </Field>
              <Field label="关系标签（relationship）">
                <Input
                  value={relationship}
                  onChange={(e) => setRelationship(e.target.value)}
                  placeholder="child / partner / elder / friend"
                  maxLength={32}
                />
              </Field>

              <div className="space-y-1 rounded-sm bg-basalt-muted/40 p-2.5 text-basalt-xs text-basalt-muted-foreground">
                <div>
                  相册实时预览：
                  <span className="font-medium text-basalt-foreground">
                    「和 {previewDisplay} 在公园散步的午后」
                  </span>
                </div>
                <div>
                  对外 API 预览：
                  <span className="font-medium text-basalt-foreground">
                    「和 {previewExternal} 在公园散步的午后」
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-1">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => setEditing(false)}
                >
                  <X aria-hidden="true" className="mr-1 size-3.5" />
                  取消
                </Button>
                <Button size="sm" type="submit" loading={saving}>
                  <Check aria-hidden="true" className="mr-1 size-3.5" />
                  保存并重建索引
                </Button>
              </div>
            </LayerCard.Well>
          </form>
        ) : null}
      </div>

      {!editing ? (
        samples.length > 0 ? (
          <div className="grid grid-cols-4 gap-1.5">
            {samples.map((photo) => (
              <PhotoFrame
                key={photo.localId}
                photo={photo}
                desiredSize="thumb"
                className="aspect-square rounded-sm"
              />
            ))}
          </div>
        ) : (
          <div className="flex h-16 items-center justify-center rounded-sm border border-dashed border-basalt-border/60 bg-basalt-muted/20 text-basalt-xs text-basalt-muted-foreground">
            暂无关联示例照片
          </div>
        )
      ) : null}
    </LayerCard>
  );
}

export function PeopleView() {
  const compact = useCompactViewport();
  const { people, loading, error, savingIds, updatePerson, refresh } = usePeopleDirectory();

  return (
    <div className="space-y-basalt-space-lg">
      {!compact ? (
        <PageHeader
          title="人物与角色映射"
          description="将大模型识别的通用角色（如「孩子」「家人」）动态映射为您习惯的相册昵称与对外 API 脱敏别名。"
          actions={
            <Button size="sm" variant="secondary" onClick={refresh}>
              <RefreshCw aria-hidden="true" className="mr-1.5 size-3.5" />
              刷新
            </Button>
          }
        />
      ) : (
        <div className="flex items-center justify-end">
          <Button size="sm" variant="secondary" onClick={refresh}>
            <RefreshCw aria-hidden="true" className="mr-1.5 size-3.5" />
            刷新
          </Button>
        </div>
      )}

      <Banner
        tone="info"
        size="sm"
        icon={<ShieldCheck aria-hidden="true" className="size-4" />}
        title="双通道动态渲染，改名零重算大模型"
        description="数据库中的故事与描述均使用 {{p:id}} 占位符存储。修改昵称后会即时生效于全部页面，并原子化更新相册与对外脱敏两套 CJK FTS5 索引。"
      />

      {error ? (
        <Banner
          tone="danger"
          title="加载人物列表失败"
          description={error}
          action={<Banner.Action onClick={refresh}>重试</Banner.Action>}
        />
      ) : null}

      <section className="space-y-basalt-space-sm">
        <SectionRule
          title="人物目录"
          actions={
            <span className="text-basalt-xs tabular-nums text-basalt-muted-foreground">
              共 {people.length} 位角色 / 人物
            </span>
          }
        />

        {loading && people.length === 0 ? (
          <PeopleSkeletonGrid count={4} />
        ) : people.length === 0 ? (
          <LayerCard>
            <Empty
              title="暂无人物记录"
              description="完成照片同步后，系统会自动汇聚识别到的角色与人物聚类。"
              icon={<Users aria-hidden="true" className="size-5" />}
            />
          </LayerCard>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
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
      </section>
    </div>
  );
}
