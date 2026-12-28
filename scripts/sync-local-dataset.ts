import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { BridgeCloudClient } from "./bridge-client.ts";
import type { RawExp4Bench, RawPhotoItem, RawV3Results, SyncPolicy } from "./dataset-mapper.ts";
import { executeDatasetSync } from "./sync-runner.ts";

interface BridgeStateFile {
  deviceId: string;
  bridgeSecret: string;
}

const DEFAULT_DATASET_DIR = resolve(
  homedir(),
  ".gemini/antigravity/brain/1c0c2079-f4b1-46c6-af40-55e041c99614/scratch/dataset",
);
const DEFAULT_BRIDGE_STATE = resolve(
  homedir(),
  "Library/Application Support/PickyBridge/state.json",
);

async function main() {
  const cloudUrl = (process.env.PICKY_CLOUD_URL ?? "https://picky.dev.hexly.ai").replace(
    /\/+$/,
    "",
  );
  const bridgeKey = process.env.PICKY_BRIDGE_KEY?.trim() ?? "";
  const bridgePublicUrl =
    process.env.PICKY_BRIDGE_PUBLIC_URL ?? "https://picky-bridge.dev.hexly.ai";
  const datasetDir = process.env.PICKY_DATASET_DIR ?? DEFAULT_DATASET_DIR;
  const bridgeStatePath = process.env.PICKY_BRIDGE_STATE_PATH ?? DEFAULT_BRIDGE_STATE;

  const client = new BridgeCloudClient({
    cloudUrl,
    bridgeKey,
    cfAccessClientId: process.env.CF_ACCESS_CLIENT_ID,
    cfAccessClientSecret: process.env.CF_ACCESS_CLIENT_SECRET,
  });

  let registeredDeviceId: string | undefined;
  if (existsSync(bridgeStatePath)) {
    const state = JSON.parse(readFileSync(bridgeStatePath, "utf8")) as BridgeStateFile;
    if (state.deviceId && state.bridgeSecret) {
      await client.registerDevice({
        device_id: state.deviceId,
        bridge_url: bridgePublicUrl,
        bridge_secret: state.bridgeSecret,
      });
      registeredDeviceId = state.deviceId;
      console.log(`[sync] 已注册本机 PickyBridge: ${state.deviceId} -> ${bridgePublicUrl}`);
    }
  }

  const photos = JSON.parse(
    readFileSync(resolve(datasetDir, "photos.json"), "utf8"),
  ) as RawPhotoItem[];
  const v3 = JSON.parse(
    readFileSync(resolve(datasetDir, "v3_results.json"), "utf8"),
  ) as RawV3Results;
  const exp4Path = resolve(datasetDir, "exp4_magpie_bench.json");
  const exp4 = existsSync(exp4Path)
    ? (JSON.parse(readFileSync(exp4Path, "utf8")) as RawExp4Bench)
    : undefined;

  // Default tier showcase for newly created days (overridden by existing cloud policies when present):
  // - 2026-12-26 (8 photos: 6 documents + 2 people): `none` (local Mac Bridge only)
  // - 2026-12-13, 2026-12-16: `thumb_only` (512px lightweight cloud preview)
  // - remaining days: `hd_preview` (512px + 1024px cloud previews)
  const localDefaultPolicies: Record<string, SyncPolicy> = {
    "2026-12-26": "none",
    "2026-12-13": "thumb_only",
    "2026-12-16": "thumb_only",
  };

  const summary = await executeDatasetSync({
    client,
    datasetDir,
    photos,
    v3,
    exp4,
    localDefaultPolicies,
    defaultPolicy: "hd_preview",
    deviceId: registeredDeviceId,
    onProgress: (msg) => console.log(msg),
  });

  console.log("[sync] 全量同步完成:", JSON.stringify(summary));
}

main().catch((err) => {
  console.error("[sync] Fatal:", err);
  process.exit(1);
});
