import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { posix as posixPath, win32 as win32Path } from "node:path";
import { tryLstat } from "../fsutil.js";
import { errOut } from "../output.js";
import { syncAfterSelfUpdate } from "../skills/postinstall.js";
import { errorMessage, nonEmptyString, utcNowIso } from "../util.js";
import { PROGRAM, VERSION } from "../version.js";
import {
  detectInstallLocation,
  findPackageManifest,
  PACKAGE_NAME,
  readPackageManifest,
  type InstallLocation,
  type PackageManifest,
} from "./install-location.js";
import {
  buildInstallCommand,
  DEFAULT_INSTALL_TIMEOUT_MS,
  manualInstallCommand,
  runInstall,
  type SpawnLike,
} from "./installer.js";
import {
  ENV_DEBUG,
  isTruthyFlag,
  resolveCheckIntervalMs,
  resolveUpdatePolicy,
  type PolicyDecision,
} from "./policy.js";
import { reexecEnvironment, reexecProcess, resolveVerifiedEntryPath, type ReexecImpl } from "./reexec.js";
import {
  DEFAULT_CHECK_TIMEOUT_MS,
  ENV_NPM_REGISTRY,
  fetchLatestVersion,
  MANUAL_CHECK_TIMEOUT_MS,
  readUserNpmrc,
  resolveRegistryUrl,
  sanitizeReason,
  type LatestVersionResult,
  type ResolvedRegistryUrl,
} from "./registry.js";
import { isCanonicalStableVersion, isNewerStableRelease } from "./semver.js";
import {
  acquireUpdateLock,
  clearFailure,
  inspectStateDirWritable,
  patchUpdateState,
  readUpdateState,
  resolveUpdateLockPath,
  resolveUpdateStateDir,
  resolveUpdateStatePath,
  type UpdateLock,
  type UpdateState,
} from "./state.js";

export const FAILURE_BACKOFF_MS = 15 * 60_000;
export const NOTIFY_INTERVAL_MS = 24 * 60 * 60_000;
export const INSTALL_RETRY_BACKOFF_MS = 24 * 60 * 60_000;

export type SelfUpdateOutcome =
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "current"; readonly latest: string }
  | { readonly kind: "notified"; readonly latest: string; readonly reason: string }
  | { readonly kind: "updated"; readonly from: string; readonly to: string }
  | { readonly kind: "reexecuted"; readonly from: string; readonly to: string; readonly exitCode: number }
  | { readonly kind: "failed"; readonly latest: string; readonly reason: string };

export interface SelfUpdateStatus {
  readonly packageName: string;
  readonly installed: string;
  readonly latest?: string;
  readonly checkError?: string;
  readonly updateAvailable: boolean;
  readonly policy: PolicyDecision;
  readonly location: InstallLocation;
  readonly registryUrl: string;
  readonly registryError?: string;
  readonly statePath: string;
  readonly manualCommand: string;
}

export interface SelfUpdateRuntime {
  readonly env: NodeJS.ProcessEnv;
  readonly argv: readonly string[];
  readonly execPath: string;
  readonly execArgv: readonly string[];
  readonly platform: NodeJS.Platform;
  readonly homeDirectory: string;
  readonly stateDir: string;
  readonly now: () => Date;
  readonly fetchImpl: typeof fetch;
  readonly spawnImpl: SpawnLike;
  readonly reexecImpl: ReexecImpl;
  readonly checkTimeoutMs?: number;
  readonly installTimeoutMs: number;
  readonly realpath: (path: string) => string;
  readonly isWritable?: (path: string) => boolean;
  readonly exists?: (path: string) => boolean;
  readonly readManifest: (directory: string) => PackageManifest | undefined;
  readonly readNpmrc: (homeDir: string) => string | undefined;
  readonly inspectStateDir: (stateDir: string) => { readonly ok: boolean; readonly reason?: string };
  readonly isPidAlive?: (pid: number) => boolean;
  readonly modulePath?: string;
  readonly notice: (line: string) => void;
  readonly currentVersion: string;
  readonly syncSkills?: (packageDirectory: string, version: string) => void;
}

export interface SelfUpdateOptions {
  readonly commandPath?: string;
  readonly dryRun?: boolean;
  readonly manual?: boolean;
  readonly reexec?: boolean;
  readonly prefetchedLatest?: LatestVersionResult;
  readonly silent?: boolean;
}

