import { existsSync } from "node:fs";
import { dirname, posix as posixPath, resolve, win32 as win32Path } from "node:path";
import { fileURLToPath } from "node:url";
import { errOut } from "../output.js";
import {
  detectInstallLocation,
  isUpgradableKind,
  type InstallKind,
  type PackageManifest,
} from "../self-update/install-location.js";
import { CI_ENV_VARS, ENV_DEBUG, isTruthyFlag } from "../self-update/policy.js";
import { sanitizeReason } from "../self-update/registry.js";
import { inspectStateDirWritable } from "../self-update/state.js";
import { errorMessage, utcNowIso } from "../util.js";
import { PROGRAM, VERSION } from "../version.js";
import {
  isSkillSyncDisabled,
  isSudoRoot,
  readBundledSkill,
  readSkillSyncState,
  resolveSkillSyncStateDir,
  resolveSkillSyncStatePath,
  syncGlobalSkills,
  writeSkillSyncState,
  type SkillSyncReport,
  type SyncGlobalSkillsOptions,
} from "./sync.js";
import { readEnvCaseAware } from "./targets.js";

export interface SkillSyncRuntime {
  readonly env: NodeJS.ProcessEnv;
  readonly argv: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly stateDir?: string;
  readonly packageDirectory?: string;
  readonly currentVersion: string;
  readonly now: () => Date;
  readonly modulePath?: string;
  readonly realpath?: (path: string) => string;
  readonly exists?: (path: string) => boolean;
  readonly readManifest?: (directory: string) => PackageManifest | undefined;
  readonly inspectStateDir?: (stateDir: string) => { readonly ok: boolean; readonly reason?: string };
  readonly getuid?: () => number;
  readonly notice?: (line: string) => void;
  readonly syncImpl?: (options: SyncGlobalSkillsOptions) => SkillSyncReport;
}

export type SkillLifecycleResult =
  | { readonly kind: "synced"; readonly report: SkillSyncReport }
  | { readonly kind: "cached"; readonly sha256: string }
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "error"; readonly reason: string };

export interface IsGlobalInstallOptions {
  readonly packageDirectory: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly modulePath?: string;
  readonly realpath?: (path: string) => string;
  readonly exists?: (path: string) => boolean;
  readonly readManifest?: (directory: string) => PackageManifest | undefined;
}

export type GlobalInstallCheck =
  | { readonly global: true; readonly kind: InstallKind }
  | { readonly global: false; readonly reason: string };

interface ResolvedSkillRuntime {
  readonly env: NodeJS.ProcessEnv;
  readonly argv: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly homeDirectory?: string;
  readonly stateDir?: string;
  readonly packageDirectory?: string;
  readonly currentVersion: string;
  readonly now: () => Date;
  readonly modulePath?: string;
  readonly realpath?: (path: string) => string;
  readonly exists?: (path: string) => boolean;
  readonly readManifest?: (directory: string) => PackageManifest | undefined;
  readonly inspectStateDir: (stateDir: string) => { readonly ok: boolean; readonly reason?: string };
  readonly getuid?: () => number;
  readonly notice: (line: string) => void;
  readonly syncImpl: (options: SyncGlobalSkillsOptions) => SkillSyncReport;
}

