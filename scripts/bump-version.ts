import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const BRIDGE_VERSION_RE = /(public static let version = ")(\d+\.\d+\.\d+)(")/;

export type BumpKind = "patch" | "minor" | "major";

export interface SemverTuple {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

export function parseSemver(raw: string): SemverTuple | null {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    throw new Error(`Invalid semver comparison: '${a}' vs '${b}'`);
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  return pa.patch - pb.patch;
}

export function computeNextVersion(current: string, spec: string = "patch"): string {
  const parsed = parseSemver(current);
  if (!parsed) {
    throw new Error(`Invalid current version '${current}' (expected X.Y.Z)`);
  }
  if (spec === "major") return `${parsed.major + 1}.0.0`;
  if (spec === "minor") return `${parsed.major}.${parsed.minor + 1}.0`;
  if (spec === "patch") return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
  if (!parseSemver(spec)) {
    throw new Error(`Invalid version spec '${spec}' (use patch, minor, major, or X.Y.Z)`);
  }
  return spec.trim();
}

export function readRepoVersions(rootDir: string): {
  readonly packageVersion: string;
  readonly bridgeVersion: string;
} {
  const pkgPath = resolve(rootDir, "package.json");
  const bridgePath = resolve(rootDir, "bridge/Sources/BridgeCore/BridgeRouter.swift");

  const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: unknown };
  if (typeof pkg.version !== "string" || !parseSemver(pkg.version)) {
    throw new Error(`Invalid version in ${pkgPath}`);
  }
  const bridgeSrc = readFileSync(bridgePath, "utf-8");
  const match = BRIDGE_VERSION_RE.exec(bridgeSrc);
  if (!match?.[2]) {
    throw new Error(`Could not locate BridgeRouter.version in ${bridgePath}`);
  }
  return { packageVersion: pkg.version, bridgeVersion: match[2] };
}

export function syncVersionFiles(
  rootDir: string,
  nextVersion: string,
  options: { readonly dryRun?: boolean } = {},
): {
  readonly previousVersion: string;
  readonly nextVersion: string;
  readonly updatedFiles: readonly string[];
} {
  if (!parseSemver(nextVersion)) {
    throw new Error(`Invalid target version '${nextVersion}' (expected X.Y.Z)`);
  }
  const pkgPath = resolve(rootDir, "package.json");
  const bridgePath = resolve(rootDir, "bridge/Sources/BridgeCore/BridgeRouter.swift");

  const pkgRaw = readFileSync(pkgPath, "utf-8");
  const pkg = JSON.parse(pkgRaw) as { version?: unknown };
  if (typeof pkg.version !== "string" || !parseSemver(pkg.version)) {
    throw new Error(`Invalid current version in ${pkgPath}`);
  }
  const previousVersion = pkg.version;

  const pkgVersionLineRe = /^(\s*"version"\s*:\s*")\d+\.\d+\.\d+(",?)$/m;
  if (!pkgVersionLineRe.test(pkgRaw)) {
    throw new Error(`Failed to locate version field in ${pkgPath}`);
  }
  const nextPkgRaw = pkgRaw.replace(pkgVersionLineRe, `$1${nextVersion}$2`);

  const bridgeRaw = readFileSync(bridgePath, "utf-8");
  if (!BRIDGE_VERSION_RE.test(bridgeRaw)) {
    throw new Error(`Failed to locate BridgeRouter.version in ${bridgePath}`);
  }
  const nextBridgeRaw = bridgeRaw.replace(BRIDGE_VERSION_RE, `$1${nextVersion}$3`);

  if (!options.dryRun) {
    writeFileSync(pkgPath, nextPkgRaw, "utf-8");
    writeFileSync(bridgePath, nextBridgeRaw, "utf-8");
  }

  return {
    previousVersion,
    nextVersion,
    updatedFiles: ["package.json", "bridge/Sources/BridgeCore/BridgeRouter.swift"],
  };
}

function runCli(argv: readonly string[]): void {
  const rootDir = resolve(import.meta.dirname, "..");
  let dryRun = false;
  let checkOnly = false;
  let spec = "patch";
  let seenSpec = false;

  for (const arg of argv) {
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--check") {
      checkOnly = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: bun scripts/bump-version.ts [patch|minor|major|X.Y.Z] [--dry-run|--check]",
      );
      return;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!seenSpec) {
      spec = arg;
      seenSpec = true;
    } else {
      throw new Error(`Unexpected extra argument: ${arg}`);
    }
  }

  const current = readRepoVersions(rootDir);

  if (checkOnly) {
    if (current.packageVersion !== current.bridgeVersion) {
      throw new Error(
        `Version mismatch: package.json=${current.packageVersion} vs BridgeRouter.swift=${current.bridgeVersion}`,
      );
    }
    console.log(`✔ version synced: v${current.packageVersion}`);
    return;
  }

  const next = computeNextVersion(current.packageVersion, spec);
  const res = syncVersionFiles(rootDir, next, { dryRun });
  if (dryRun) {
    console.log(`[dry-run] ${res.previousVersion} -> ${res.nextVersion}`);
  } else {
    console.log(`Bumped version: ${res.previousVersion} -> ${res.nextVersion}`);
    for (const f of res.updatedFiles) {
      console.log(`  - ${f}`);
    }
  }
}

if (import.meta.main) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
