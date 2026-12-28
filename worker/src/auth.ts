import { type JWTVerifyGetKey, createRemoteJWKSet, jwtVerify } from "jose";
import { constantTimeEqual } from "./crypto.ts";
import { errorJson } from "./errors.ts";
import type { AccessUser, Env } from "./types.ts";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const LOCAL_DEV_HOST = "picky.dev.hexly.ai";
const jwksByIssuer = new Map<string, JWTVerifyGetKey>();

type AccessKeyResolver = (issuer: string) => JWTVerifyGetKey;
let customAccessKeyResolver: AccessKeyResolver | null = null;

export function setAccessKeyResolverForTests(resolver: AccessKeyResolver | null): void {
  customAccessKeyResolver = resolver;
}

function resolveAccessKeys(issuer: string): JWTVerifyGetKey {
  if (customAccessKeyResolver) {
    return customAccessKeyResolver(issuer);
  }
  let keys = jwksByIssuer.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
    jwksByIssuer.set(issuer, keys);
  }
  return keys;
}

export function isLocalRequest(request: Request, env: Pick<Env, "ENVIRONMENT">): boolean {
  if (env.ENVIRONMENT !== "local" && env.ENVIRONMENT !== "test") {
    return false;
  }
  const hostname = new URL(request.url).hostname;
  const peer = request.headers.get("cf-connecting-ip");
  const loopbackPeer = peer === "127.0.0.1" || peer === "::1";
  if (LOOPBACK_HOSTS.has(hostname)) {
    return !peer || loopbackPeer;
  }
  return hostname === LOCAL_DEV_HOST && loopbackPeer;
}

function localUser(env: Env): AccessUser | Response {
  const email = env.LOCAL_USER_EMAIL.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) {
    return errorJson("CONFIG_ERROR", "Local identity is not configured", 503);
  }
  return { email, name: email.slice(0, email.indexOf("@")) };
}

export async function verifyAccessJwt(request: Request, env: Env): Promise<AccessUser | Response> {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) {
    return errorJson("UNAUTHORIZED", "Missing Cloudflare Access token", 401);
  }
  if (!/^[a-z0-9-]+$/.test(env.CF_ACCESS_TEAM_DOMAIN) || !env.CF_ACCESS_AUD) {
    return errorJson("CONFIG_ERROR", "Cloudflare Access is not configured", 503);
  }
  const issuer = `https://${env.CF_ACCESS_TEAM_DOMAIN}.cloudflareaccess.com`;
  try {
    const { payload } = await jwtVerify(token, resolveAccessKeys(issuer), {
      algorithms: ["RS256"],
      issuer,
      audience: env.CF_ACCESS_AUD,
      requiredClaims: ["exp", "iat", "sub", "email"],
    });
    if (
      typeof payload.sub !== "string" ||
      !payload.sub ||
      typeof payload.email !== "string" ||
      !/^[^@\s]+@[^@\s]+$/.test(payload.email)
    ) {
      return errorJson("UNAUTHORIZED", "Invalid Access identity", 401);
    }
    const email = payload.email.toLowerCase();
    return {
      email,
      name:
        typeof payload.name === "string" && payload.name
          ? payload.name
          : email.slice(0, email.indexOf("@")),
    };
  } catch {
    return errorJson("UNAUTHORIZED", "Invalid Access token", 401);
  }
}

function isOriginDenied(request: Request): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) {
    return false;
  }
  const origin = request.headers.get("origin");
  return (
    origin !== new URL(request.url).origin || request.headers.get("sec-fetch-site") === "cross-site"
  );
}

export async function authenticateUser(request: Request, env: Env): Promise<AccessUser | Response> {
  const user = isLocalRequest(request, env) ? localUser(env) : await verifyAccessJwt(request, env);
  if (user instanceof Response) {
    return user;
  }
  if (isOriginDenied(request)) {
    return errorJson("FORBIDDEN", "Invalid request origin", 403);
  }
  return user;
}

export async function authenticateBridge(request: Request, env: Env): Promise<Response | null> {
  const expected = env.BRIDGE_KEY.trim();
  if (!expected) {
    return errorJson("CONFIG_ERROR", "Bridge key is not configured", 503);
  }
  const provided = request.headers.get("x-picky-bridge-key")?.trim() ?? "";
  if (!provided || !(await constantTimeEqual(provided, expected))) {
    return errorJson("UNAUTHORIZED", "Invalid bridge credentials", 401);
  }
  return null;
}

export async function authenticateMemoryApi(request: Request, env: Env): Promise<Response | null> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorJson("FORBIDDEN", "Day-Memory API is read-only", 403);
  }
  const expected = env.MEMORY_API_KEY.trim();
  if (!expected) {
    return errorJson("CONFIG_ERROR", "Memory API key is not configured", 503);
  }
  const authHeader = request.headers.get("authorization") ?? "";
  const prefix = "Bearer ";
  if (!authHeader.startsWith(prefix)) {
    return errorJson("UNAUTHORIZED", "Missing Bearer token", 401);
  }
  const token = authHeader.slice(prefix.length).trim();
  if (!token || !(await constantTimeEqual(token, expected))) {
    return errorJson("UNAUTHORIZED", "Invalid Memory API key", 401);
  }
  return null;
}
