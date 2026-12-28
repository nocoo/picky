import * as v from "valibot";

export interface BridgeClientConfig {
  readonly cloudUrl: string;
  readonly bridgeKey: string;
  readonly cfAccessClientId?: string;
  readonly cfAccessClientSecret?: string;
  readonly fetchImpl?: typeof fetch;
}

export class BridgeClientError extends Error {
  readonly code: string;
  readonly status?: number;

  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "BridgeClientError";
    this.code = code;
    this.status = status;
  }
}

const SyncPolicyValueSchema = v.picklist(["inherit", "none", "thumb_only", "hd_preview"]);

const RegisterResponseSchema = v.object({
  registered: v.literal(true),
  deviceId: v.pipe(v.string(), v.minLength(1)),
});

const SyncPoliciesResponseSchema = v.object({
  policies: v.pipe(
    v.record(v.string(), SyncPolicyValueSchema),
    v.check((val) => !Array.isArray(val), "policies must be a plain object"),
  ),
});

const UploadMediaResponseSchema = v.object({
  uploaded: v.literal(true),
  key: v.pipe(v.string(), v.minLength(1)),
  size: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

const IngestResponseSchema = v.object({
  ok: v.literal(true),
  counts: v.pipe(
    v.record(v.string(), v.pipe(v.number(), v.integer(), v.minValue(0))),
    v.check((val) => !Array.isArray(val), "counts must be a plain object"),
  ),
});

export function buildBridgeHeaders(config: BridgeClientConfig): Record<string, string> {
  const trimmedUrl = config.cloudUrl.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    throw new BridgeClientError("INVALID_URL", `Invalid cloudUrl: ${config.cloudUrl}`);
  }
  if (parsed.protocol !== "https:") {
    throw new BridgeClientError("INVALID_URL", "cloudUrl must use https://");
  }

  const key = config.bridgeKey.trim();
  if (!key) {
    throw new BridgeClientError("MISSING_BRIDGE_KEY", "PICKY_BRIDGE_KEY is required");
  }

  const cid = config.cfAccessClientId?.trim() ?? "";
  const csec = config.cfAccessClientSecret?.trim() ?? "";
  if (Boolean(cid) !== Boolean(csec)) {
    throw new BridgeClientError(
      "INCOMPLETE_SERVICE_TOKEN",
      "Both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must be set together",
    );
  }

  const isLocalDev = parsed.hostname.toLowerCase().endsWith(".dev.hexly.ai");
  if (!isLocalDev && !cid) {
    throw new BridgeClientError(
      "MISSING_SERVICE_TOKEN",
      "Production Cloudflare Access requires CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET",
    );
  }

  const headers: Record<string, string> = {
    "x-picky-bridge-key": key,
  };
  if (cid) {
    headers["cf-access-client-id"] = cid;
    headers["cf-access-client-secret"] = csec;
  }
  return headers;
}

export class BridgeCloudClient {
  private readonly baseUrl: string;
  private readonly baseHeaders: Record<string, string>;
  private readonly fetchFn: typeof fetch;

  constructor(config: BridgeClientConfig) {
    this.baseHeaders = buildBridgeHeaders(config);
    this.baseUrl = config.cloudUrl.trim().replace(/\/+$/, "");
    this.fetchFn = config.fetchImpl ?? fetch;
  }

  private async requestJson(
    path: string,
    init: { method: string; headers?: Record<string, string>; body?: BodyInit },
  ): Promise<unknown> {
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      method: init.method,
      redirect: "manual",
      headers: {
        ...this.baseHeaders,
        ...init.headers,
      },
      body: init.body,
    });

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location") ?? "(unknown)";
      throw new BridgeClientError(
        "UNEXPECTED_REDIRECT",
        `Unexpected HTTP ${res.status} redirect to ${loc} (check Cloudflare Access Service Token)`,
        res.status,
      );
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    const rawText = await res.text();
    if (!contentType.includes("application/json")) {
      throw new BridgeClientError(
        "NON_JSON_RESPONSE",
        `Expected JSON response from ${path}, got HTTP ${res.status} (${contentType || "unknown"}): ${rawText.slice(0, 160)}`,
        res.status,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw new BridgeClientError(
        "INVALID_JSON",
        `Malformed JSON from ${path} (HTTP ${res.status})`,
        res.status,
      );
    }

    if (!res.ok) {
      throw new BridgeClientError(
        "HTTP_ERROR",
        `Request ${init.method} ${path} failed (${res.status}): ${rawText.slice(0, 240)}`,
        res.status,
      );
    }
    return parsed;
  }

  async registerDevice(payload: {
    device_id: string;
    bridge_url: string;
    bridge_secret: string;
    library_id?: string | null;
  }): Promise<{ registered: true; deviceId: string }> {
    const raw = await this.requestJson("/api/bridge/register", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const parsed = v.safeParse(RegisterResponseSchema, raw);
    if (!parsed.success || parsed.output.deviceId !== payload.device_id) {
      throw new BridgeClientError(
        "REGISTER_FAILED",
        `Bridge register acknowledgement mismatch for device ${payload.device_id}`,
      );
    }
    return parsed.output;
  }

  async getSyncPolicies(): Promise<
    Record<string, "inherit" | "none" | "thumb_only" | "hd_preview">
  > {
    const raw = await this.requestJson("/api/bridge/sync-policies", { method: "GET" });
    if (
      typeof raw !== "object" ||
      raw === null ||
      Array.isArray((raw as Record<string, unknown>).policies)
    ) {
      throw new BridgeClientError(
        "INVALID_RESPONSE",
        "Invalid /api/bridge/sync-policies response: policies must be a plain object",
      );
    }
    const parsed = v.safeParse(SyncPoliciesResponseSchema, raw);
    if (!parsed.success) {
      throw new BridgeClientError(
        "INVALID_RESPONSE",
        `Invalid /api/bridge/sync-policies response: ${parsed.issues[0]?.message ?? "schema error"}`,
      );
    }
    return parsed.output.policies;
  }

  async uploadMedia(
    key: string,
    bytes: Uint8Array,
    contentType: "image/jpeg" | "image/webp" | "image/png",
  ): Promise<{ uploaded: true; key: string; size: number }> {
    const raw = await this.requestJson(`/api/bridge/media/${key}`, {
      method: "PUT",
      headers: { "content-type": contentType },
      body: bytes as unknown as BodyInit,
    });
    const parsed = v.safeParse(UploadMediaResponseSchema, raw);
    if (!parsed.success || parsed.output.key !== key || parsed.output.size !== bytes.byteLength) {
      throw new BridgeClientError(
        "UPLOAD_FAILED",
        `Upload acknowledgement mismatch for ${key} (expected ${bytes.byteLength} bytes)`,
      );
    }
    return parsed.output;
  }

  async ingestBatch(payload: Record<string, unknown>): Promise<{
    ok: true;
    counts: Record<string, number>;
  }> {
    const raw = await this.requestJson("/api/bridge/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (
      typeof raw !== "object" ||
      raw === null ||
      Array.isArray((raw as Record<string, unknown>).counts)
    ) {
      throw new BridgeClientError(
        "INGEST_FAILED",
        "Invalid /api/bridge/ingest response: counts must be a plain object",
      );
    }
    const parsed = v.safeParse(IngestResponseSchema, raw);
    if (!parsed.success) {
      throw new BridgeClientError(
        "INGEST_FAILED",
        `Invalid /api/bridge/ingest response: ${parsed.issues[0]?.message ?? "schema error"}`,
      );
    }
    return parsed.output;
  }
}
