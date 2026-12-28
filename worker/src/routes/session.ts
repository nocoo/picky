import * as v from "valibot";
import { decryptSecret, encryptSecret, mintBridgeSessionToken } from "../crypto.ts";
import { errorJson } from "../errors.ts";
import type { AccessUser, Env } from "../types.ts";

export const BRIDGE_SESSION_TTL_SEC = 24 * 60 * 60;

const ALLOWED_BRIDGE_HOSTS = new Set(["picky-bridge.dev.hexly.ai", "localhost", "127.0.0.1"]);

export function validateBridgeUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_BRIDGE_HOSTS.has(host)) return null;
  return parsed.origin;
}

const BridgeRegisterSchema = v.object({
  device_id: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
  bridge_url: v.pipe(
    v.string(),
    v.trim(),
    v.check(
      (val) => validateBridgeUrl(val) !== null,
      "bridge_url must be an allowed local HTTPS bridge origin",
    ),
  ),
  bridge_secret: v.pipe(v.string(), v.minLength(32), v.maxLength(512)),
});

interface BridgeDeviceRow {
  device_id: string;
  bridge_url: string;
  secret_ciphertext: string;
  last_seen_at: number;
}

export async function handleBridgeRegister(request: Request, env: Env): Promise<Response> {
  if (!env.BRIDGE_SECRET_ENC_KEY || env.BRIDGE_SECRET_ENC_KEY.length < 16) {
    return errorJson("CONFIG_ERROR", "Bridge encryption key is not configured", 503);
  }
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return errorJson("BAD_REQUEST", "Invalid JSON payload", 400);
  }
  const parsed = v.safeParse(BridgeRegisterSchema, rawBody);
  if (!parsed.success) {
    return errorJson("VALIDATION_ERROR", parsed.issues[0]?.message ?? "Invalid payload", 400);
  }

  const normalizedOrigin = validateBridgeUrl(parsed.output.bridge_url);
  if (!normalizedOrigin) {
    return errorJson("VALIDATION_ERROR", "bridge_url must be an allowed local HTTPS origin", 400);
  }

  const now = Math.floor(Date.now() / 1000);
  const ciphertext = await encryptSecret(parsed.output.bridge_secret, env.BRIDGE_SECRET_ENC_KEY);

  await env.DB.prepare(
    `INSERT INTO bridge_devices (device_id, bridge_url, secret_ciphertext, last_seen_at, rotated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(device_id) DO UPDATE SET
       bridge_url = excluded.bridge_url,
       secret_ciphertext = excluded.secret_ciphertext,
       last_seen_at = excluded.last_seen_at,
       rotated_at = excluded.rotated_at`,
  )
    .bind(parsed.output.device_id, normalizedOrigin, ciphertext, now, now)
    .run();

  return Response.json({
    registered: true,
    deviceId: parsed.output.device_id,
    bridgeUrl: normalizedOrigin,
    rotatedAt: now,
  });
}

export async function handleGetSession(user: AccessUser, env: Env): Promise<Response> {
  const row = await env.DB.prepare(
    "SELECT device_id, bridge_url, secret_ciphertext, last_seen_at FROM bridge_devices ORDER BY last_seen_at DESC LIMIT 1",
  ).first<BridgeDeviceRow>();

  if (!row) {
    return Response.json({
      user: { email: user.email, name: user.name },
      environment: env.ENVIRONMENT,
      bridge: { registered: false },
    });
  }

  if (!env.BRIDGE_SECRET_ENC_KEY || env.BRIDGE_SECRET_ENC_KEY.length < 16) {
    return Response.json({
      user: { email: user.email, name: user.name },
      environment: env.ENVIRONMENT,
      bridge: {
        registered: true,
        available: false,
        deviceId: row.device_id,
        bridgeUrl: row.bridge_url,
        error: "CONFIG_ERROR",
      },
    });
  }

  let plaintextSecret: string;
  try {
    plaintextSecret = await decryptSecret(row.secret_ciphertext, env.BRIDGE_SECRET_ENC_KEY);
  } catch {
    return Response.json({
      user: { email: user.email, name: user.name },
      environment: env.ENVIRONMENT,
      bridge: {
        registered: true,
        available: false,
        deviceId: row.device_id,
        bridgeUrl: row.bridge_url,
        error: "DECRYPT_FAILED",
      },
    });
  }

  const expiresAt = Math.floor(Date.now() / 1000) + BRIDGE_SESSION_TTL_SEC;
  const sessionToken = await mintBridgeSessionToken(
    { sub: user.email, deviceId: row.device_id, exp: expiresAt },
    plaintextSecret,
  );
  return Response.json({
    user: { email: user.email, name: user.name },
    environment: env.ENVIRONMENT,
    bridge: {
      registered: true,
      available: true,
      deviceId: row.device_id,
      bridgeUrl: row.bridge_url,
      sessionToken,
      expiresAt,
    },
  });
}
