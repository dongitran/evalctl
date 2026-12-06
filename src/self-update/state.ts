import { randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  futimesSync,
  mkdirSync,
  openSync,
  readSync,
  unlinkSync,
  writeSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { O_NOFOLLOW_SAFE, O_NONBLOCK_SAFE, tryLstat, writeFileAtomic } from "../fsutil.js";
import { errorCode, errorMessage, isObject, nonEmptyString, type JsonObject } from "../util.js";

export const UPDATE_STATE_FILENAME = "update-state.json";
export const UPDATE_LOCK_FILENAME = "update.lock";
export const UPDATE_REAP_LOCK_FILENAME = "update.lock.reap";
export const MAX_UPDATE_STATE_BYTES = 64 * 1024;
export const DEFAULT_LOCK_STALE_MS = 240_000;
export const REAP_LOCK_STALE_MS = 30_000;

const MAX_LOCK_BYTES = 4096;

export interface InstallAttempt {
  readonly version: string;
  readonly at: string;
  readonly ok: boolean;
  readonly reason?: string;
}

export interface UpdateState {
  readonly version: 1;
  readonly checkedAt?: string;
  readonly latest?: string;
  readonly lastFailureAt?: string;
  readonly lastFailureReason?: string;
  readonly notifiedVersion?: string;
  readonly notifiedAt?: string;
  readonly lastInstall?: InstallAttempt;
}

export const EMPTY_UPDATE_STATE: UpdateState = { version: 1 };

export interface UpdateLock {
  readonly token: string;
  release: () => void;
}

/** Resolves the private per-user directory for self-update state and lock files (ignores `EVALCTL_CONFIG`). */
export function resolveUpdateStateDir(
  context: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; home?: string } = {},
): string {
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  const home = context.home ?? homedir();
  const base =
    platform === "win32"
      ? (nonEmptyString(env["APPDATA"]) ?? join(home, ".config"))
      : (nonEmptyString(env["XDG_CONFIG_HOME"]) ?? join(home, ".config"));
  return join(base, "evalctl");
}

export function resolveUpdateStatePath(stateDir: string): string {
  return join(stateDir, UPDATE_STATE_FILENAME);
}

export function resolveUpdateLockPath(stateDir: string): string {
  return join(stateDir, UPDATE_LOCK_FILENAME);
}

/**
 * Checks whether `dirPath` (if present), its immediate parent (when `dirPath` exists), or its nearest existing ancestor
 * is a symbolic link. Returns the offending symlink path or `undefined`.
 */
function findSymlinkUpToNearestExisting(dirPath: string): string | undefined {
  const selfStat = tryLstat(dirPath);
  if (selfStat !== undefined) {
    if (selfStat.isSymbolicLink()) {
      return dirPath;
    }
    const parent = dirname(dirPath);
    if (parent !== dirPath && tryLstat(parent)?.isSymbolicLink() === true) {
      return parent;
    }
    return undefined;
  }

  let current = dirname(dirPath);
  for (;;) {
    const stat = tryLstat(current);
    if (stat !== undefined) {
      return stat.isSymbolicLink() ? current : undefined;
    }
    const parent = dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function refuseSymlinkedDir(dirPath: string): void {
  const symlink = findSymlinkUpToNearestExisting(dirPath);
  if (symlink !== undefined) {
    throw new Error(`Refusing symbolic link directory: ${symlink}`);
  }
}

/** Inspects whether `stateDir` (or its nearest existing ancestor) is a real, writable directory without creating it. */
export function inspectStateDirWritable(stateDir: string): { readonly ok: boolean; readonly reason?: string } {
  if (stateDir.trim() === "") {
    return { ok: false, reason: "state directory path is empty" };
  }
  try {
    const symlink = findSymlinkUpToNearestExisting(stateDir);
    if (symlink !== undefined) {
      return { ok: false, reason: `refusing symbolic link in state directory path: ${symlink}` };
    }

    const selfStat = tryLstat(stateDir);
    if (selfStat !== undefined) {
      if (!selfStat.isDirectory()) {
        return { ok: false, reason: `state directory path is not a directory: ${stateDir}` };
      }
      accessSync(stateDir, constants.W_OK);
      return { ok: true };
    }

    let current = dirname(stateDir);
    for (;;) {
      const stat = tryLstat(current);
      if (stat !== undefined) {
        if (!stat.isDirectory()) {
          return { ok: false, reason: `state directory ancestor is not a directory: ${current}` };
        }
        accessSync(current, constants.W_OK);
        return { ok: true };
      }
      const parent = dirname(current);
      if (parent === current) {
        return { ok: false, reason: `no existing ancestor directory for ${stateDir}` };
      }
      current = parent;
    }
  } catch (err) {
    return { ok: false, reason: errorMessage(err) };
  }
}

function readSafeUtf8File(filePath: string, maxBytes: number): string | undefined {
  let fd: number | undefined;
  try {
    if (tryLstat(filePath)?.isSymbolicLink() === true) {
      return undefined;
    }
    fd = openSync(filePath, constants.O_RDONLY | O_NOFOLLOW_SAFE | O_NONBLOCK_SAFE);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > maxBytes) {
      return undefined;
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset < buf.length) {
      const count = readSync(fd, buf, offset, buf.length - offset, null);
      if (count === 0) {
        break;
      }
      offset += count;
    }
    if (offset > maxBytes) {
      return undefined;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, offset));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup.
      }
    }
  }
}