function resolveRuntimeRegistry(runtime: SelfUpdateRuntime): ResolvedRegistryUrl {
  const npmrc =
    nonEmptyString(runtime.env[ENV_NPM_REGISTRY]) !== undefined ? undefined : runtime.readNpmrc(runtime.homeDirectory);
  return resolveRegistryUrl(runtime.env, npmrc);
}

function failOrSkip(runtime: SelfUpdateRuntime, manual: boolean, reason: string, latest = ""): SelfUpdateOutcome {
  if (manual) {
    return { kind: "failed", latest, reason };
  }
  debugLog(runtime, `skipped: ${reason}`);
  return { kind: "skipped", reason };
}

function resolveRuntime(overrides?: Partial<SelfUpdateRuntime>): SelfUpdateRuntime {
  const env = overrides?.env ?? process.env;
  const platform = overrides?.platform ?? process.platform;
  const homeDirectory = overrides?.homeDirectory ?? homedir();
  const stateDir = overrides?.stateDir ?? resolveUpdateStateDir({ env, platform, home: homeDirectory });

  return {
    env,
    argv: overrides?.argv ?? process.argv,
    execPath: overrides?.execPath ?? process.execPath,
    execArgv: overrides?.execArgv ?? process.execArgv,
    platform,
    homeDirectory,
    stateDir,
    now: overrides?.now ?? (() => new Date()),
    fetchImpl: overrides?.fetchImpl ?? fetch,
    spawnImpl: overrides?.spawnImpl ?? spawn,
    reexecImpl: overrides?.reexecImpl ?? ((request) => reexecProcess(request, { platform })),
    ...(overrides?.checkTimeoutMs === undefined ? {} : { checkTimeoutMs: overrides.checkTimeoutMs }),
    installTimeoutMs: overrides?.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS,
    realpath: overrides?.realpath ?? ((target: string) => realpathSync(target)),
    ...(overrides?.isWritable === undefined ? {} : { isWritable: overrides.isWritable }),
    ...(overrides?.exists === undefined ? {} : { exists: overrides.exists }),
    readManifest: overrides?.readManifest ?? readPackageManifest,
    readNpmrc: overrides?.readNpmrc ?? readUserNpmrc,
    inspectStateDir: overrides?.inspectStateDir ?? inspectStateDirWritable,
    ...(overrides?.isPidAlive === undefined ? {} : { isPidAlive: overrides.isPidAlive }),
    ...(overrides?.modulePath === undefined ? {} : { modulePath: overrides.modulePath }),
    notice: overrides?.notice ?? ((line: string) => errOut(`${PROGRAM}: ${line}`)),
    currentVersion: overrides?.currentVersion ?? VERSION,
    ...(overrides?.syncSkills === undefined ? {} : { syncSkills: overrides.syncSkills }),
  };
}

function detectRuntimeLocation(runtime: SelfUpdateRuntime): InstallLocation {
  return detectInstallLocation({
    binPath: runtime.argv[1] ?? "",
    platform: runtime.platform,
    env: runtime.env,
    realpath: runtime.realpath,
    readManifest: runtime.readManifest,
    ...(runtime.modulePath === undefined ? {} : { modulePath: runtime.modulePath }),
    ...(runtime.isWritable === undefined ? {} : { isWritable: runtime.isWritable }),
    ...(runtime.exists === undefined ? {} : { exists: runtime.exists }),
  });
}

function debugLog(runtime: SelfUpdateRuntime, message: string): void {
  if (isTruthyFlag(runtime.env[ENV_DEBUG])) {
    runtime.notice(`[self-update] ${sanitizeReason(message)}`);
  }
}

function ageMs(timestamp: string | undefined, nowMs: number): number {
  if (timestamp === undefined) {
    return Number.POSITIVE_INFINITY;
  }
  const parsed = Date.parse(timestamp);
  if (!Number.isFinite(parsed)) {
    return Number.POSITIVE_INFINITY;
  }
  const delta = nowMs - parsed;
  return delta < 0 ? Number.POSITIVE_INFINITY : delta;
}

