import { toast } from "@nocoo/basalt";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PatchPersonResponse, PeopleListResponse, PersonRecord } from "../models/album.ts";
import { apiFetch, isAbortError } from "./api-client.ts";

export interface PersonEditPayload {
  readonly display_name?: string | null;
  readonly external_alias?: string | null;
  readonly relationship?: string | null;
}

export function usePeopleDirectory() {
  const [people, setPeople] = useState<readonly PersonRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [savingIds, setSavingIds] = useState<ReadonlySet<number>>(new Set());

  const controllerRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  const loadPeople = useCallback(async () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const seq = seqRef.current + 1;
    seqRef.current = seq;

    setLoading(true);
    setError(null);
    try {
      const res = await apiFetch<PeopleListResponse>("/api/people", { signal: controller.signal });
      if (!controller.signal.aborted && seqRef.current === seq) {
        setPeople(res.people);
      }
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted || seqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : "加载人物列表失败");
    } finally {
      if (!controller.signal.aborted && seqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadPeople();
    return () => {
      controllerRef.current?.abort();
    };
  }, [loadPeople]);

  const updatePerson = useCallback(async (personId: number, payload: PersonEditPayload) => {
    setSavingIds((prev) => {
      const next = new Set(prev);
      next.add(personId);
      return next;
    });
    try {
      const res = await apiFetch<PatchPersonResponse>(`/api/people/${personId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
      // Invalidate any older in-flight GET /api/people and settle its loading state cleanly.
      seqRef.current += 1;
      controllerRef.current?.abort();
      setLoading(false);

      setPeople((prev) =>
        prev.map((item) =>
          item.id === personId
            ? {
                ...item,
                displayName: res.person.displayName,
                externalAlias: res.person.externalAlias,
                effectiveDisplayLabel: res.person.effectiveDisplayLabel,
                effectiveExternalLabel: res.person.effectiveExternalLabel,
                relationship: res.person.relationship,
                photoCount: res.person.photoCount,
              }
            : item,
        ),
      );
      const indexStatus =
        res.ftsDeferred || res.ftsRemaining > 0
          ? `对外别名「${res.person.effectiveExternalLabel}」；搜索索引正在后台队列同步${res.ftsRemaining > 0 ? `（待处理 ${res.ftsRemaining} 条）` : ""}。`
          : `对外别名「${res.person.effectiveExternalLabel}」，已同步刷新 ${res.ftsIndexed} 条检索索引。`;
      toast.success(`已更新为「${res.person.effectiveDisplayLabel}」`, {
        description: indexStatus,
      });
      return true;
    } catch (err) {
      toast.danger("保存人物昵称失败", {
        description: err instanceof Error ? err.message : "请检查输入后重试",
      });
      return false;
    } finally {
      setSavingIds((prev) => {
        const next = new Set(prev);
        next.delete(personId);
        return next;
      });
    }
  }, []);

  return {
    people,
    loading,
    error,
    savingIds,
    updatePerson,
    refresh: () => void loadPeople(),
  };
}