function ownNonEmptyString(obj: Readonly<JsonObject>, key: string): string | undefined {
  if (!Object.hasOwn(obj, key)) {
    return undefined;
  }
  const value = obj[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseInstallAttempt(raw: unknown): InstallAttempt | undefined {
  if (!isObject(raw)) {
    return undefined;
  }
  const version = ownNonEmptyString(raw, "version");
  const at = ownNonEmptyString(raw, "at");
  const ok = Object.hasOwn(raw, "ok") && typeof raw["ok"] === "boolean" ? raw["ok"] : undefined;
  if (version === undefined || at === undefined || ok === undefined) {
    return undefined;
  }
  const reason = ownNonEmptyString(raw, "reason");
  return reason === undefined ? { version, at, ok } : { version, at, ok, reason };
}

/** Reads and validates persisted self-update state, falling back to `EMPTY_UPDATE_STATE` on unsafe/corrupt inputs. */
export function readUpdateState(statePath: string): UpdateState {
  try {
    if (findSymlinkUpToNearestExisting(dirname(statePath)) !== undefined) {
      return EMPTY_UPDATE_STATE;
    }
    const raw = readSafeUtf8File(statePath, MAX_UPDATE_STATE_BYTES);
    if (raw === undefined || raw.trim() === "") {
      return EMPTY_UPDATE_STATE;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed) || !Object.hasOwn(parsed, "version") || parsed["version"] !== 1) {
      return EMPTY_UPDATE_STATE;
    }

    const checkedAt = ownNonEmptyString(parsed, "checkedAt");
    const latest = ownNonEmptyString(parsed, "latest");
    const lastFailureAt = ownNonEmptyString(parsed, "lastFailureAt");
    const lastFailureReason = ownNonEmptyString(parsed, "lastFailureReason");
    const notifiedVersion = ownNonEmptyString(parsed, "notifiedVersion");
    const notifiedAt = ownNonEmptyString(parsed, "notifiedAt");
    const lastInstall = Object.hasOwn(parsed, "lastInstall") ? parseInstallAttempt(parsed["lastInstall"]) : undefined;

    return {
      version: 1,
      ...(checkedAt === undefined ? {} : { checkedAt }),
      ...(latest === undefined ? {} : { latest }),
      ...(lastFailureAt === undefined ? {} : { lastFailureAt }),
      ...(lastFailureReason === undefined ? {} : { lastFailureReason }),
      ...(notifiedVersion === undefined ? {} : { notifiedVersion }),
      ...(notifiedAt === undefined ? {} : { notifiedAt }),
      ...(lastInstall === undefined ? {} : { lastInstall }),
    };
  } catch {
    return EMPTY_UPDATE_STATE;
  }
}

/** Returns a shallow copy of `state` without `lastFailureAt` or `lastFailureReason`. */
export function clearFailure(state: UpdateState): UpdateState {
  const { lastFailureAt: _at, lastFailureReason: _reason, ...rest } = state;
  return { ...rest };
}

/** Writes `state` atomically with strict 0600/0700 permissions after refusing symlinked directories or files. */
export function writeUpdateState(statePath: string, state: UpdateState): void {
  refuseSymlinkedDir(dirname(statePath));
  writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`, {
    fileMode: 0o600,
    dirMode: 0o700,
    refuseSymlink: true,
    label: "update state",
  });
}

/** Performs an immediate read-modify-write update on `statePath`. */
export function patchUpdateState(statePath: string, mutator: (current: UpdateState) => UpdateState): UpdateState {
  const next = mutator(readUpdateState(statePath));
  writeUpdateState(statePath, next);
  return next;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) !== "ESRCH";
  }
}

function createExclusiveLockFile(filePath: string, pid: number, token: string, now: Date): boolean {
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | O_NOFOLLOW_SAFE, 0o600);
  } catch (err) {
    if (errorCode(err) === "EEXIST") {
      return false;
    }
    throw err;
  }
  let committed = false;
  try {
    const payload = `${JSON.stringify({ pid, token, at: now.toISOString() })}\n`;
    const bytes = Buffer.from(payload, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(fd, bytes, offset);
    }
    if (process.platform !== "win32") {
      fchmodSync(fd, 0o600);
    }
    try {
      futimesSync(fd, now, now);
    } catch {
      // Best-effort mtime alignment.
    }
    committed = true;
  } finally {
    try {
      closeSync(fd);
    } finally {
      if (!committed) {
        try {
          unlinkIfPresent(filePath);
        } catch {
          // Best-effort cleanup of an incomplete lock file.
        }
      }
    }
  }
  return true;
}

function readLockJson(filePath: string): JsonObject | undefined {
  const raw = readSafeUtf8File(filePath, MAX_LOCK_BYTES);
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function releaseOwnedFile(filePath: string, expectedToken: string): void {
  const data = readLockJson(filePath);
  if (data === undefined || !Object.hasOwn(data, "token") || data["token"] !== expectedToken) {
    return;
  }
  unlinkIfPresent(filePath);
}

function isLockStale(
  lockPath: string,
  stats: Stats,
  now: Date,
  staleMs: number,
  isPidAlive: (pid: number) => boolean,
): boolean {
  if (now.getTime() - stats.mtimeMs > staleMs) {
    return true;
  }
  const data = readLockJson(lockPath);
  if (data !== undefined && Object.hasOwn(data, "pid")) {
    const pid = data["pid"];
    if (typeof pid === "number" && Number.isInteger(pid) && pid > 0 && !isPidAlive(pid)) {
      return true;
    }
  }
  return false;
}

function assertRegularFileLock(filePath: string, stats: Stats): void {
  if (stats.isSymbolicLink()) {
    throw new Error(`Refusing lock path that is a symbolic link: ${filePath}`);
  }
  if (!stats.isFile()) {
    throw new Error(`Lock path is not a regular file: ${filePath}`);
  }
}

function unlinkIfPresent(filePath: string): void {
  try {
    unlinkSync(filePath);
  } catch (err) {
    if (errorCode(err) !== "ENOENT") {
      throw err;
    }
  }
}

function acquireReapLock(reapPath: string, now: Date): { readonly token: string; release: () => void } | undefined {
  const token = randomBytes(12).toString("hex");
  if (createExclusiveLockFile(reapPath, process.pid, token, now)) {
    return { token, release: () => releaseOwnedFile(reapPath, token) };
  }

  const reapStats = tryLstat(reapPath);
  if (reapStats === undefined) {
    if (createExclusiveLockFile(reapPath, process.pid, token, now)) {
      return { token, release: () => releaseOwnedFile(reapPath, token) };
    }
    return undefined;
  }

  assertRegularFileLock(reapPath, reapStats);
  if (now.getTime() - reapStats.mtimeMs <= REAP_LOCK_STALE_MS) {
    return undefined;
  }

  const reapData = readLockJson(reapPath);
  if (reapData !== undefined && Object.hasOwn(reapData, "token") && typeof reapData["token"] === "string") {
    releaseOwnedFile(reapPath, reapData["token"]);
  } else {
    unlinkIfPresent(reapPath);
  }
  if (createExclusiveLockFile(reapPath, process.pid, token, now)) {
    return { token, release: () => releaseOwnedFile(reapPath, token) };
  }
  return undefined;
}

/**
 * Acquires an exclusive update lock with serialized `.reap` stale-takeover protection and owner-token release guard.
 * Returns `undefined` when another live process currently holds the lock.
 */
export function acquireUpdateLock(
  lockPath: string,
  options?: { now?: Date; staleMs?: number; isPidAlive?: (pid: number) => boolean },
): UpdateLock | undefined {
  const dir = dirname(lockPath);
  refuseSymlinkedDir(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (tryLstat(dir)?.isSymbolicLink() === true) {
    throw new Error(`Refusing symbolic link directory: ${dir}`);
  }

  const now = options?.now ?? new Date();
  const staleMs = options?.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const isPidAlive = options?.isPidAlive ?? defaultIsPidAlive;
  const token = randomBytes(12).toString("hex");

  if (createExclusiveLockFile(lockPath, process.pid, token, now)) {
    return { token, release: () => releaseOwnedFile(lockPath, token) };
  }

  const stats = tryLstat(lockPath);
  if (stats === undefined) {
    if (createExclusiveLockFile(lockPath, process.pid, token, now)) {
      return { token, release: () => releaseOwnedFile(lockPath, token) };
    }
    return undefined;
  }
  assertRegularFileLock(lockPath, stats);
  if (!isLockStale(lockPath, stats, now, staleMs, isPidAlive)) {
    return undefined;
  }

  const reapLock = acquireReapLock(`${lockPath}.reap`, now);
  if (reapLock === undefined) {
    return undefined;
  }

  let shouldRetry = false;
  try {
    const currentStats = tryLstat(lockPath);
    if (currentStats === undefined) {
      shouldRetry = true;
    } else {
      assertRegularFileLock(lockPath, currentStats);
      if (isLockStale(lockPath, currentStats, now, staleMs, isPidAlive)) {
        unlinkIfPresent(lockPath);
        shouldRetry = true;
      }
    }
  } finally {
    reapLock.release();
  }

  if (!shouldRetry) {
    return undefined;
  }
  if (createExclusiveLockFile(lockPath, process.pid, token, now)) {
    return { token, release: () => releaseOwnedFile(lockPath, token) };
  }
  return undefined;
}