function defaultPackageDirectory(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function resolveRuntime(overrides?: Partial<SkillSyncRuntime>): ResolvedSkillRuntime {
  return {
    env: overrides?.env ?? process.env,
    argv: overrides?.argv ?? process.argv,
    platform: overrides?.platform ?? process.platform,
    ...(overrides?.homeDirectory === undefined ? {} : { homeDirectory: overrides.homeDirectory }),
    ...(overrides?.stateDir === undefined ? {} : { stateDir: overrides.stateDir }),
    ...(overrides?.packageDirectory === undefined ? {} : { packageDirectory: overrides.packageDirectory }),
    currentVersion: overrides?.currentVersion ?? VERSION,
    now: overrides?.now ?? (() => new Date()),
    ...(overrides?.modulePath === undefined ? {} : { modulePath: overrides.modulePath }),
    ...(overrides?.realpath === undefined ? {} : { realpath: overrides.realpath }),
    ...(overrides?.exists === undefined ? {} : { exists: overrides.exists }),
    ...(overrides?.readManifest === undefined ? {} : { readManifest: overrides.readManifest }),
    inspectStateDir: overrides?.inspectStateDir ?? inspectStateDirWritable,
    ...(overrides?.getuid === undefined ? {} : { getuid: overrides.getuid }),
    notice: overrides?.notice ?? ((line: string) => errOut(`${PROGRAM}: ${line}`)),
    syncImpl: overrides?.syncImpl ?? syncGlobalSkills,
  };
}

function debugLog(env: NodeJS.ProcessEnv, notice: (line: string) => void, message: string): void {
  if (isTruthyFlag(env[ENV_DEBUG])) {
    notice(`[skill-sync] ${sanitizeReason(message)}`);
  }
}

function toPosix(path: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? path.replaceAll("\\", "/") : path;
}

function isEphemeralRunnerPath(packageDirectory: string, platform: NodeJS.Platform): boolean {
  const posix = toPosix(packageDirectory, platform);
  const matchPath = platform === "win32" ? posix.toLowerCase() : posix;
  return (
    matchPath.includes("/_npx/") ||
    matchPath.includes("/dlx-") ||
    matchPath.includes("/pnpm/dlx/") ||
    matchPath.includes("/.cache/pnpm/dlx/") ||
    matchPath.includes("/pnpm-cache/dlx/") ||
    matchPath.includes("/bunx-")
  );
}

/** Returns `true` when running inside a CI runner or test harness environment. */
export function isCiOrTestEnv(env: NodeJS.ProcessEnv): boolean {
  for (const ciVar of CI_ENV_VARS) {
    if (isTruthyFlag(env[ciVar])) {
      return true;
    }
  }
  return env["NODE_ENV"] === "test" || isTruthyFlag(env["VITEST"]);
}

/**
 * Classifies whether a postinstall execution belongs to a real global installation,
 * with a narrow npm-global fallback for installations where the bin shim is linked after postinstall.
 */
export function isGlobalInstallForPostinstall(options: IsGlobalInstallOptions): GlobalInstallCheck {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const pathApi = platform === "win32" ? win32Path : posixPath;
  const exists = options.exists ?? ((target: string) => existsSync(target));

  const location = detectInstallLocation({
    binPath: pathApi.join(options.packageDirectory, "dist", "index.js"),
    platform,
    env,
    ...(options.modulePath === undefined ? {} : { modulePath: options.modulePath }),
    ...(options.realpath === undefined ? {} : { realpath: options.realpath }),
    ...(options.exists === undefined ? {} : { exists: options.exists }),
    ...(options.readManifest === undefined ? {} : { readManifest: options.readManifest }),
  });

  if (location.packageDirectory !== undefined && isEphemeralRunnerPath(location.packageDirectory, platform)) {
    return { global: false, reason: "ephemeral runner cache" };
  }

  if (isUpgradableKind(location.kind)) {
    return { global: true, kind: location.kind };
  }

  if (location.kind === "local" && location.packageDirectory !== undefined) {
    const globalFlag = readEnvCaseAware(env, "npm_config_global", platform)?.trim().toLowerCase() === "true";
    const locationFlag = readEnvCaseAware(env, "npm_config_location", platform)?.trim().toLowerCase() === "global";
    if (globalFlag || locationFlag) {
      const resolvedDir = location.packageDirectory;
      const posix = toPosix(resolvedDir, platform);
      const matchPath = platform === "win32" ? posix.toLowerCase() : posix;
      if (!matchPath.includes("/.pnpm/")) {
        const nodeModules = pathApi.dirname(resolvedDir);
        const nodeModulesName =
          platform === "win32" ? pathApi.basename(nodeModules).toLowerCase() : pathApi.basename(nodeModules);
        if (nodeModulesName === "node_modules") {
          const parent = pathApi.dirname(nodeModules);
          if (
            (platform === "win32" || pathApi.basename(parent) === "lib") &&
            !exists(pathApi.join(parent, "package.json"))
          ) {
            return { global: true, kind: "npm-global" };
          }
        }
      }
    }
  }

  return { global: false, reason: location.detail };
}

function resolveStateDirSafe(runtime: ResolvedSkillRuntime): string | undefined {
  if (runtime.stateDir !== undefined) {
    return runtime.stateDir;
  }
  try {
    return resolveSkillSyncStateDir({
      env: runtime.env,
      platform: runtime.platform,
      ...(runtime.homeDirectory === undefined ? {} : { home: runtime.homeDirectory }),
    });
  } catch {
    return undefined;
  }
}

function tryPersistSkillSyncState(runtime: ResolvedSkillRuntime, packageVersion: string, sha256: string): void {
  try {
    const stateDir = resolveStateDirSafe(runtime);
    if (stateDir === undefined) {
      debugLog(runtime.env, runtime.notice, "state directory unavailable; skipping cache write");
      return;
    }
    const dirCheck = runtime.inspectStateDir(stateDir);
    if (!dirCheck.ok) {
      debugLog(
        runtime.env,
        runtime.notice,
        `state directory not writable (${dirCheck.reason ?? "unavailable"}); skipping cache write`,
      );
      return;
    }
    writeSkillSyncState(resolveSkillSyncStatePath(stateDir), {
      version: 1,
      packageVersion,
      sha256,
      syncedAt: utcNowIso(runtime.now()),
    });
  } catch (err) {
    debugLog(runtime.env, runtime.notice, `failed to persist skill sync state: ${errorMessage(err)}`);
  }
}

/**
 * Postinstall lifecycle entry point: syncs bundled global agent skills on real global installs.
 * Never throws and never writes to stdout.
 */
export function runPostinstall(overrides?: Partial<SkillSyncRuntime>): SkillLifecycleResult {
  const runtime = resolveRuntime(overrides);
  try {
    const packageDirectory = runtime.packageDirectory ?? defaultPackageDirectory();

    if (isSkillSyncDisabled(runtime.env)) {
      const reason = "disabled by EVALCTL_SKILL_SYNC";
      debugLog(runtime.env, runtime.notice, `skipped: ${reason}`);
      return { kind: "skipped", reason };
    }
    if (isCiOrTestEnv(runtime.env)) {
      const reason = "disabled in CI or test environment";
      debugLog(runtime.env, runtime.notice, `skipped: ${reason}`);
      return { kind: "skipped", reason };
    }
    if (isSudoRoot(runtime.env, runtime.platform, runtime.getuid)) {
      const reason = "skipped under sudo root";
      debugLog(runtime.env, runtime.notice, `skipped: ${reason}`);
      return { kind: "skipped", reason };
    }

    const globalCheck = isGlobalInstallForPostinstall({
      packageDirectory,
      platform: runtime.platform,
      env: runtime.env,
      ...(runtime.modulePath === undefined ? {} : { modulePath: runtime.modulePath }),
      ...(runtime.realpath === undefined ? {} : { realpath: runtime.realpath }),
      ...(runtime.exists === undefined ? {} : { exists: runtime.exists }),
      ...(runtime.readManifest === undefined ? {} : { readManifest: runtime.readManifest }),
    });
    if (!globalCheck.global) {
      debugLog(runtime.env, runtime.notice, `skipped: ${globalCheck.reason}`);
      return { kind: "skipped", reason: globalCheck.reason };
    }

    const report = runtime.syncImpl({
      packageDirectory,
      version: runtime.currentVersion,
      ...(runtime.homeDirectory === undefined ? {} : { homeDirectory: runtime.homeDirectory }),
      env: runtime.env,
      platform: runtime.platform,
    });
    if (report.ok && report.sha256 !== undefined && report.skippedReason === undefined) {
      tryPersistSkillSyncState(runtime, runtime.currentVersion, report.sha256);
    }
    return { kind: "synced", report };
  } catch (err) {
    const reason = sanitizeReason(errorMessage(err));
    debugLog(runtime.env, runtime.notice, `postinstall skill sync error: ${reason}`);
    return { kind: "error", reason };
  }
}

/**
 * Post-verification self-update hook: syncs skills from the newly installed package directory.
 * Never throws and never writes to stdout.
 */
export function syncAfterSelfUpdate(
  options: { readonly packageDirectory: string; readonly version: string },
  overrides?: Partial<SkillSyncRuntime>,
): SkillLifecycleResult {
  const runtime = resolveRuntime(overrides);
  try {
    if (isSkillSyncDisabled(runtime.env)) {
      const reason = "disabled by EVALCTL_SKILL_SYNC";
      debugLog(runtime.env, runtime.notice, `skipped: ${reason}`);
      return { kind: "skipped", reason };
    }
    if (isCiOrTestEnv(runtime.env)) {
      const reason = "disabled in CI or test environment";
      debugLog(runtime.env, runtime.notice, `sync-after-update skipped: ${reason}`);
      return { kind: "skipped", reason };
    }
    if (isSudoRoot(runtime.env, runtime.platform, runtime.getuid)) {
      const reason = "skipped under sudo root";
      debugLog(runtime.env, runtime.notice, `skipped: ${reason}`);
      return { kind: "skipped", reason };
    }

    const report = runtime.syncImpl({
      packageDirectory: options.packageDirectory,
      version: options.version,
      ...(runtime.homeDirectory === undefined ? {} : { homeDirectory: runtime.homeDirectory }),
      env: runtime.env,
      platform: runtime.platform,
    });
    if (report.ok && report.sha256 !== undefined && report.skippedReason === undefined) {
      tryPersistSkillSyncState(runtime, options.version, report.sha256);
    }
    return { kind: "synced", report };
  } catch (err) {
    const reason = sanitizeReason(errorMessage(err));
    debugLog(runtime.env, runtime.notice, `self-update skill sync error: ${reason}`);
    return { kind: "error", reason };
  }
}

/**
 * Cached pre-command global skill auto-sync for global CLI runs.
 * Uses `skill-sync-state.json` to skip repeated scans in O(1) when version and SHA-256 match.
 * Never throws and never writes to stdout.
 */
export function maybeAutoSyncSkills(
  options: { readonly commandPath?: string; readonly dryRun?: boolean } = {},
  overrides?: Partial<SkillSyncRuntime>,
): SkillLifecycleResult {
  const runtime = resolveRuntime(overrides);
  try {
    if (options.dryRun === true) {
      const reason = "skipped during --dry-run";
      debugLog(runtime.env, runtime.notice, `skipped: ${reason}`);
      return { kind: "skipped", reason };
    }
    if (options.commandPath === "skill sync" || options.commandPath === "self-update") {
      const reason = options.commandPath === "skill sync" ? "explicit skill sync command" : "self-update command";
      debugLog(runtime.env, runtime.notice, `skipped: ${reason}`);
      return { kind: "skipped", reason };
    }
    if (isSkillSyncDisabled(runtime.env)) {
      const reason = "disabled by EVALCTL_SKILL_SYNC";
      debugLog(runtime.env, runtime.notice, `skipped: ${reason}`);
      return { kind: "skipped", reason };
    }
    if (isCiOrTestEnv(runtime.env)) {
      const reason = "disabled in CI or test environment";
      debugLog(runtime.env, runtime.notice, `skipped: ${reason}`);
      return { kind: "skipped", reason };
    }
    if (isSudoRoot(runtime.env, runtime.platform, runtime.getuid)) {
      const reason = "skipped under sudo root";
      debugLog(runtime.env, runtime.notice, `skipped: ${reason}`);
      return { kind: "skipped", reason };
    }

    const location = detectInstallLocation({
      binPath: runtime.argv[1] ?? "",
      platform: runtime.platform,
      env: runtime.env,
      ...(runtime.modulePath === undefined ? {} : { modulePath: runtime.modulePath }),
      ...(runtime.realpath === undefined ? {} : { realpath: runtime.realpath }),
      ...(runtime.exists === undefined ? {} : { exists: runtime.exists }),
      ...(runtime.readManifest === undefined ? {} : { readManifest: runtime.readManifest }),
    });
    if (!isUpgradableKind(location.kind) || location.packageDirectory === undefined) {
      debugLog(runtime.env, runtime.notice, `skipped: ${location.detail}`);
      return { kind: "skipped", reason: location.detail };
    }

    const stateDir = resolveStateDirSafe(runtime);
    if (stateDir === undefined) {
      const reason = "state directory is unavailable";
      debugLog(runtime.env, runtime.notice, `skipped: ${reason}`);
      return { kind: "skipped", reason };
    }
    const dirCheck = runtime.inspectStateDir(stateDir);
    if (!dirCheck.ok) {
      const reason = dirCheck.reason ?? "state directory is not writable";
      debugLog(runtime.env, runtime.notice, `skipped: ${reason}`);
      return { kind: "skipped", reason };
    }

    const packageDirectory = runtime.packageDirectory ?? location.packageDirectory;
    const bundled = readBundledSkill(packageDirectory);
    if (!bundled.ok) {
      debugLog(runtime.env, runtime.notice, `skipped: ${bundled.reason}`);
      return { kind: "skipped", reason: bundled.reason };
    }

    const statePath = resolveSkillSyncStatePath(stateDir);
    const state = readSkillSyncState(statePath);
    if (state?.packageVersion === runtime.currentVersion && state.sha256 === bundled.sha256) {
      debugLog(runtime.env, runtime.notice, `cached (${runtime.currentVersion})`);
      return { kind: "cached", sha256: bundled.sha256 };
    }

    const report = runtime.syncImpl({
      packageDirectory,
      version: runtime.currentVersion,
      ...(runtime.homeDirectory === undefined ? {} : { homeDirectory: runtime.homeDirectory }),
      env: runtime.env,
      platform: runtime.platform,
    });
    if (report.ok && report.sha256 !== undefined && report.skippedReason === undefined) {
      try {
        writeSkillSyncState(statePath, {
          version: 1,
          packageVersion: runtime.currentVersion,
          sha256: report.sha256,
          syncedAt: utcNowIso(runtime.now()),
        });
      } catch (err) {
        debugLog(runtime.env, runtime.notice, `failed to persist skill sync state: ${errorMessage(err)}`);
      }
    }
    return { kind: "synced", report };
  } catch (err) {
    const reason = sanitizeReason(errorMessage(err));
    debugLog(runtime.env, runtime.notice, `runtime skill sync error: ${reason}`);
    return { kind: "error", reason };
  }
}
