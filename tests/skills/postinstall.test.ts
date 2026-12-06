import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli.js";
import { withOutputSinks } from "../../src/output.js";
import type { SpawnChildLike } from "../../src/self-update/installer.js";
import { CI_ENV_VARS, REEXEC_MARKER_ENV } from "../../src/self-update/policy.js";
import { runSelfUpdate, type SelfUpdateRuntime } from "../../src/self-update/run.js";
import {
  isCiOrTestEnv,
  isGlobalInstallForPostinstall,
  maybeAutoSyncSkills,
  runPostinstall,
  syncAfterSelfUpdate,
  type SkillSyncRuntime,
} from "../../src/skills/postinstall.js";
import {
  ENV_SKILL_SYNC,
  readSkillSyncState,
  resolveSkillSyncStatePath,
  SKILL_DIR_NAME,
  SKILL_FILENAME,
  syncGlobalSkills,
} from "../../src/skills/sync.js";
import { EMAIL, startFakeServer } from "../helpers/fake-server.js";
import { CaptureStream, Sandbox, signIn } from "../helpers/run-cli.js";

const posix = process.platform !== "win32";
const canEnforceReadOnly = posix && (typeof process.getuid !== "function" || process.getuid() !== 0);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const POSTINSTALL_SHIM = join(REPO_ROOT, "bin", "postinstall.mjs");
const FAKE_BUILT_MODULE = "/opt/evalctl-runtime/dist/skills/postinstall.js";

const SKILL_V1 = [
  "---",
  "name: evalctl",
  "description: Bundled evalctl skill v1.",
  "---",
  "",
  "# evalctl v1",
  "",
  "Run `evalctl doctor --json`.",
  "",
].join("\n");

const SKILL_V2 = [
  "---",
  "name: evalctl",
  "description: Bundled evalctl skill v2.",
  "---",
  "",
  "# evalctl v2",
  "",
  "Run `evalctl doctor --json` and `evalctl skill sync`.",
  "",
].join("\n");

const SKILL_V1_SHA = createHash("sha256").update(Buffer.from(SKILL_V1, "utf8")).digest("hex");
const SKILL_V2_SHA = createHash("sha256").update(Buffer.from(SKILL_V2, "utf8")).digest("hex");

class MockSpawnChild extends EventEmitter implements SpawnChildLike {
  readonly stderr = new EventEmitter() as unknown as SpawnChildLike["stderr"];

  kill(): boolean {
    return true;
  }
}

interface GlobalFixture {
  readonly root: string;
  readonly prefix: string;
  readonly pkgDir: string;
  readonly entryPath: string;
  readonly binPath: string;
  readonly execPath: string;
  readonly homeDir: string;
  readonly stateDir: string;
  readonly statePath: string;
}

function writeBundledSkill(pkgDir: string, content: string): void {
  const dir = join(pkgDir, "skills", SKILL_DIR_NAME);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, SKILL_FILENAME), content, "utf8");
}

function createGlobalFixture(
  root: string,
  options: { readonly version?: string; readonly skillContent?: string; readonly linkBin?: boolean } = {},
): GlobalFixture {
  const version = options.version ?? "0.1.7";
  const linkBin = options.linkBin ?? true;
  const prefix = join(root, "prefix");
  const pkgDir = posix
    ? join(prefix, "lib", "node_modules", "evalctl")
    : join(prefix, "node_modules", "evalctl");
  const distDir = join(pkgDir, "dist");
  const entryPath = join(distDir, "index.js");
  const binPath = posix ? join(prefix, "bin", "evalctl") : join(prefix, "evalctl.cmd");
  const nodeDir = join(root, "node");
  const execPath = join(nodeDir, posix ? "node" : "node.exe");
  const bundledNpmCli = join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
  const homeDir = join(root, "home");
  const stateDir = join(root, "state");

  mkdirSync(distDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(join(nodeDir, "node_modules", "npm", "bin"), { recursive: true });
  writeFileSync(execPath, "");
  writeFileSync(bundledNpmCli, "");
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version }));
  writeFileSync(entryPath, "#!/usr/bin/env node\n");
  if (options.skillContent !== undefined) {
    writeBundledSkill(pkgDir, options.skillContent);
  }
  if (linkBin) {
    if (posix) {
      mkdirSync(join(prefix, "bin"), { recursive: true });
      symlinkSync(entryPath, binPath);
    } else {
      writeFileSync(binPath, "@echo off\r\n");
    }
  }

  return {
    root,
    prefix,
    pkgDir,
    entryPath,
    binPath,
    execPath,
    homeDir,
    stateDir,
    statePath: resolveSkillSyncStatePath(stateDir),
  };
}

function tryCreateDirSymlink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath, "dir");
    return true;
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      try {
        symlinkSync(target, linkPath, "junction");
        return true;
      } catch {
        return false;
      }
    }
    throw err;
  }
}

function minimalChildEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const systemRoot = process.env["SystemRoot"] ?? process.env["SYSTEMROOT"];
  return {
    ...(process.env["PATH"] === undefined ? {} : { PATH: process.env["PATH"] }),
    ...(systemRoot === undefined ? {} : { SystemRoot: systemRoot }),
    ...extra,
  };
}

