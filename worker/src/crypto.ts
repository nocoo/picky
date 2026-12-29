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

export interface BridgeDeleteGrantClaims {
  deviceId: string;
  jobId: number;
  executionToken: string;
  localIds: readonly string[];
  protectedIds: readonly string[];
  exp: number;
}

function compareUtf8Lex(a: string, b: string): number {
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  const len = Math.min(bytesA.length, bytesB.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (bytesA[i] ?? 0) - (bytesB[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return bytesA.length - bytesB.length;
}

async function sha256Base64Url(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return toBase64Url(new Uint8Array(digest));
}

export async function computeDeleteOutcomeDigest(params: {
  status: "completed" | "failed";
  deletedIds: readonly string[];
  skippedIds: readonly string[];
}): Promise<string> {
  const sortedDeleted = [...params.deletedIds].sort(compareUtf8Lex).join("\n");
  const sortedSkipped = [...params.skippedIds].sort(compareUtf8Lex).join("\n");
  const [deletedHash, skippedHash] = await Promise.all([
    sha256Base64Url(sortedDeleted),
    sha256Base64Url(sortedSkipped),
  ]);
  return sha256Base64Url(`delete-outcome-v1|${params.status}|${deletedHash}|${skippedHash}`);
}

export async function signBridgeDeleteGrant(
  claims: BridgeDeleteGrantClaims,
  bridgeSecret: string,
): Promise<string> {
  const sortedLocal = [...claims.localIds].sort(compareUtf8Lex).join("\n");
  const sortedProtected = [...claims.protectedIds].sort(compareUtf8Lex).join("\n");
  const [localHash, protectedHash] = await Promise.all([
    sha256Base64Url(sortedLocal),
    sha256Base64Url(sortedProtected),
  ]);
  const canonical = `delete-grant-v3|${claims.deviceId}|${claims.jobId}|${claims.executionToken}|${localHash}|${protectedHash}|${claims.exp}`;
  return hmacSha256(canonical, bridgeSecret);
}

export interface BridgeCompletionProofClaims {
  deviceId: string;
  jobId: number;
  executionToken: string;
  executionNonce: string;
  status: "completed" | "failed";
  executedAtMs: number;
  deletedIds: readonly string[];
  skippedIds: readonly string[];
}

export async function signBridgeCompletionProof(
  claims: BridgeCompletionProofClaims,
  bridgeSecret: string,
): Promise<string> {
  const sortedDeleted = [...claims.deletedIds].sort(compareUtf8Lex).join("\n");
  const sortedSkipped = [...claims.skippedIds].sort(compareUtf8Lex).join("\n");
  const [deletedHash, skippedHash] = await Promise.all([
    sha256Base64Url(sortedDeleted),
    sha256Base64Url(sortedSkipped),
  ]);
  const canonical = `completion-proof-v3|${claims.deviceId}|${claims.jobId}|${claims.executionToken}|${claims.executionNonce}|${claims.status}|${claims.executedAtMs}|${deletedHash}|${skippedHash}`;
  return hmacSha256(canonical, bridgeSecret);
}

export async function verifyBridgeCompletionProof(
  claims: BridgeCompletionProofClaims,
  signature: string,
  bridgeSecret: string,
): Promise<boolean> {
  if (
    !claims.deviceId ||
    claims.jobId <= 0 ||
    !claims.executionToken ||
    !claims.executionNonce ||
    !Number.isSafeInteger(claims.executedAtMs) ||
    claims.executedAtMs <= 0 ||
    !signature
  ) {
    return false;
  }
  const expected = await signBridgeCompletionProof(claims, bridgeSecret);
  return constantTimeEqual(signature, expected);
}

export interface BridgeReconcileProofClaims {
  deviceId: string;
  jobId: number;
  executionNonce: string;
  reconcileToken: string;
  libraryId: string;
  checkedAtMs: number;
  confirmedDeletedIds: readonly string[];
  remainingIds: readonly string[];
  verifiedSentinelIds?: readonly string[];
  exp: number;
}

export async function signBridgeReconcileProof(
  claims: BridgeReconcileProofClaims,
  bridgeSecret: string,
): Promise<string> {
  const sortedDeleted = [...claims.confirmedDeletedIds].sort(compareUtf8Lex).join("\n");
  const sortedRemaining = [...claims.remainingIds].sort(compareUtf8Lex).join("\n");
  const sortedSentinels = [...(claims.verifiedSentinelIds ?? [])].sort(compareUtf8Lex).join("\n");
  const [deletedHash, remainingHash, sentinelHash] = await Promise.all([
    sha256Base64Url(sortedDeleted),
    sha256Base64Url(sortedRemaining),
    sha256Base64Url(sortedSentinels),
  ]);
  const canonical = `reconcile-proof-v3|${claims.deviceId}|${claims.jobId}|${claims.executionNonce}|${claims.reconcileToken}|${claims.libraryId}|${claims.checkedAtMs}|${claims.exp}|${deletedHash}|${remainingHash}|${sentinelHash}`;
  return hmacSha256(canonical, bridgeSecret);
}

export async function verifyBridgeReconcileProof(
  claims: BridgeReconcileProofClaims,
  signature: string,
  bridgeSecret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (
    !claims.deviceId ||
    claims.jobId <= 0 ||
    !claims.executionNonce ||
    !claims.reconcileToken ||
    !claims.libraryId ||
    !Number.isSafeInteger(claims.checkedAtMs) ||
    claims.checkedAtMs <= 0 ||
    !signature ||
    claims.exp <= nowSec
  ) {
    return false;
  }
  const expected = await signBridgeReconcileProof(claims, bridgeSecret);
  return constantTimeEqual(signature, expected);
}

export interface BridgeOrganizePrepareStagedItem {
  readonly photoId: string;
  readonly thumbKey: string | null;
  readonly previewKey: string | null;
  readonly preserveThumb: boolean;
  readonly preservePreview: boolean;
}

export interface BridgeOrganizePrepareSeedPhotoItem {
  readonly localId: string;
  readonly assetHash: string;
  readonly dayKey: string;
  readonly isFavorite: number;
  readonly adjustmentsState: number;
  readonly canDelete: number;
  readonly syncedAt: number;
}

export interface BridgeOrganizePrepareProofClaims {
  readonly prepareId: string;
  readonly deviceId: string;
  readonly libraryId: string;
  readonly dayKey: string;
  readonly exp: number;
  readonly stagedMedia: readonly BridgeOrganizePrepareStagedItem[];
  readonly seedPhotos: readonly BridgeOrganizePrepareSeedPhotoItem[];
}

export async function signBridgeOrganizePrepareProof(
  claims: BridgeOrganizePrepareProofClaims,
  bridgeSecret: string,
): Promise<string> {
  const sortedStaged = claims.stagedMedia
    .map(
      (m) =>
        `${m.photoId}|${m.thumbKey ?? ""}|${m.previewKey ?? ""}|${m.preserveThumb ? 1 : 0}|${m.preservePreview ? 1 : 0}`,
    )
    .sort(compareUtf8Lex)
    .join("\n");
  const sortedSeed = claims.seedPhotos
    .map(
      (p) =>
        `${p.localId}|${p.assetHash}|${p.dayKey}|${p.isFavorite}|${p.adjustmentsState}|${p.canDelete}|${p.syncedAt}`,
    )
    .sort(compareUtf8Lex)
    .join("\n");
  const [stagedHash, seedHash] = await Promise.all([
    sha256Base64Url(sortedStaged),
    sha256Base64Url(sortedSeed),
  ]);
  const canonical = `organize-prepare-v1|${claims.prepareId}|${claims.deviceId}|${claims.libraryId}|${claims.dayKey}|${claims.exp}|${stagedHash}|${seedHash}`;
  return hmacSha256(canonical, bridgeSecret);
}

export async function verifyBridgeOrganizePrepareProof(
  claims: BridgeOrganizePrepareProofClaims,
  signature: string,
  bridgeSecret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (
    !claims.prepareId ||
    !claims.deviceId ||
    !claims.libraryId ||
    !claims.dayKey ||
    !Number.isSafeInteger(claims.exp) ||
    claims.exp <= nowSec ||
    !signature
  ) {
    return false;
  }
  const expected = await signBridgeOrganizePrepareProof(claims, bridgeSecret);
  return constantTimeEqual(signature, expected);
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
