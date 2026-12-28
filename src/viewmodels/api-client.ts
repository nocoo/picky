export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: unknown;

  constructor(message: string, status: number, code = "HTTP_ERROR", details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

export async function apiFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const contentType = res.headers.get("content-type") ?? "";
  let parsed: unknown = null;
  if (contentType.includes("application/json")) {
    try {
      parsed = await res.json();
    } catch (err) {
      if (isAbortError(err) || init?.signal?.aborted) {
        throw err instanceof Error ? err : new DOMException("Aborted", "AbortError");
      }
      parsed = null;
    }
  }
  if (init?.signal?.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }
  if (!res.ok) {
    const errObj =
      typeof parsed === "object" && parsed !== null
        ? (parsed as { error?: { code?: string; message?: string } }).error
        : undefined;
    throw new ApiError(
      errObj?.message ?? `请求失败（HTTP ${res.status}）`,
      res.status,
      errObj?.code ?? "HTTP_ERROR",
      parsed,
    );
  }
  if (parsed === null) {
    throw new ApiError(`接口 ${url} 返回了非 JSON 响应`, res.status, "INVALID_JSON");
  }
  return parsed as T;
}
