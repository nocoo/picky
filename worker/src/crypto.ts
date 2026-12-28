const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(input: string): Uint8Array {
  const padded =
    input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

async function importAesKey(passphrase: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(passphrase));
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

export async function encryptSecret(plaintext: string, passphrase: string): Promise<string> {
  if (passphrase.length < 16) {
    throw new Error("Encryption key must be at least 16 characters");
  }
  const key = await importAesKey(passphrase);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(plaintext),
  );
  return `v1.${toBase64Url(iv)}.${toBase64Url(new Uint8Array(cipher))}`;
}

export async function decryptSecret(envelope: string, passphrase: string): Promise<string> {
  const parts = envelope.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") {
    throw new Error("Invalid ciphertext envelope");
  }
  const key = await importAesKey(passphrase);
  const iv = fromBase64Url(parts[1] ?? "");
  const cipher = fromBase64Url(parts[2] ?? "");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: iv as BufferSource },
    key,
    cipher as BufferSource,
  );
  return decoder.decode(plain);
}

export interface BridgeSessionClaims {
  sub: string;
  deviceId: string;
  exp: number;
}

async function hmacSha256(message: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return toBase64Url(new Uint8Array(sig));
}

export async function mintBridgeSessionToken(
  claims: BridgeSessionClaims,
  bridgeSecret: string,
): Promise<string> {
  const payload = toBase64Url(encoder.encode(JSON.stringify(claims)));
  const sig = await hmacSha256(payload, bridgeSecret);
  return `${payload}.${sig}`;
}

export async function verifyBridgeSessionToken(
  token: string,
  bridgeSecret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<BridgeSessionClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (!payload || !sig) return null;
  const expected = await hmacSha256(payload, bridgeSecret);
  if (!(await constantTimeEqual(sig, expected))) return null;
  try {
    const parsed = JSON.parse(
      decoder.decode(fromBase64Url(payload)),
    ) as Partial<BridgeSessionClaims>;
    if (
      typeof parsed.sub !== "string" ||
      !parsed.sub ||
      typeof parsed.deviceId !== "string" ||
      !parsed.deviceId ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= nowSec
    ) {
      return null;
    }
    return { sub: parsed.sub, deviceId: parsed.deviceId, exp: parsed.exp };
  } catch {
    return null;
  }
}