function tryPatchUpdateState(
  statePath: string,
  mutator: (current: UpdateState) => UpdateState,
  runtime: SelfUpdateRuntime,
): UpdateState {
  try {
    return patchUpdateState(statePath, mutator);
  } catch (err) {
    debugLog(runtime, `failed to update state: ${errorMessage(err)}`);
    return mutator(readUpdateState(statePath));
  }
}

function handleCheckFailure(
  runtime: SelfUpdateRuntime,
  statePath: string,
  nowIso: string,
  reason: string,
  manual: boolean,
): SelfUpdateOutcome {
  tryPatchUpdateState(
    statePath,
    (prev) => ({ ...prev, lastFailureAt: nowIso, lastFailureReason: reason }),
    runtime,
  );
  return failOrSkip(runtime, manual, reason);
}

function handleInstallFailure(
  runtime: SelfUpdateRuntime,
  statePath: string,
  latest: string,
  manualCmd: string,
  reason: string,
  silent: boolean,
  interrupted = false,
): SelfUpdateOutcome {
  if (!interrupted) {
    const finishedAt = utcNowIso(runtime.now());
    tryPatchUpdateState(
      statePath,
      (prev) => ({
        ...prev,
        lastInstall: { version: latest, at: finishedAt, ok: false, reason },
      }),
      runtime,
    );
  }
  if (!silent) {
    runtime.notice(`update to ${latest} failed (${reason}); run '${manualCmd}' to update manually`);
  }
  return { kind: "failed", latest, reason };
}

function maybeNotifyOnce(
  runtime: SelfUpdateRuntime,
  statePath: string,
  state: UpdateState,
  latest: string,
  nowMs: number,
  nowIso: string,
  manual: boolean,
  silent: boolean,
  message: string,
): UpdateState {
  const recentlyNotified =
    !manual && state.notifiedVersion === latest && ageMs(state.notifiedAt, nowMs) < NOTIFY_INTERVAL_MS;
  if (silent || recentlyNotified) {
    return state;
  }
  runtime.notice(message);
  return tryPatchUpdateState(
    statePath,
    (prev) => ({
      ...prev,
      notifiedVersion: latest,
      notifiedAt: nowIso,
    }),
    runtime,
  );
}

type PostInstallVerification =
  | { readonly ok: true; readonly entryPath: string; readonly packageDirectory: string }
  | { readonly ok: false; readonly reason: string };

function verifyInstalledPackage(
  binPath: string,
  expectedVersion: string,
  runtime: SelfUpdateRuntime,
  hasCustomReadManifest: boolean,
): PostInstallVerification {
  let newResolvedBin: string;
  try {
    newResolvedBin = runtime.realpath(binPath);
  } catch (err) {
    return {
      ok: false,
      reason: `post-install verification failed: ${sanitizeReason(errorMessage(err))}`,
    };
  }

  const pathApi = runtime.platform === "win32" ? win32Path : posixPath;
  const found = findPackageManifest(pathApi.dirname(newResolvedBin), PACKAGE_NAME, runtime.readManifest);
  if (found === undefined) {
    return {
      ok: false,
      reason: "post-install verification failed: could not locate updated package manifest",
    };
  }
  if (found.manifest.name !== PACKAGE_NAME || found.manifest.version !== expectedVersion) {
    return {
      ok: false,
      reason: `post-install verification failed: expected ${PACKAGE_NAME}@${expectedVersion} but found ${found.manifest.name}@${found.manifest.version}`,
    };
  }

  const verifiedReal = resolveVerifiedEntryPath(found.directory);
  if (verifiedReal !== undefined) {
    return { ok: true, entryPath: verifiedReal, packageDirectory: found.directory };
  }

  if (hasCustomReadManifest) {
    const base = pathApi.resolve(found.directory);
    const candidate = pathApi.resolve(base, "dist", "index.js");
    const rel = pathApi.relative(base, candidate);
    const inside =
      rel !== "" && rel !== ".." && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel);
    if (inside) {
      if (runtime.exists !== undefined) {
        if (runtime.exists(candidate)) {
          return { ok: true, entryPath: candidate, packageDirectory: found.directory };
        }
      } else if (tryLstat(found.directory) === undefined) {
        return { ok: true, entryPath: candidate, packageDirectory: found.directory };
      }
    }
  }

  return {
    ok: false,
    reason: `post-install verification failed: missing ${PACKAGE_NAME} entrypoint`,
  };
}