function makeSkillRuntime(
  fixture: GlobalFixture,
  overrides: Partial<SkillSyncRuntime> = {},
): Partial<SkillSyncRuntime> {
  return {
    env: {},
    argv: [fixture.execPath, fixture.binPath, "whoami"],
    platform: process.platform,
    homeDirectory: fixture.homeDir,
    stateDir: fixture.stateDir,
    packageDirectory: fixture.pkgDir,
    currentVersion: "0.1.7",
    now: () => new Date("2026-12-06T12:00:00Z"),
    modulePath: FAKE_BUILT_MODULE,
    notice: () => {},
    ...(posix
      ? {}
      : {
          realpath: (target: string) =>
            target === fixture.binPath ? realpathSync(fixture.entryPath) : realpathSync(target),
        }),
    ...overrides,
  };
}

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "evalctl-postinstall-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("bin/postinstall.mjs shim", () => {
  it("contains zero static imports from dist/ and exits 0 silently when dist/skills/postinstall.js is missing", () => {
    const source = readFileSync(POSTINSTALL_SHIM, "utf8");
    expect(source).not.toMatch(/^\s*import\s+.*dist\//m);

    const sandboxRoot = join(tempDir, "no-dist");
    const binDir = join(sandboxRoot, "bin");
    const scriptPath = join(binDir, "postinstall.mjs");
    mkdirSync(binDir, { recursive: true });
    copyFileSync(POSTINSTALL_SHIM, scriptPath);

    const res = spawnSync(process.execPath, [scriptPath], {
      cwd: sandboxRoot,
      env: minimalChildEnv({}),
      encoding: "utf8",
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toBe("");
    expect(res.stderr).toBe("");
  });

  it("dynamically imports dist/skills/postinstall.js, calls runPostinstall(), and swallows errors silently", () => {
    const okRoot = join(tempDir, "stub-ok");
    const okMarker = join(okRoot, "invoked.txt");
    mkdirSync(join(okRoot, "bin"), { recursive: true });
    mkdirSync(join(okRoot, "dist", "skills"), { recursive: true });
    copyFileSync(POSTINSTALL_SHIM, join(okRoot, "bin", "postinstall.mjs"));
    writeFileSync(
      join(okRoot, "dist", "skills", "postinstall.js"),
      `import { writeFileSync } from "node:fs";\nexport function runPostinstall() { writeFileSync(${JSON.stringify(okMarker)}, "ran"); }\n`,
      "utf8",
    );

    const okRes = spawnSync(process.execPath, [join(okRoot, "bin", "postinstall.mjs")], {
      cwd: okRoot,
      env: minimalChildEnv({}),
      encoding: "utf8",
    });
    expect(okRes.status).toBe(0);
    expect(okRes.stdout).toBe("");
    expect(okRes.stderr).toBe("");
    expect(readFileSync(okMarker, "utf8")).toBe("ran");

    const boomRoot = join(tempDir, "stub-boom");
    mkdirSync(join(boomRoot, "bin"), { recursive: true });
    mkdirSync(join(boomRoot, "dist", "skills"), { recursive: true });
    copyFileSync(POSTINSTALL_SHIM, join(boomRoot, "bin", "postinstall.mjs"));
    writeFileSync(
      join(boomRoot, "dist", "skills", "postinstall.js"),
      `export function runPostinstall() { throw new Error("unexpected boom"); }\n`,
      "utf8",
    );

    const boomRes = spawnSync(process.execPath, [join(boomRoot, "bin", "postinstall.mjs")], {
      cwd: boomRoot,
      env: minimalChildEnv({}),
      encoding: "utf8",
    });
    expect(boomRes.status).toBe(0);
    expect(boomRes.stdout).toBe("");
    expect(boomRes.stderr).toBe("");

    const asyncBoomRoot = join(tempDir, "stub-async-boom");
    mkdirSync(join(asyncBoomRoot, "bin"), { recursive: true });
    mkdirSync(join(asyncBoomRoot, "dist", "skills"), { recursive: true });
    copyFileSync(POSTINSTALL_SHIM, join(asyncBoomRoot, "bin", "postinstall.mjs"));
    writeFileSync(
      join(asyncBoomRoot, "dist", "skills", "postinstall.js"),
      `export async function runPostinstall() { throw new Error("unexpected async boom"); }\n`,
      "utf8",
    );

    const asyncBoomRes = spawnSync(process.execPath, [join(asyncBoomRoot, "bin", "postinstall.mjs")], {
      cwd: asyncBoomRoot,
      env: minimalChildEnv({}),
      encoding: "utf8",
    });
    expect(asyncBoomRes.status).toBe(0);
    expect(asyncBoomRes.stdout).toBe("");
    expect(asyncBoomRes.stderr).toBe("");
  });

  it("exits 0 with empty stdout/stderr and leaves isolated home untouched under CI=1 or EVALCTL_SKILL_SYNC=off", () => {
    const homeDir = join(tempDir, "isolated-home");
    const configDir = join(tempDir, "isolated-config");
    mkdirSync(join(homeDir, ".agents"), { recursive: true });
    mkdirSync(configDir, { recursive: true });

    const extraEnvs: Array<Record<string, string>> = [{ CI: "1" }, { [ENV_SKILL_SYNC]: "off" }];
    for (const extra of extraEnvs) {
      const res = spawnSync(process.execPath, [POSTINSTALL_SHIM], {
        cwd: REPO_ROOT,
        env: minimalChildEnv({
          HOME: homeDir,
          USERPROFILE: homeDir,
          XDG_CONFIG_HOME: configDir,
          APPDATA: configDir,
          ...extra,
        }),
        encoding: "utf8",
      });
      expect(res.status).toBe(0);
      expect(res.stdout).toBe("");
      expect(res.stderr).toBe("");
      expect(existsSync(join(homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME))).toBe(false);
    }
  });
});

describe("isCiOrTestEnv and isGlobalInstallForPostinstall", () => {
  it("detects CI and test environment variables accurately", () => {
    expect(isCiOrTestEnv({})).toBe(false);
    expect(isCiOrTestEnv({ CI: "0", NODE_ENV: "production", VITEST: "false" })).toBe(false);
    expect(isCiOrTestEnv({ NODE_ENV: "test" })).toBe(true);
    expect(isCiOrTestEnv({ VITEST: "1" })).toBe(true);
    for (const ciVar of CI_ENV_VARS) {
      expect(isCiOrTestEnv({ [ciVar]: "1" })).toBe(true);
    }
  });

  it("detects real global installs and narrow npm_config_global/location fallback while rejecting local and ephemeral caches", () => {
    const linked = createGlobalFixture(join(tempDir, "linked"), { skillContent: SKILL_V1, linkBin: true });
    expect(
      isGlobalInstallForPostinstall({
        packageDirectory: linked.pkgDir,
        platform: process.platform,
        env: {},
        modulePath: FAKE_BUILT_MODULE,
      }),
    ).toEqual({ global: true, kind: "npm-global" });

    // Unlinked global prefix: npm postinstall runs before prefix/bin/evalctl or evalctl.cmd exists.
    const unlinked = createGlobalFixture(join(tempDir, "unlinked"), { skillContent: SKILL_V1, linkBin: false });
    expect(
      isGlobalInstallForPostinstall({
        packageDirectory: unlinked.pkgDir,
        platform: process.platform,
        env: {},
        modulePath: FAKE_BUILT_MODULE,
      }),
    ).toMatchObject({ global: false });
    expect(
      isGlobalInstallForPostinstall({
        packageDirectory: unlinked.pkgDir,
        platform: process.platform,
        env: { npm_config_location: "global" },
        modulePath: FAKE_BUILT_MODULE,
      }),
    ).toEqual({ global: true, kind: "npm-global" });
    expect(
      isGlobalInstallForPostinstall({
        packageDirectory: unlinked.pkgDir,
        platform: process.platform,
        env: { npm_config_global: "true" },
        modulePath: FAKE_BUILT_MODULE,
      }),
    ).toEqual({ global: true, kind: "npm-global" });

    // Case-insensitive env lookup on Windows virtual path.
    const winPkgDir = "D:\\CustomPrefix\\node_modules\\evalctl";
    expect(
      isGlobalInstallForPostinstall({
        packageDirectory: winPkgDir,
        platform: "win32",
        env: { NPM_CONFIG_GLOBAL: "TRUE" },
        modulePath: FAKE_BUILT_MODULE,
        realpath: (p) => p,
        exists: () => false,
        readManifest: (dir) => (dir === winPkgDir ? { name: "evalctl", version: "0.1.7" } : undefined),
      }),
    ).toEqual({ global: true, kind: "npm-global" });

    // Project-local node_modules (parent has package.json) must be rejected even with npm_config_global=true.
    const projectDir = join(tempDir, "my-project");
    const localPkgDir = join(projectDir, "node_modules", "evalctl");
    mkdirSync(join(localPkgDir, "dist"), { recursive: true });
    writeFileSync(join(projectDir, "package.json"), JSON.stringify({ name: "my-project", version: "1.0.0" }));
    writeFileSync(join(localPkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.1.7" }));
    writeFileSync(join(localPkgDir, "dist", "index.js"), "");
    expect(
      isGlobalInstallForPostinstall({
        packageDirectory: localPkgDir,
        platform: process.platform,
        env: { npm_config_global: "true", npm_config_location: "global" },
        modulePath: FAKE_BUILT_MODULE,
      }),
    ).toMatchObject({ global: false });

    // Ephemeral runner caches must always be rejected.
    for (const cachePkg of [
      "/var/tmp/_npx/abc/node_modules/evalctl",
      "/var/tmp/dlx-123/node_modules/evalctl",
      "/var/tmp/pnpm/dlx/abc/node_modules/evalctl",
      "/var/tmp/.cache/pnpm/dlx/abc/node_modules/evalctl",
      "/var/tmp/bunx-1000-evalctl/node_modules/evalctl",
    ]) {
      expect(
        isGlobalInstallForPostinstall({
          packageDirectory: cachePkg,
          platform: "linux",
          env: { npm_config_global: "true" },
          modulePath: FAKE_BUILT_MODULE,
          realpath: (p) => p,
          exists: () => false,
          readManifest: (dir) => (dir === cachePkg ? { name: "evalctl", version: "0.1.7" } : undefined),
        }),
      ).toMatchObject({ global: false });
    }

    // Source checkout (.ts) must be rejected even with npm_config_global=true.
    expect(
      isGlobalInstallForPostinstall({
        packageDirectory: unlinked.pkgDir,
        platform: process.platform,
        env: { npm_config_global: "true" },
        modulePath: "/opt/repo/src/skills/postinstall.ts",
      }),
    ).toMatchObject({ global: false });

    // Local .pnpm store paths must be rejected even when npm_config_global/location=global are set.
    for (const { platform, pkgDir } of [
      { platform: "linux" as const, pkgDir: "/opt/project/node_modules/.pnpm/evalctl@0.1.7/node_modules/evalctl" },
      { platform: "win32" as const, pkgDir: "D:\\project\\node_modules\\.pnpm\\evalctl@0.1.7\\node_modules\\evalctl" },
    ]) {
      expect(
        isGlobalInstallForPostinstall({
          packageDirectory: pkgDir,
          platform,
          env: { npm_config_global: "true", npm_config_location: "global" },
          modulePath: FAKE_BUILT_MODULE,
          realpath: (p) => p,
          exists: () => false,
          readManifest: (dir) => (dir === pkgDir ? { name: "evalctl", version: "0.1.7" } : undefined),
        }),
      ).toMatchObject({ global: false });
    }

    // Non-lib POSIX node_modules scratch directories must be rejected even with npm_config_global=true.
    const nonLibPkg = "/var/tmp/scratch/node_modules/evalctl";
    expect(
      isGlobalInstallForPostinstall({
        packageDirectory: nonLibPkg,
        platform: "linux",
        env: { npm_config_global: "true", npm_config_location: "global" },
        modulePath: FAKE_BUILT_MODULE,
        realpath: (p) => p,
        exists: () => false,
        readManifest: (dir) => (dir === nonLibPkg ? { name: "evalctl", version: "0.1.7" } : undefined),
      }),
    ).toMatchObject({ global: false });

    // Windows pnpm-cache dlx ephemeral paths must be rejected even with npm_config_global=true.
    const winPnpmDlxPkg = "D:\\AppData\\Local\\pnpm-cache\\dlx\\abc123\\node_modules\\evalctl";
    expect(
      isGlobalInstallForPostinstall({
        packageDirectory: winPnpmDlxPkg,
        platform: "win32",
        env: { npm_config_global: "true", npm_config_location: "global" },
        modulePath: FAKE_BUILT_MODULE,
        realpath: (p) => p,
        exists: () => false,
        readManifest: (dir) => (dir === winPnpmDlxPkg ? { name: "evalctl", version: "0.1.7" } : undefined),
      }),
    ).toMatchObject({ global: false });

    // Positive global manager classifications: pnpm-global, yarn-global, bun-global, and volta.
    const managerCases: Array<{
      readonly platform: NodeJS.Platform;
      readonly pkgDir: string;
      readonly expectedKind: "pnpm-global" | "yarn-global" | "bun-global" | "volta";
      readonly env?: NodeJS.ProcessEnv;
    }> = [
      {
        platform: "linux",
        pkgDir: "/opt/share/pnpm/global/5/node_modules/evalctl",
        expectedKind: "pnpm-global",
      },
      {
        platform: "linux",
        pkgDir: "/opt/custom-pnpm/global/5/.pnpm/evalctl@0.1.7/node_modules/evalctl",
        expectedKind: "pnpm-global",
        env: { PNPM_HOME: "/opt/custom-pnpm" },
      },
      {
        platform: "win32",
        pkgDir: "D:\\AppData\\Local\\pnpm\\global\\5\\node_modules\\evalctl",
        expectedKind: "pnpm-global",
      },
      {
        platform: "linux",
        pkgDir: "/opt/dev/.config/yarn/global/node_modules/evalctl",
        expectedKind: "yarn-global",
      },
      {
        platform: "win32",
        pkgDir: "D:\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\evalctl",
        expectedKind: "yarn-global",
      },
      {
        platform: "darwin",
        pkgDir: "/opt/dev/.bun/install/global/node_modules/evalctl",
        expectedKind: "bun-global",
      },
      {
        platform: "linux",
        pkgDir: "/opt/dev/.volta/tools/image/packages/evalctl/lib/node_modules/evalctl",
        expectedKind: "volta",
      },
      {
        platform: "win32",
        pkgDir: "D:\\AppData\\Local\\Volta\\tools\\image\\packages\\evalctl\\node_modules\\evalctl",
        expectedKind: "volta",
      },
    ];
    for (const item of managerCases) {
      expect(
        isGlobalInstallForPostinstall({
          packageDirectory: item.pkgDir,
          platform: item.platform,
          env: item.env ?? {},
          modulePath: FAKE_BUILT_MODULE,
          realpath: (p) => p,
          exists: () => false,
          readManifest: (dir) => (dir === item.pkgDir ? { name: "evalctl", version: "0.1.7" } : undefined),
        }),
      ).toEqual({ global: true, kind: item.expectedKind });
    }
  });
});

describe("runPostinstall", () => {
  it("syncs existing global agent dirs, writes skill-sync-state.json, and emits zero stdout on global installs", () => {
    const fixture = createGlobalFixture(join(tempDir, "global-ok"), { skillContent: SKILL_V1, linkBin: true });
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });

    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const res = withOutputSinks({ stdout, stderr }, () =>
      runPostinstall(makeSkillRuntime(fixture)),
    );

    expect(res.kind).toBe("synced");
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toBe("");
    expect(readFileSync(join(fixture.homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(
      SKILL_V1,
    );
    expect(existsSync(join(fixture.homeDir, ".roo"))).toBe(false);
    expect(readSkillSyncState(fixture.statePath)).toEqual({
      version: 1,
      packageVersion: "0.1.7",
      sha256: SKILL_V1_SHA,
      syncedAt: "2026-12-06T12:00:00Z",
    });
  });

  it("supports npm_config_location=global fallback before bin shim exists", () => {
    const fixture = createGlobalFixture(join(tempDir, "fallback-ok"), { skillContent: SKILL_V1, linkBin: false });
    mkdirSync(join(fixture.homeDir, ".cline"), { recursive: true });

    const res = runPostinstall(
      makeSkillRuntime(fixture, {
        env: { npm_config_location: "global" },
      }),
    );

    expect(res.kind).toBe("synced");
    expect(readFileSync(join(fixture.homeDir, ".cline", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(
      SKILL_V1,
    );
    expect(readSkillSyncState(fixture.statePath)?.sha256).toBe(SKILL_V1_SHA);
  });

  it("skips on local project, npx cache, CI, NODE_ENV=test, VITEST, EVALCTL_SKILL_SYNC=off, and sudo root", () => {
    const fixture = createGlobalFixture(join(tempDir, "skip-checks"), { skillContent: SKILL_V1, linkBin: true });
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });
    let syncCalls = 0;
    const countingSync: NonNullable<SkillSyncRuntime["syncImpl"]> = (opts) => {
      syncCalls += 1;
      return syncGlobalSkills(opts);
    };

    const projectDir = join(tempDir, "proj");
    const projectPkgDir = join(projectDir, "node_modules", "evalctl");
    mkdirSync(join(projectPkgDir, "dist"), { recursive: true });
    writeFileSync(join(projectDir, "package.json"), JSON.stringify({ name: "proj", version: "1.0.0" }));
    writeFileSync(join(projectPkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.1.7" }));
    writeFileSync(join(projectPkgDir, "dist", "index.js"), "");
    writeBundledSkill(projectPkgDir, SKILL_V1);

    const cases: Array<Partial<SkillSyncRuntime>> = [
      { packageDirectory: projectPkgDir, env: { npm_config_global: "true" } },
      {
        platform: "linux",
        packageDirectory: "/var/tmp/_npx/xyz/node_modules/evalctl",
        realpath: (p) => p,
        exists: () => false,
        readManifest: (d) =>
          d === "/var/tmp/_npx/xyz/node_modules/evalctl" ? { name: "evalctl", version: "0.1.7" } : undefined,
      },
      { env: { CI: "1" } },
      { env: { NODE_ENV: "test" } },
      { env: { VITEST: "1" } },
      { env: { [ENV_SKILL_SYNC]: "off" } },
      { platform: "linux", env: { SUDO_UID: "1000" }, getuid: () => 0 },
    ];

    for (const override of cases) {
      const res = runPostinstall(makeSkillRuntime(fixture, { syncImpl: countingSync, ...override }));
      expect(res.kind).toBe("skipped");
    }
    expect(syncCalls).toBe(0);
    expect(existsSync(join(fixture.homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME))).toBe(false);
  });

  it("still syncs skills when stateDir is read-only or symlinked, and never throws if syncImpl throws", () => {
    const fixture = createGlobalFixture(join(tempDir, "ro-state"), { skillContent: SKILL_V1, linkBin: true });
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });
    const symlinkTarget = join(tempDir, "real-state-target");
    mkdirSync(symlinkTarget, { recursive: true });
    const symlinked = tryCreateDirSymlink(symlinkTarget, fixture.stateDir);

    const res = runPostinstall(
      makeSkillRuntime(fixture, {
        ...(symlinked ? {} : { inspectStateDir: () => ({ ok: false, reason: "read-only state dir" }) }),
      }),
    );
    expect(res.kind).toBe("synced");
    expect(readFileSync(join(fixture.homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(
      SKILL_V1,
    );
    expect(existsSync(join(symlinkTarget, "skill-sync-state.json"))).toBe(false);

    const notices: string[] = [];
    const errRes = runPostinstall(
      makeSkillRuntime(fixture, {
        env: { EVALCTL_DEBUG: "1" },
        notice: (line) => notices.push(line),
        syncImpl: () => {
          throw new Error("disk exploded");
        },
      }),
    );
    expect(errRes).toEqual({ kind: "error", reason: "disk exploded" });
    expect(notices.some((line) => line.includes("disk exploded"))).toBe(true);
  });
});

describe("syncAfterSelfUpdate and runSelfUpdate integration", () => {
  it("syncs skills after self-update verification from verified.packageDirectory and never fails self-update on errors", async () => {
    const fixture = createGlobalFixture(join(tempDir, "self-upd"), {
      version: "0.1.5",
      skillContent: SKILL_V1,
      linkBin: true,
    });
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });
    // Pre-populate stale v1 skill.
    syncGlobalSkills({
      packageDirectory: fixture.pkgDir,
      version: "0.1.5",
      homeDirectory: fixture.homeDir,
      env: {},
      platform: process.platform,
    });
    expect(readFileSync(join(fixture.homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(
      SKILL_V1,
    );

    const baseRuntime = (overrides: Partial<SelfUpdateRuntime> = {}): Partial<SelfUpdateRuntime> => ({
      env: { PATH: process.env["PATH"] ?? (posix ? "/usr/bin" : "C:\\Windows\\System32") },
      argv: [fixture.execPath, fixture.binPath, "runs"],
      execPath: fixture.execPath,
      execArgv: [],
      platform: process.platform,
      homeDirectory: fixture.homeDir,
      stateDir: fixture.stateDir,
      now: () => new Date("2026-12-06T13:00:00Z"),
      modulePath: "/opt/evalctl-runtime/dist/self-update/run.js",
      currentVersion: "0.1.5",
      readNpmrc: () => undefined,
      notice: () => {},
      fetchImpl: async () =>
        new Response(JSON.stringify({ latest: "0.2.0" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      spawnImpl: () => {
        writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.2.0" }));
        writeBundledSkill(fixture.pkgDir, SKILL_V2);
        const child = new MockSpawnChild();
        queueMicrotask(() => child.emit("close", 0, null));
        return child;
      },
      ...(posix
        ? {}
        : {
            realpath: (target: string) =>
              target === fixture.binPath ? realpathSync(fixture.entryPath) : realpathSync(target),
          }),
      ...overrides,
    });

    const outcome = await runSelfUpdate({ manual: true, reexec: false }, baseRuntime());
    expect(outcome).toEqual({ kind: "updated", from: "0.1.5", to: "0.2.0" });
    expect(readFileSync(join(fixture.homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(
      SKILL_V2,
    );
    expect(readSkillSyncState(fixture.statePath)).toEqual({
      version: 1,
      packageVersion: "0.2.0",
      sha256: SKILL_V2_SHA,
      syncedAt: "2026-12-06T13:00:00Z",
    });

    // Reset manifest and verify custom syncSkills receives verified.packageDirectory and a throw never fails self-update.
    writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.1.5" }));
    const received: Array<{ readonly dir: string; readonly ver: string }> = [];
    const notices: string[] = [];
    const throwingOutcome = await runSelfUpdate(
      { manual: true, reexec: false },
      baseRuntime({
        env: {
          PATH: process.env["PATH"] ?? (posix ? "/usr/bin" : "C:\\Windows\\System32"),
          EVALCTL_DEBUG: "1",
        },
        notice: (line) => notices.push(line),
        syncSkills: (dir, ver) => {
          received.push({ dir, ver });
          throw new Error("sync hook crashed");
        },
      }),
    );
    expect(throwingOutcome).toEqual({ kind: "updated", from: "0.1.5", to: "0.2.0" });
    expect(received).toHaveLength(1);
    expect(received[0]?.ver).toBe("0.2.0");
    expect(realpathSync(received[0]?.dir ?? "")).toBe(realpathSync(fixture.pkgDir));
    expect(notices.some((line) => line.includes("sync hook crashed"))).toBe(true);
  });

  it("honors EVALCTL_SKILL_SYNC=off, CI/test env, and sudo root in syncAfterSelfUpdate", () => {
    const fixture = createGlobalFixture(join(tempDir, "after-upd-guards"), {
      version: "0.2.0",
      skillContent: SKILL_V2,
      linkBin: true,
    });
    let syncCalls = 0;
    const countingSync: NonNullable<SkillSyncRuntime["syncImpl"]> = (opts) => {
      syncCalls += 1;
      return syncGlobalSkills(opts);
    };

    expect(
      syncAfterSelfUpdate(
        { packageDirectory: fixture.pkgDir, version: "0.2.0" },
        makeSkillRuntime(fixture, { env: { [ENV_SKILL_SYNC]: "off" }, syncImpl: countingSync }),
      ),
    ).toEqual({ kind: "skipped", reason: "disabled by EVALCTL_SKILL_SYNC" });

    for (const env of [{ CI: "1" }, { NODE_ENV: "test" }, { VITEST: "1" }]) {
      expect(
        syncAfterSelfUpdate(
          { packageDirectory: fixture.pkgDir, version: "0.2.0" },
          makeSkillRuntime(fixture, { env, syncImpl: countingSync }),
        ),
      ).toEqual({ kind: "skipped", reason: "disabled in CI or test environment" });
    }

    expect(
      syncAfterSelfUpdate(
        { packageDirectory: fixture.pkgDir, version: "0.2.0" },
        makeSkillRuntime(fixture, {
          platform: "linux",
          env: { SUDO_USER: "operator" },
          getuid: () => 0,
          syncImpl: countingSync,
        }),
      ),
    ).toEqual({ kind: "skipped", reason: "skipped under sudo root" });

    expect(syncCalls).toBe(0);
  });
});

describe("maybeAutoSyncSkills and runCli runtime integration", () => {
  it("syncs once, caches in O(1), invalidates on version or content change, and runs despite auto-update opt-outs or read-only install dir", () => {
    const fixture = createGlobalFixture(join(tempDir, "runtime-cache"), {
      version: "0.1.8",
      skillContent: SKILL_V1,
      linkBin: true,
    });
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });

    let syncCalls = 0;
    const countingSync: NonNullable<SkillSyncRuntime["syncImpl"]> = (opts) => {
      syncCalls += 1;
      return syncGlobalSkills(opts);
    };

    // Even with EVALCTL_AUTO_UPDATE=off, NO_UPDATE_NOTIFIER=1, EVALCTL_SELF_UPDATE_REEXEC=1, and read-only install dir!
    const pkgDirPath = fixture.pkgDir;
    const prefixBinDir = join(fixture.prefix, "bin");
    if (canEnforceReadOnly) {
      chmodSync(pkgDirPath, 0o555);
      chmodSync(prefixBinDir, 0o555);
    }

    try {
      const first = maybeAutoSyncSkills(
        { commandPath: "whoami", dryRun: false },
        makeSkillRuntime(fixture, {
          currentVersion: "0.1.8",
          env: {
            EVALCTL_AUTO_UPDATE: "off",
            NO_UPDATE_NOTIFIER: "1",
            [REEXEC_MARKER_ENV]: "1",
          },
          syncImpl: countingSync,
        }),
      );
      expect(first.kind).toBe("synced");
      expect(syncCalls).toBe(1);
      expect(readFileSync(join(fixture.homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(
        SKILL_V1,
      );

      // Second invocation with identical version + sha256 hits O(1) cache without calling syncImpl.
      const second = maybeAutoSyncSkills(
        { commandPath: "whoami", dryRun: false },
        makeSkillRuntime(fixture, {
          currentVersion: "0.1.8",
          syncImpl: countingSync,
        }),
      );
      expect(second).toEqual({ kind: "cached", sha256: SKILL_V1_SHA });
      expect(syncCalls).toBe(1);

      // Version bump invalidates cache.
      const bumped = maybeAutoSyncSkills(
        { commandPath: "whoami", dryRun: false },
        makeSkillRuntime(fixture, {
          currentVersion: "0.1.9",
          syncImpl: countingSync,
        }),
      );
      expect(bumped.kind).toBe("synced");
      expect(syncCalls).toBe(2);
      expect(readSkillSyncState(fixture.statePath)?.packageVersion).toBe("0.1.9");
    } finally {
      if (canEnforceReadOnly) {
        chmodSync(pkgDirPath, 0o755);
        chmodSync(prefixBinDir, 0o755);
      }
    }

    // Content change under same version invalidates cache and updates disk.
    writeBundledSkill(fixture.pkgDir, SKILL_V2);
    const updated = maybeAutoSyncSkills(
      { commandPath: "whoami", dryRun: false },
      makeSkillRuntime(fixture, {
        currentVersion: "0.1.9",
        syncImpl: countingSync,
      }),
    );
    expect(updated.kind).toBe("synced");
    expect(syncCalls).toBe(3);
    expect(readFileSync(join(fixture.homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(
      SKILL_V2,
    );
    expect(readSkillSyncState(fixture.statePath)?.sha256).toBe(SKILL_V2_SHA);
  });

  it("skips on dry-run, skill sync, self-update, opt-out, CI/test, sudo root, local/npx, and unwritable/symlinked stateDir", () => {
    const fixture = createGlobalFixture(join(tempDir, "runtime-skips"), {
      version: "0.1.8",
      skillContent: SKILL_V1,
      linkBin: true,
    });
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });
    let syncCalls = 0;
    const countingSync: NonNullable<SkillSyncRuntime["syncImpl"]> = (opts) => {
      syncCalls += 1;
      return syncGlobalSkills(opts);
    };

    const cases: Array<readonly [{ commandPath?: string; dryRun?: boolean }, Partial<SkillSyncRuntime>]> = [
      [{ commandPath: "whoami", dryRun: true }, {}],
      [{ commandPath: "skill sync", dryRun: false }, {}],
      [{ commandPath: "whoami" }, { env: { [ENV_SKILL_SYNC]: "off" } }],
      [{ commandPath: "whoami" }, { env: { CI: "true" } }],
      [{ commandPath: "whoami" }, { env: { NODE_ENV: "test" } }],
      [{ commandPath: "whoami" }, { env: { VITEST: "1" } }],
      [{ commandPath: "whoami" }, { platform: "linux", env: { SUDO_UID: "1000" }, getuid: () => 0 }],
      [{ commandPath: "whoami" }, { modulePath: "/opt/repo/src/skills/postinstall.ts" }],
      [
        { commandPath: "whoami" },
        {
          platform: "linux",
          argv: [process.execPath, "/var/tmp/_npx/abc/node_modules/.bin/evalctl"],
          realpath: () => "/var/tmp/_npx/abc/node_modules/evalctl/dist/index.js",
          readManifest: () => ({ name: "evalctl", version: "0.1.8" }),
        },
      ],
      [
        { commandPath: "whoami" },
        { inspectStateDir: () => ({ ok: false, reason: "state directory is read-only" }) },
      ],
    ];

    for (const [opts, runtimeOverrides] of cases) {
      const res = maybeAutoSyncSkills(opts, makeSkillRuntime(fixture, { syncImpl: countingSync, ...runtimeOverrides }));
      expect(res.kind).toBe("skipped");
    }

    // Also test real symlinked stateDir when platform permits symlink creation.
    const targetDir = join(tempDir, "sym-target");
    mkdirSync(targetDir, { recursive: true });
    const symlinkedStateDir = join(tempDir, "sym-state");
    if (tryCreateDirSymlink(targetDir, symlinkedStateDir)) {
      const res = maybeAutoSyncSkills(
        { commandPath: "whoami" },
        makeSkillRuntime(fixture, { stateDir: symlinkedStateDir, syncImpl: countingSync }),
      );
      expect(res.kind).toBe("skipped");
    }

    expect(
      maybeAutoSyncSkills(
        { commandPath: "self-update", dryRun: false },
        makeSkillRuntime(fixture, { syncImpl: countingSync }),
      ),
    ).toEqual({ kind: "skipped", reason: "self-update command" });

    expect(syncCalls).toBe(0);
    expect(existsSync(fixture.statePath)).toBe(false);
    expect(existsSync(join(fixture.homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME))).toBe(false);

    // Missing bundled SKILL.md skips cleanly, and unexpected syncImpl errors never throw.
    const missingSkillFixture = createGlobalFixture(join(tempDir, "runtime-missing-skill"), {
      version: "0.1.8",
      linkBin: true,
    });
    expect(
      maybeAutoSyncSkills({ commandPath: "whoami" }, makeSkillRuntime(missingSkillFixture)),
    ).toMatchObject({ kind: "skipped" });

    expect(
      maybeAutoSyncSkills(
        { commandPath: "whoami" },
        makeSkillRuntime(fixture, {
          syncImpl: () => {
            throw new Error("unexpected runtime failure");
          },
        }),
      ),
    ).toEqual({ kind: "error", reason: "unexpected runtime failure" });
  });

  it("keeps --json stdout completely pure when autoSkillSync runs via runCli", async () => {
    const fixture = createGlobalFixture(join(tempDir, "cli-json"), {
      version: "0.1.8",
      skillContent: SKILL_V1,
      linkBin: true,
    });
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });

    const sandbox = new Sandbox();
    const fake = await startFakeServer();
    try {
      await signIn(fake, sandbox);

      const stdout = new CaptureStream();
      const stderr = new CaptureStream();
      const code = await runCli(["whoami", "--json"], {
        stdout,
        stderr,
        env: { EVALCTL_CONFIG: sandbox.configPath },
        platform: process.platform,
        autoSkillSync: true,
        skillSync: makeSkillRuntime(fixture, {
          currentVersion: "0.1.8",
          env: { EVALCTL_CONFIG: sandbox.configPath },
        }),
      });

      expect(code).toBe(0);
      expect(stderr.text()).toBe("");
      const parsed = JSON.parse(stdout.text()) as { me?: { email?: string } };
      expect(parsed.me?.email).toBe(EMAIL);
      expect(readFileSync(join(fixture.homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(
        SKILL_V1,
      );
    } finally {
      sandbox.cleanup();
      await fake.close();
    }
  });

  it("skips maybeAutoSyncSkills when runSelfUpdate returns updated after re-exec failure, preserving newer state", async () => {
    const fixture = createGlobalFixture(join(tempDir, "cli-reexec-fallback"), {
      version: "0.1.5",
      skillContent: SKILL_V1,
      linkBin: true,
    });
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });

    const sandbox = new Sandbox();
    const fake = await startFakeServer();
    try {
      await signIn(fake, sandbox);

      const childEnv: NodeJS.ProcessEnv = {
        EVALCTL_CONFIG: sandbox.configPath,
        PATH: process.env["PATH"] ?? (posix ? "/usr/bin" : "C:\\Windows\\System32"),
      };
      let runtimeSyncCalls = 0;
      const stdout = new CaptureStream();
      const stderr = new CaptureStream();
      const code = await runCli(["whoami", "--json"], {
        stdout,
        stderr,
        env: childEnv,
        platform: process.platform,
        autoUpdate: true,
        autoSkillSync: true,
        selfUpdate: {
          argv: [fixture.execPath, fixture.binPath, "whoami", "--json"],
          execPath: fixture.execPath,
          execArgv: [],
          homeDirectory: fixture.homeDir,
          stateDir: fixture.stateDir,
          now: () => new Date("2026-12-06T15:00:00Z"),
          modulePath: "/opt/evalctl-runtime/dist/self-update/run.js",
          currentVersion: "0.1.5",
          readNpmrc: () => undefined,
          notice: () => {},
          fetchImpl: async () =>
            new Response(JSON.stringify({ latest: "0.2.0" }), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
          spawnImpl: () => {
            writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.2.0" }));
            writeBundledSkill(fixture.pkgDir, SKILL_V2);
            const child = new MockSpawnChild();
            queueMicrotask(() => child.emit("close", 0, null));
            return child;
          },
          reexecImpl: async () => {
            throw new Error("EACCES");
          },
          ...(posix
            ? {}
            : {
                realpath: (target: string) =>
                  target === fixture.binPath ? realpathSync(fixture.entryPath) : realpathSync(target),
              }),
        },
        skillSync: makeSkillRuntime(fixture, {
          currentVersion: "0.1.5",
          env: childEnv,
          syncImpl: (opts) => {
            runtimeSyncCalls += 1;
            return syncGlobalSkills(opts);
          },
        }),
      });

      expect(code).toBe(0);
      const parsed = JSON.parse(stdout.text()) as { me?: { email?: string } };
      expect(parsed.me?.email).toBe(EMAIL);
      expect(runtimeSyncCalls).toBe(0);
      expect(readFileSync(join(fixture.homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(
        SKILL_V2,
      );
      expect(readSkillSyncState(fixture.statePath)).toEqual({
        version: 1,
        packageVersion: "0.2.0",
        sha256: SKILL_V2_SHA,
        syncedAt: "2026-12-06T15:00:00Z",
      });
    } finally {
      sandbox.cleanup();
      await fake.close();
    }
  });

  it("skips runtime autoSkillSync during self-update --check --json without writing cache or skill files", async () => {
    const fixture = createGlobalFixture(join(tempDir, "cli-self-update-check"), {
      version: "0.1.8",
      skillContent: SKILL_V1,
      linkBin: true,
    });
    mkdirSync(join(fixture.homeDir, ".agents"), { recursive: true });

    let syncCalls = 0;
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const code = await runCli(["self-update", "--check", "--json"], {
      stdout,
      stderr,
      env: {},
      platform: process.platform,
      autoSkillSync: true,
      selfUpdate: {
        argv: [fixture.execPath, fixture.binPath, "self-update", "--check", "--json"],
        execPath: fixture.execPath,
        execArgv: [],
        homeDirectory: fixture.homeDir,
        stateDir: fixture.stateDir,
        now: () => new Date("2026-12-06T16:00:00Z"),
        modulePath: "/opt/evalctl-runtime/dist/self-update/run.js",
        currentVersion: "0.1.8",
        readNpmrc: () => undefined,
        notice: () => {},
        fetchImpl: async () =>
          new Response(JSON.stringify({ latest: "0.1.8" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ...(posix
          ? {}
          : {
              realpath: (target: string) =>
                target === fixture.binPath ? realpathSync(fixture.entryPath) : realpathSync(target),
            }),
      },
      skillSync: makeSkillRuntime(fixture, {
        currentVersion: "0.1.8",
        syncImpl: (opts) => {
          syncCalls += 1;
          return syncGlobalSkills(opts);
        },
      }),
    });

    expect(code).toBe(0);
    expect(stderr.text()).toBe("");
    const parsed = JSON.parse(stdout.text()) as { ok?: boolean; check_only?: boolean };
    expect(parsed.ok).toBe(true);
    expect(parsed.check_only).toBe(true);
    expect(syncCalls).toBe(0);
    expect(existsSync(fixture.statePath)).toBe(false);
    expect(existsSync(join(fixture.homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME))).toBe(false);
  });
});
