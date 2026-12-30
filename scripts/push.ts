import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import {
  compareSemver,
  computeNextVersion,
  readRepoVersions,
  syncVersionFiles,
} from "./bump-version.ts";

const VERSION_FILES = ["package.json", "bridge/Sources/BridgeCore/BridgeRouter.swift"] as const;

function git(rootDir: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd: rootDir,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function readGitPackageVersion(rootDir: string, ref: string): string | null {
  try {
    const raw = git(rootDir, ["show", `${ref}:package.json`]);
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : null;
  } catch {
    return null;
  }
}

function main(): void {
  const rootDir = resolve(import.meta.dirname, "..");
  const rawArgs = process.argv.slice(2);
  let bumpSpec: string | null = null;
  const pushArgs: string[] = [];
  let afterSeparator = false;

  for (const arg of rawArgs) {
    if (!afterSeparator && arg === "--") {
      afterSeparator = true;
      continue;
    }
    if (!afterSeparator && bumpSpec === null && !arg.startsWith("-")) {
      if (["patch", "minor", "major"].includes(arg) || /^\d+\.\d+\.\d+$/.test(arg)) {
        bumpSpec = arg;
        continue;
      }
    }
    pushArgs.push(arg);
  }

  const branch = git(rootDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (branch === "main") {
    const upstream = (() => {
      try {
        return git(rootDir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
      } catch {
        return "origin/main";
      }
    })();

    const localVersions = readRepoVersions(rootDir);
    if (localVersions.packageVersion !== localVersions.bridgeVersion) {
      throw new Error(
        `Version mismatch before push: package.json=${localVersions.packageVersion} vs BridgeRouter.swift=${localVersions.bridgeVersion}`,
      );
    }

    const remoteVersion = readGitPackageVersion(rootDir, upstream);
    const alreadyBumped =
      remoteVersion !== null && compareSemver(localVersions.packageVersion, remoteVersion) > 0;

    if (!alreadyBumped || bumpSpec !== null) {
      const stagedDirty = git(rootDir, ["diff", "--cached", "--name-only"]);
      const versionDirty = git(rootDir, ["status", "--porcelain", "--", ...VERSION_FILES]);
      if (stagedDirty.length > 0 || versionDirty.length > 0) {
        throw new Error(
          `Cannot auto-bump version while staged changes or version file edits exist:\n${stagedDirty || versionDirty}`,
        );
      }

      const nextVersion = computeNextVersion(localVersions.packageVersion, bumpSpec ?? "patch");
      syncVersionFiles(rootDir, nextVersion);
      git(rootDir, ["add", ...VERSION_FILES]);
      git(rootDir, ["commit", "-m", `chore(release): bump version to v${nextVersion}`]);
      console.log(`✔ auto-bumped version: v${localVersions.packageVersion} -> v${nextVersion}`);
    } else {
      console.log(
        `✔ version already bumped vs ${upstream}: v${remoteVersion} -> v${localVersions.packageVersion}`,
      );
    }
  }

  execFileSync("git", ["push", ...pushArgs], {
    cwd: rootDir,
    stdio: "inherit",
  });
}

try {
  main();
} catch (err) {
  console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