/**
 * Inspects installation status, effective update policy, registry URL, and performs one fresh version check
 * without writing any state files (safe on read-only systems).
 */
export async function inspectSelfUpdate(
  options?: { readonly manual?: boolean },
  runtimeOverrides?: Partial<SelfUpdateRuntime>,
): Promise<{ readonly status: SelfUpdateStatus; readonly latestResult?: LatestVersionResult }> {
  const runtime = resolveRuntime(runtimeOverrides);
  const manual = options?.manual ?? true;
  const location = detectRuntimeLocation(runtime);
  const policy = resolveUpdatePolicy({ env: runtime.env, location, manual });
  const registry = resolveRuntimeRegistry(runtime);
  const statePath = resolveUpdateStatePath(runtime.stateDir);

  let latestResult: LatestVersionResult | undefined;
  let latest: string | undefined;
  let checkError: string | undefined;

  if (registry.error === undefined) {
    latestResult = await fetchLatestVersion(PACKAGE_NAME, registry.url, {
      timeoutMs: runtime.checkTimeoutMs ?? (manual ? MANUAL_CHECK_TIMEOUT_MS : DEFAULT_CHECK_TIMEOUT_MS),
      fetchImpl: runtime.fetchImpl,
    });
    if (latestResult.ok) {
      latest = latestResult.version;
    } else {
      checkError = latestResult.reason;
    }
  } else {
    checkError = registry.error;
  }

  const updateAvailable = latest !== undefined && isNewerStableRelease(latest, runtime.currentVersion);
  const manualCommand = manualInstallCommand(location.kind, updateAvailable ? latest : undefined);

  return {
    status: {
      packageName: PACKAGE_NAME,
      installed: runtime.currentVersion,
      ...(latest === undefined ? {} : { latest }),
      ...(checkError === undefined ? {} : { checkError }),
      updateAvailable,
      policy,
      location,
      registryUrl: registry.url,
      ...(registry.error === undefined ? {} : { registryError: registry.error }),
      statePath,
      manualCommand,
    },
    ...(latestResult === undefined ? {} : { latestResult }),
  };
}

/**
 * Orchestrates automatic and manual self-updates: policy gates, read-only dir protection, registry check/caching,
 * 15m/24h backoffs, exclusive locking, sandboxed installation, post-install verification, and process re-exec.
 */
