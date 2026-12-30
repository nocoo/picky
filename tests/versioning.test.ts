import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  compareSemver,
  computeNextVersion,
  parseSemver,
  readRepoVersions,
  syncVersionFiles,
} from "../scripts/bump-version.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function runGit(cwd: string, args: readonly string[], env?: Record<string, string>) {
  return spawnSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, ...env },
  });
}

describe("Single-source version management and automatic pre-push version bump", () => {
  test("parses, compares, and computes next semver versions cleanly", () => {
    expect(parseSemver("0.6.0")).toEqual({ major: 0, minor: 6, patch: 0 });
    expect(parseSemver("v0.6.0")).toBeNull();
    expect(compareSemver("0.6.1", "0.6.0")).toBeGreaterThan(0);
    expect(compareSemver("0.6.0", "0.6.0")).toBe(0);
    expect(compareSemver("0.5.9", "0.6.0")).toBeLessThan(0);
    expect(computeNextVersion("0.6.0", "patch")).toBe("0.6.1");
    expect(computeNextVersion("0.6.5", "minor")).toBe("0.7.0");
    expect(computeNextVersion("0.6.5", "major")).toBe("1.0.0");
    expect(computeNextVersion("0.6.5", "2.0.0")).toBe("2.0.0");
    expect(() => computeNextVersion("0.6.5", "bad")).toThrow();
  });

  test("repo package.json and BridgeRouter.swift stay in exact version sync", () => {
    const versions = readRepoVersions(REPO_ROOT);
    expect(parseSemver(versions.packageVersion)).not.toBeNull();
    expect(versions.packageVersion).toBe(versions.bridgeVersion);
  });

  test("pre-push hook auto-bumps patch version on main and bun scripts/push.ts bumps+pushes in one step", () => {
    const sandbox = mkdtempSync(resolve(tmpdir(), "picky-version-hook-"));
    try {
      const bareDir = resolve(sandbox, "origin.git");
      const workDir = resolve(sandbox, "work");
      mkdirSync(bareDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      execFileSync("git", ["init", "--bare", "-b", "main", bareDir]);
      execFileSync("git", ["init", "-b", "main", workDir]);
      execFileSync("git", ["config", "user.name", "Test Bot"], { cwd: workDir });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: workDir });
      execFileSync("git", ["remote", "add", "origin", bareDir], { cwd: workDir });

      // Seed minimal repo files + real bump-version.ts, push.ts, and .githooks/pre-push
      mkdirSync(resolve(workDir, "bridge/Sources/BridgeCore"), { recursive: true });
      mkdirSync(resolve(workDir, "scripts"), { recursive: true });
      mkdirSync(resolve(workDir, ".githooks"), { recursive: true });

      writeFileSync(
        resolve(workDir, "package.json"),
        `${JSON.stringify({ name: "picky-fixture", version: "0.6.0" }, null, 2)}\n`,
      );
      writeFileSync(
        resolve(workDir, "bridge/Sources/BridgeCore/BridgeRouter.swift"),
        'public final class BridgeRouter {\n    public static let version = "0.6.0"\n}\n',
      );
      copyFileSync(
        resolve(REPO_ROOT, "scripts/bump-version.ts"),
        resolve(workDir, "scripts/bump-version.ts"),
      );
      copyFileSync(resolve(REPO_ROOT, "scripts/push.ts"), resolve(workDir, "scripts/push.ts"));
      copyFileSync(
        resolve(REPO_ROOT, ".githooks/pre-push"),
        resolve(workDir, ".githooks/pre-push"),
      );
      chmodSync(resolve(workDir, ".githooks/pre-push"), 0o755);
      execFileSync("git", ["config", "core.hooksPath", ".githooks"], { cwd: workDir });

      // Initial commit & push to main (v0.6.0)
      execFileSync("git", ["add", "."], { cwd: workDir });
      execFileSync("git", ["commit", "-m", "chore: initial fixture"], { cwd: workDir });
      const initPush = runGit(workDir, ["push", "-u", "origin", "main"]);
      expect(initPush.status).toBe(0);

      // Make a normal feature commit without bumping version -> raw `git push` triggers auto-bump to 0.6.1
      writeFileSync(resolve(workDir, "notes.txt"), "feature 1\n");
      execFileSync("git", ["add", "notes.txt"], { cwd: workDir });
      execFileSync("git", ["commit", "-m", "feat: add notes"], { cwd: workDir });

      const firstPush = runGit(workDir, ["push"]);
      expect(firstPush.status).toBe(1);
      expect(firstPush.stdout).toContain("auto-bumped version v0.6.0 -> v0.6.1");
      expect(readRepoVersions(workDir)).toEqual({
        packageVersion: "0.6.1",
        bridgeVersion: "0.6.1",
      });

      // Immediate re-run of `git push` sees 0.6.1 > 0.6.0 and publishes cleanly with exit 0
      const secondPush = runGit(workDir, ["push"]);
      expect(secondPush.status).toBe(0);
      const remotePkgAfterHook = JSON.parse(
        execFileSync("git", ["--git-dir", bareDir, "show", "main:package.json"], {
          encoding: "utf-8",
        }),
      ) as { version: string };
      expect(remotePkgAfterHook.version).toBe("0.6.1");

      // Next feature commit + `bun scripts/push.ts` auto-bumps 0.6.1 -> 0.6.2 and pushes in a single step
      writeFileSync(resolve(workDir, "notes.txt"), "feature 2\n");
      execFileSync("git", ["add", "notes.txt"], { cwd: workDir });
      execFileSync("git", ["commit", "-m", "feat: update notes"], { cwd: workDir });

      const oneStep = spawnSync("bun", ["scripts/push.ts"], {
        cwd: workDir,
        encoding: "utf-8",
      });
      expect(oneStep.status).toBe(0);
      expect(readRepoVersions(workDir)).toEqual({
        packageVersion: "0.6.2",
        bridgeVersion: "0.6.2",
      });
      const remotePkgAfterOneStep = JSON.parse(
        execFileSync("git", ["--git-dir", bareDir, "show", "main:package.json"], {
          encoding: "utf-8",
        }),
      ) as { version: string };
      expect(remotePkgAfterOneStep.version).toBe("0.6.2");

      // Dry-run sync leaves files untouched
      const dry = syncVersionFiles(workDir, "0.7.0", { dryRun: true });
      expect(dry.nextVersion).toBe("0.7.0");
      expect(JSON.parse(readFileSync(resolve(workDir, "package.json"), "utf-8")).version).toBe(
        "0.6.2",
      );
    } finally {
      rmSync(sandbox, { recursive: true, force: true });
    }
  });
});