export async function runSelfUpdate(
  options: SelfUpdateOptions = {},
  runtimeOverrides?: Partial<SelfUpdateRuntime>,
): Promise<SelfUpdateOutcome> {
  const runtime = resolveRuntime(runtimeOverrides);
  const manual = options.manual === true;
  const dryRun = options.dryRun === true;
  const silent = options.silent === true;
  const hasCustomReadManifest = runtimeOverrides?.readManifest !== undefined;
  let knownLatest = "";

  try {
    // 1. Detect install location and evaluate policy before touching disk or network.
    const location = detectRuntimeLocation(runtime);
    const policy = resolveUpdatePolicy({
      env: runtime.env,
      location,
      ...(options.commandPath === undefined ? {} : { commandPath: options.commandPath }),
      dryRun,
      manual,
    });
    if (policy.policy === "off") {
      debugLog(runtime, `skipped: ${policy.reason}`);
      return { kind: "skipped", reason: policy.reason };
    }

    // 2. Refuse uncached automatic network traffic when stateDir is read-only or symlinked.
    if (!manual) {
      const dirCheck = runtime.inspectStateDir(runtime.stateDir);
      if (!dirCheck.ok) {
        const reason = dirCheck.reason ?? "state directory is not writable";
        debugLog(runtime, `skipped: ${reason}`);
        return { kind: "skipped", reason };
      }
    }

    // 3. Resolve registry URL lazily from EVALCTL_NPM_REGISTRY or $HOME/.npmrc.
    const registry = resolveRuntimeRegistry(runtime);
    if (registry.error !== undefined) {
      return failOrSkip(runtime, manual, registry.error);
    }

    // 4. Resolve latest version via prefetched result, cache, 15m failure backoff, or fresh registry check.
    const statePath = resolveUpdateStatePath(runtime.stateDir);
    const nowDate = runtime.now();
    const nowMs = nowDate.getTime();
    const nowIso = utcNowIso(nowDate);
    const intervalMs = resolveCheckIntervalMs(runtime.env);
    let state = readUpdateState(statePath);
    let latest: string;

    if (options.prefetchedLatest !== undefined) {
      const prefetched = options.prefetchedLatest;
      if (!prefetched.ok) {
        return handleCheckFailure(runtime, statePath, nowIso, sanitizeReason(prefetched.reason), manual);
      }
      if (!isCanonicalStableVersion(prefetched.version)) {
        return failOrSkip(runtime, manual, "registry returned an invalid version");
      }
      latest = prefetched.version;
      state = tryPatchUpdateState(
        statePath,
        (prev) => ({ ...clearFailure(prev), checkedAt: nowIso, latest }),
        runtime,
      );
    } else {
      const checkedAge = ageMs(state.checkedAt, nowMs);
      const failureAge = ageMs(state.lastFailureAt, nowMs);

      if (!manual && state.latest !== undefined && isCanonicalStableVersion(state.latest) && checkedAge < intervalMs) {
        latest = state.latest;
      } else if (!manual && state.lastFailureAt !== undefined && failureAge < FAILURE_BACKOFF_MS) {
        const reason = "recent registry failure backoff";
        debugLog(runtime, `skipped: ${reason}`);
        return { kind: "skipped", reason };
      } else {
        const fetched = await fetchLatestVersion(PACKAGE_NAME, registry.url, {
          timeoutMs: runtime.checkTimeoutMs ?? (manual ? MANUAL_CHECK_TIMEOUT_MS : DEFAULT_CHECK_TIMEOUT_MS),
          fetchImpl: runtime.fetchImpl,
        });
        if (!fetched.ok) {
          return handleCheckFailure(runtime, statePath, nowIso, fetched.reason, manual);
        }
        latest = fetched.version;
        state = tryPatchUpdateState(
          statePath,
          (prev) => ({ ...clearFailure(prev), checkedAt: nowIso, latest }),
          runtime,
        );
      }
    }

    knownLatest = latest;

    // 5. Bail early when installed version is already current or newer.
    if (!isNewerStableRelease(latest, runtime.currentVersion)) {
      return { kind: "current", latest };
    }

    const manualCmd = manualInstallCommand(location.kind, latest);

    // 6. Notify-only mode (explicit notify or non-writable install dir).
    if (policy.policy === "notify") {
      maybeNotifyOnce(
        runtime,
        statePath,
        state,
        latest,
        nowMs,
        nowIso,
        manual,
        silent,
        `update available: ${runtime.currentVersion} -> ${latest} (${policy.reason}); run '${manualCmd}' to update`,
      );
      return { kind: "notified", latest, reason: policy.reason };
    }

    // 7. Suppress repeated auto-install attempts for the same failing version for 24h.
    if (
      !manual &&
      state.lastInstall?.ok === false &&
      state.lastInstall.version === latest &&
      ageMs(state.lastInstall.at, nowMs) < INSTALL_RETRY_BACKOFF_MS
    ) {
      const cachedReason =
        state.lastInstall.reason !== undefined ? sanitizeReason(state.lastInstall.reason).trim() : "";
      const reason = cachedReason !== "" ? cachedReason : `recent install attempt to ${latest} failed`;
      maybeNotifyOnce(
        runtime,
        statePath,
        state,
        latest,
        nowMs,
        nowIso,
        false,
        silent,
        `update to ${latest} was previously unsuccessful (${reason}); run '${manualCmd}' to update manually`,
      );
      return { kind: "notified", latest, reason };
    }

    // 8. Build sandboxed install command; degrade unsupported platforms/managers to notify.
    const command = buildInstallCommand({
      location,
      version: latest,
      registryUrl: registry.url,
      execPath: runtime.execPath,
      platform: runtime.platform,
      ...(runtime.exists === undefined ? {} : { exists: runtime.exists }),
      realpath: runtime.realpath,
    });
    if (command === undefined) {
      const reason = `automatic update is unsupported for ${location.kind}; run '${manualCmd}' manually`;
      maybeNotifyOnce(
        runtime,
        statePath,
        state,
        latest,
        nowMs,
        nowIso,
        manual,
        silent,
        `update available: ${runtime.currentVersion} -> ${latest}; run '${manualCmd}' to update`,
      );
      return { kind: "notified", latest, reason };
    }

    // 9. Verify private stateDir and acquire exclusive lock before running installer.
    const dirCheck = runtime.inspectStateDir(runtime.stateDir);
    if (!dirCheck.ok) {
      return failOrSkip(runtime, manual, dirCheck.reason ?? "state directory is not writable", latest);
    }

    const lockPath = resolveUpdateLockPath(runtime.stateDir);
    let lock: UpdateLock | undefined;
    try {
      lock = acquireUpdateLock(lockPath, {
        now: nowDate,
        staleMs: runtime.installTimeoutMs + 60_000,
        ...(runtime.isPidAlive === undefined ? {} : { isPidAlive: runtime.isPidAlive }),
      });
    } catch (err) {
      return failOrSkip(runtime, manual, sanitizeReason(errorMessage(err)), latest);
    }

    if (lock === undefined) {
      return failOrSkip(
        runtime,
        manual,
        manual ? "another update is already in progress" : "another update is in progress",
        latest,
      );
    }

    // 10. Install and verify under the lock, always releasing before re-exec (since execve does not return).
    let verifiedEntryPath: string;
    try {
      if (!silent) {
        runtime.notice(`updating ${runtime.currentVersion} -> ${latest} ...`);
      }

      const installResult = await runInstall(command, {
        cwd: runtime.stateDir,
        env: runtime.env,
        timeoutMs: runtime.installTimeoutMs,
        spawnImpl: runtime.spawnImpl,
      });
      if (!installResult.ok) {
        return handleInstallFailure(
          runtime,
          statePath,
          latest,
          manualCmd,
          installResult.reason,
          silent,
          installResult.interrupted === true,
        );
      }

      const verified = verifyInstalledPackage(
        runtime.argv[1] ?? "",
        latest,
        runtime,
        hasCustomReadManifest,
      );
      if (!verified.ok) {
        return handleInstallFailure(runtime, statePath, latest, manualCmd, verified.reason, silent);
      }

      verifiedEntryPath = verified.entryPath;
      try {
        if (runtime.syncSkills !== undefined) {
          runtime.syncSkills(verified.packageDirectory, latest);
        } else {
          syncAfterSelfUpdate(
            { packageDirectory: verified.packageDirectory, version: latest },
            {
              env: runtime.env,
              platform: runtime.platform,
              homeDirectory: runtime.homeDirectory,
              stateDir: runtime.stateDir,
              now: runtime.now,
              inspectStateDir: runtime.inspectStateDir,
              notice: runtime.notice,
            },
          );
        }
      } catch (err) {
        debugLog(runtime, `skill sync after update failed: ${errorMessage(err)}`);
      }
      const finishedAt = utcNowIso(runtime.now());
      tryPatchUpdateState(
        statePath,
        (prev) => ({
          ...clearFailure(prev),
          checkedAt: finishedAt,
          latest,
          lastInstall: { version: latest, at: finishedAt, ok: true },
        }),
        runtime,
      );
    } finally {
      lock.release();
    }

    // 11. Re-execute into the verified new entrypoint in automatic mode (with graceful fallback).
    if (options.reexec === false || manual) {
      return { kind: "updated", from: runtime.currentVersion, to: latest };
    }

    if (!silent) {
      runtime.notice(`updated to ${latest}; re-running the command`);
    }
    try {
      const reexecResult = await runtime.reexecImpl({
        execPath: runtime.execPath,
        execArgv: runtime.execArgv,
        entryPath: verifiedEntryPath,
        args: runtime.argv.slice(2),
        env: reexecEnvironment(runtime.env),
      });
      return {
        kind: "reexecuted",
        from: runtime.currentVersion,
        to: latest,
        exitCode: reexecResult.exitCode,
      };
    } catch (err) {
      if (!silent) {
        runtime.notice(
          `updated to ${latest}, but re-exec failed (${sanitizeReason(errorMessage(err))}); continuing on ${runtime.currentVersion}`,
        );
      }
      return { kind: "updated", from: runtime.currentVersion, to: latest };
    }
  } catch (err) {
    return failOrSkip(runtime, manual, sanitizeReason(errorMessage(err)), knownLatest);
  }
}
