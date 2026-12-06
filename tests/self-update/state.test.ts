import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsHooks = vi.hoisted(() => ({
  onOpenSync: undefined as ((filePath: unknown, flags: unknown) => void) | undefined,
  onLstatSync: undefined as ((filePath: unknown) => void) | undefined,
  onWriteSync: undefined as ((fd: unknown) => void) | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: ((...args: Parameters<typeof actual.openSync>) => {
      fsHooks.onOpenSync?.(args[0], args[1]);
      return actual.openSync(...args);
    }) as typeof actual.openSync,
    lstatSync: ((...args: Parameters<typeof actual.lstatSync>) => {
      fsHooks.onLstatSync?.(args[0]);
      return actual.lstatSync(...args);
    }) as typeof actual.lstatSync,
    writeSync: ((...args: Parameters<typeof actual.writeSync>) => {
      fsHooks.onWriteSync?.(args[0]);
      return actual.writeSync(...args);
    }) as typeof actual.writeSync,
  };
});
import {
  acquireUpdateLock,
  clearFailure,
  DEFAULT_LOCK_STALE_MS,
  EMPTY_UPDATE_STATE,
  inspectStateDirWritable,
  MAX_UPDATE_STATE_BYTES,
  patchUpdateState,
  readUpdateState,
  REAP_LOCK_STALE_MS,
  resolveUpdateLockPath,
  resolveUpdateStateDir,
  resolveUpdateStatePath,
  UPDATE_LOCK_FILENAME,
  UPDATE_REAP_LOCK_FILENAME,
  UPDATE_STATE_FILENAME,
  writeUpdateState,
  type UpdateState,
} from "../../src/self-update/state.js";

const posix = process.platform !== "win32";

async function spawnExitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const pid = child.pid;
  if (pid === undefined) {
    throw new Error("failed to spawn child process");
  }
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => resolve());
  });
  return pid;
}

describe("state constants", () => {
  it("exports expected filenames, size caps, stale thresholds, and empty state", () => {
    expect(UPDATE_STATE_FILENAME).toBe("update-state.json");
    expect(UPDATE_LOCK_FILENAME).toBe("update.lock");
    expect(UPDATE_REAP_LOCK_FILENAME).toBe("update.lock.reap");
    expect(MAX_UPDATE_STATE_BYTES).toBe(64 * 1024);
    expect(DEFAULT_LOCK_STALE_MS).toBe(240_000);
    expect(REAP_LOCK_STALE_MS).toBe(30_000);
    expect(EMPTY_UPDATE_STATE).toEqual({ version: 1 });
  });
});

describe("resolveUpdateStateDir and path helpers", () => {
  const fakeHome = join(tmpdir(), "evalctl-state-fake-home");

  it("uses XDG_CONFIG_HOME or ~/.config on POSIX and ignores EVALCTL_CONFIG", () => {
    expect(
      resolveUpdateStateDir({
        env: { EVALCTL_CONFIG: "/tmp/custom-config/config.json", XDG_CONFIG_HOME: "/tmp/xdg-root" },
        platform: "linux",
        home: fakeHome,
      }),
    ).toBe(join("/tmp/xdg-root", "evalctl"));

    expect(
      resolveUpdateStateDir({
        env: { EVALCTL_CONFIG: "/tmp/custom-config/config.json", XDG_CONFIG_HOME: "   " },
        platform: "darwin",
        home: fakeHome,
      }),
    ).toBe(join(fakeHome, ".config", "evalctl"));
  });

  it("uses APPDATA on win32 with fallback to ~/.config and ignores EVALCTL_CONFIG", () => {
    expect(
      resolveUpdateStateDir({
        env: { EVALCTL_CONFIG: "/tmp/ignored.json", APPDATA: "D:\\AppData\\Roaming" },
        platform: "win32",
        home: fakeHome,
      }),
    ).toBe(join("D:\\AppData\\Roaming", "evalctl"));

    expect(
      resolveUpdateStateDir({
        env: { EVALCTL_CONFIG: "/tmp/ignored.json", APPDATA: "" },
        platform: "win32",
        home: fakeHome,
      }),
    ).toBe(join(fakeHome, ".config", "evalctl"));
  });

  it("resolves update-state.json and update.lock paths", () => {
    const dir = join(fakeHome, ".config", "evalctl");
    expect(resolveUpdateStatePath(dir)).toBe(join(dir, "update-state.json"));
    expect(resolveUpdateLockPath(dir)).toBe(join(dir, "update.lock"));
  });
});

describe("inspectStateDirWritable", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "evalctl-state-inspect-"));
  });

  afterEach(() => {
    fsHooks.onOpenSync = undefined;
    fsHooks.onLstatSync = undefined;
    fsHooks.onWriteSync = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("reports ok for writable existing directory and non-existent nested dir without creating it", () => {
    const existing = join(dir, "evalctl");
    mkdirSync(existing);
    expect(inspectStateDirWritable(existing)).toEqual({ ok: true });

    const missingNested = join(dir, "a", "b", "evalctl");
    expect(inspectStateDirWritable(missingNested)).toEqual({ ok: true });
    expect(existsSync(join(dir, "a"))).toBe(false);
  });

  it("refuses empty path or a regular file at or above stateDir", () => {
    expect(inspectStateDirWritable("").ok).toBe(false);
    expect(inspectStateDirWritable("   ").ok).toBe(false);

    const aFile = join(dir, "afile");
    writeFileSync(aFile, "x");
    expect(inspectStateDirWritable(aFile).ok).toBe(false);
    expect(inspectStateDirWritable(join(aFile, "evalctl")).ok).toBe(false);
  });

  it.skipIf(!posix)("refuses symlinked stateDir or symlinked parent components", () => {
    const realDir = join(dir, "real");
    mkdirSync(realDir);

    const directLink = join(dir, "direct-link");
    symlinkSync(realDir, directLink);
    expect(inspectStateDirWritable(directLink).ok).toBe(false);

    const danglingLink = join(dir, "dangling-link");
    symlinkSync(join(dir, "missing-target"), danglingLink);
    expect(inspectStateDirWritable(danglingLink).ok).toBe(false);

    const linkedParent = join(dir, "linked-parent");
    symlinkSync(realDir, linkedParent);
    expect(inspectStateDirWritable(join(linkedParent, "evalctl")).ok).toBe(false);
    expect(inspectStateDirWritable(join(linkedParent, "sub", "evalctl")).ok).toBe(false);

    mkdirSync(join(realDir, "existing-evalctl"));
    expect(inspectStateDirWritable(join(linkedParent, "existing-evalctl")).ok).toBe(false);
  });

  it.skipIf(!posix)("refuses read-only existing stateDir and read-only nearest existing ancestor", () => {
    if (process.getuid?.() === 0) {
      return;
    }
    const roDir = join(dir, "ro");
    mkdirSync(roDir);
    chmodSync(roDir, 0o500);
    try {
      expect(inspectStateDirWritable(roDir).ok).toBe(false);
      expect(inspectStateDirWritable(join(roDir, "sub", "evalctl")).ok).toBe(false);
    } finally {
      chmodSync(roDir, 0o700);
    }
  });
});

describe("readUpdateState, writeUpdateState, clearFailure, and patchUpdateState", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "evalctl-state-rw-"));
  });

  afterEach(() => {
    fsHooks.onOpenSync = undefined;
    fsHooks.onLstatSync = undefined;
    fsHooks.onWriteSync = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns EMPTY_UPDATE_STATE when missing, empty, corrupt, non-object, wrong version, directory, or bad UTF-8", () => {
    expect(readUpdateState(join(dir, "missing.json"))).toEqual(EMPTY_UPDATE_STATE);

    const filePath = join(dir, "update-state.json");
    for (const bad of ["", "  \n", "{broken", "[]", "null", '"str"', "42", JSON.stringify({ version: 2 })]) {
      writeFileSync(filePath, bad);
      expect(readUpdateState(filePath)).toEqual(EMPTY_UPDATE_STATE);
    }

    writeFileSync(filePath, Buffer.from([0xff, 0xfe, 0x01]));
    expect(readUpdateState(filePath)).toEqual(EMPTY_UPDATE_STATE);

    const dirAsFile = join(dir, "dir-state.json");
    mkdirSync(dirAsFile);
    expect(readUpdateState(dirAsFile)).toEqual(EMPTY_UPDATE_STATE);
  });

  it("reconstructs only allowlisted fields via Object.hasOwn and drops invalid or unknown fields", () => {
    const filePath = join(dir, "update-state.json");
    const raw = JSON.stringify({
      version: 1,
      checkedAt: "2026-12-06T12:00:00Z",
      latest: "0.2.0",
      lastFailureAt: "2026-12-06T11:00:00Z",
      lastFailureReason: "timeout",
      notifiedVersion: "0.2.0",
      notifiedAt: "2026-12-06T12:01:00Z",
      lastInstall: {
        version: "0.1.9",
        at: "2026-12-05T10:00:00Z",
        ok: true,
        reason: "installed",
        extraNested: "drop-me",
      },
      extraField: "drop-me",
      __proto__: { polluted: true },
    });
    writeFileSync(filePath, raw);

    const state = readUpdateState(filePath);
    expect(state).toEqual({
      version: 1,
      checkedAt: "2026-12-06T12:00:00Z",
      latest: "0.2.0",
      lastFailureAt: "2026-12-06T11:00:00Z",
      lastFailureReason: "timeout",
      notifiedVersion: "0.2.0",
      notifiedAt: "2026-12-06T12:01:00Z",
      lastInstall: {
        version: "0.1.9",
        at: "2026-12-05T10:00:00Z",
        ok: true,
        reason: "installed",
      },
    });
    expect("extraField" in state).toBe(false);
    expect("polluted" in state).toBe(false);
    expect(Object.hasOwn(state.lastInstall as object, "extraNested")).toBe(false);

    // Invalid lastInstall shape is dropped safely
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        latest: "0.2.0",
        lastInstall: { version: 123, at: "2026-12-05T10:00:00Z", ok: "yes" },
      }),
    );
    expect(readUpdateState(filePath)).toEqual({ version: 1, latest: "0.2.0" });

    // Non-object lastInstall is dropped; valid failed lastInstall without reason is kept
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        lastInstall: "bad",
      }),
    );
    expect(readUpdateState(filePath)).toEqual({ version: 1 });

    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        lastInstall: { version: "0.2.0", at: "2026-12-06T12:00:00Z", ok: false },
      }),
    );
    expect(readUpdateState(filePath)).toEqual({
      version: 1,
      lastInstall: { version: "0.2.0", at: "2026-12-06T12:00:00Z", ok: false },
    });
  });

  it("refuses oversized state files", () => {
    const filePath = join(dir, "update-state.json");
    writeFileSync(filePath, JSON.stringify({ version: 1, lastFailureReason: "x".repeat(MAX_UPDATE_STATE_BYTES) }));
    expect(readUpdateState(filePath)).toEqual(EMPTY_UPDATE_STATE);
  });

  it.skipIf(!posix)("refuses symlinked state files, symlinked parent dirs, and FIFOs", () => {
    const target = join(dir, "real-state.json");
    writeFileSync(target, JSON.stringify({ version: 1, latest: "0.2.0" }));

    const linkedFile = join(dir, "linked-state.json");
    symlinkSync(target, linkedFile);
    expect(readUpdateState(linkedFile)).toEqual(EMPTY_UPDATE_STATE);
    expect(() => writeUpdateState(linkedFile, { version: 1, latest: "0.3.0" })).toThrow();
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ version: 1, latest: "0.2.0" });

    const realSub = join(dir, "real-sub");
    mkdirSync(realSub);
    writeFileSync(join(realSub, "update-state.json"), JSON.stringify({ version: 1, latest: "0.2.0" }));
    const linkedDir = join(dir, "linked-sub");
    symlinkSync(realSub, linkedDir);

    expect(readUpdateState(join(linkedDir, "update-state.json"))).toEqual(EMPTY_UPDATE_STATE);
    expect(() => writeUpdateState(join(linkedDir, "update-state.json"), { version: 1, latest: "0.3.0" })).toThrow();
    expect(() => writeUpdateState(join(linkedDir, "nested", "update-state.json"), { version: 1, latest: "0.3.0" })).toThrow();

    const fifoPath = join(dir, "fifo-state.json");
    try {
      execFileSync("mkfifo", [fifoPath], { stdio: "ignore" });
    } catch {
      return;
    }
    expect(readUpdateState(fifoPath)).toEqual(EMPTY_UPDATE_STATE);
  });

  it("writes atomically with secure permissions and supports clearFailure and patchUpdateState", () => {
    const stateDir = join(dir, "sub", "evalctl");
    const statePath = resolveUpdateStatePath(stateDir);
    const initial: UpdateState = {
      version: 1,
      checkedAt: "2026-12-06T12:00:00Z",
      latest: "0.2.0",
      lastFailureAt: "2026-12-06T11:00:00Z",
      lastFailureReason: "network error",
    };

    writeUpdateState(statePath, initial);
    expect(readFileSync(statePath, "utf8").endsWith("\n")).toBe(true);
    expect(readdirSync(stateDir)).toEqual(["update-state.json"]);
    if (posix) {
      expect(statSync(statePath).mode & 0o777).toBe(0o600);
      expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    }

    const cleared = clearFailure(initial);
    expect(cleared).toEqual({
      version: 1,
      checkedAt: "2026-12-06T12:00:00Z",
      latest: "0.2.0",
    });
    expect("lastFailureAt" in cleared).toBe(false);
    expect("lastFailureReason" in cleared).toBe(false);
    expect(initial.lastFailureReason).toBe("network error");

    const patched = patchUpdateState(statePath, (current) => ({
      ...clearFailure(current),
      notifiedVersion: "0.2.0",
      notifiedAt: "2026-12-06T12:05:00Z",
    }));
    expect(patched).toEqual({
      version: 1,
      checkedAt: "2026-12-06T12:00:00Z",
      latest: "0.2.0",
      notifiedVersion: "0.2.0",
      notifiedAt: "2026-12-06T12:05:00Z",
    });
    expect(readUpdateState(statePath)).toEqual(patched);
  });
});

describe("acquireUpdateLock", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "evalctl-lock-"));
  });

  afterEach(() => {
    fsHooks.onOpenSync = undefined;
    fsHooks.onLstatSync = undefined;
    fsHooks.onWriteSync = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it("acquires a lock atomically, sets mode/mtime, rejects concurrent contention, and releases idempotently", () => {
    const lockDir = join(dir, "evalctl");
    const lockPath = resolveUpdateLockPath(lockDir);
    const t0 = new Date("2026-12-06T12:00:00.000Z");

    const first = acquireUpdateLock(lockPath, { now: t0, isPidAlive: () => true });
    expect(first).toBeDefined();
    expect(first?.token).toMatch(/^[0-9a-f]{24}$/);
    expect(existsSync(lockPath)).toBe(true);

    const record = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
    expect(record["pid"]).toBe(process.pid);
    expect(record["token"]).toBe(first?.token);
    expect(record["at"]).toBe(t0.toISOString());

    const stats = statSync(lockPath);
    expect(Math.abs(stats.mtimeMs - t0.getTime())).toBeLessThan(1_000);
    if (posix) {
      expect(stats.mode & 0o777).toBe(0o600);
      expect(statSync(lockDir).mode & 0o777).toBe(0o700);
    }

    // Concurrent acquisition while fresh & alive must fail
    const second = acquireUpdateLock(lockPath, {
      now: new Date(t0.getTime() + 5_000),
      isPidAlive: () => true,
    });
    expect(second).toBeUndefined();

    // Release removes lock and is idempotent
    first?.release();
    expect(existsSync(lockPath)).toBe(false);
    expect(() => first?.release()).not.toThrow();

    // Can re-acquire after release
    const third = acquireUpdateLock(lockPath, { now: t0, isPidAlive: () => true });
    expect(third).toBeDefined();
    expect(third?.token).not.toBe(first?.token);
    third?.release();
  });

  it("does not allow an old holder release() to unlink a newer holder's lock (owner-token guard)", () => {
    const lockPath = resolveUpdateLockPath(dir);
    const t0 = new Date("2026-12-06T12:00:00.000Z");

    const oldHolder = acquireUpdateLock(lockPath, { now: t0, isPidAlive: () => true });
    expect(oldHolder).toBeDefined();

    // Simulate stale takeover by a newer holder
    const tLater = new Date(t0.getTime() + DEFAULT_LOCK_STALE_MS + 1_000);
    const newHolder = acquireUpdateLock(lockPath, { now: tLater, isPidAlive: () => true });
    expect(newHolder).toBeDefined();
    expect(newHolder?.token).not.toBe(oldHolder?.token);

    // Old holder calling release() MUST NOT unlink newHolder's lock
    oldHolder?.release();
    expect(existsSync(lockPath)).toBe(true);
    const current = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
    expect(current["token"]).toBe(newHolder?.token);

    // Refuse to unlink if file was replaced with corrupt content
    writeFileSync(lockPath, "{corrupt");
    utimesSync(lockPath, tLater, tLater);
    newHolder?.release();
    expect(existsSync(lockPath)).toBe(true);

    // Clean release unlinks when owner token matches
    const finalHolder = acquireUpdateLock(lockPath, {
      now: new Date(tLater.getTime() + DEFAULT_LOCK_STALE_MS + 1_000),
      isPidAlive: () => true,
    });
    expect(finalHolder).toBeDefined();
    finalHolder?.release();
    expect(existsSync(lockPath)).toBe(false);
  });

  it("reaps stale lock by age and cleans up the .reap file", () => {
    const lockPath = resolveUpdateLockPath(dir);
    const t0 = new Date("2026-12-06T12:00:00.000Z");

    const first = acquireUpdateLock(lockPath, { now: t0, isPidAlive: () => true });
    expect(first).toBeDefined();

    const tBoundary = new Date(t0.getTime() + DEFAULT_LOCK_STALE_MS);
    expect(acquireUpdateLock(lockPath, { now: tBoundary, isPidAlive: () => true })).toBeUndefined();

    const tStale = new Date(t0.getTime() + DEFAULT_LOCK_STALE_MS + 1);
    const second = acquireUpdateLock(lockPath, { now: tStale, isPidAlive: () => true });
    expect(second).toBeDefined();
    expect(second?.token).not.toBe(first?.token);
    expect(existsSync(`${lockPath}.reap`)).toBe(false);
    second?.release();
  });

  it("keeps live PID lock when default isPidAlive checks current process and refuses non-file lock path", () => {
    const livePath = resolveUpdateLockPath(dir);
    const first = acquireUpdateLock(livePath);
    expect(first).toBeDefined();
    expect(acquireUpdateLock(livePath)).toBeUndefined();
    first?.release();

    const dirAsLock = join(dir, "dir.lock");
    mkdirSync(dirAsLock);
    expect(() => acquireUpdateLock(dirAsLock)).toThrow(/not a regular file/i);
  });

  it("reaps stale lock by dead PID using real ESRCH process.kill check", async () => {
    const deadPid = await spawnExitedPid();
    const lockPath = resolveUpdateLockPath(dir);
    const now = new Date("2026-12-06T12:00:00.000Z");
    writeFileSync(lockPath, JSON.stringify({ pid: deadPid, token: "deadtoken", at: now.toISOString() }));
    utimesSync(lockPath, now, now);

    // Uses default isPidAlive (process.kill(deadPid, 0) -> ESRCH)
    const lock = acquireUpdateLock(lockPath, { now: new Date(now.getTime() + 1_000) });
    expect(lock).toBeDefined();
    expect(lock?.token).not.toBe("deadtoken");
    lock?.release();
  });

  it("does not treat a fresh empty/partial lock file as dead-PID stale", () => {
    const lockPath = resolveUpdateLockPath(dir);
    const now = new Date("2026-12-06T12:00:00.000Z");
    writeFileSync(lockPath, "");
    utimesSync(lockPath, now, now);

    expect(acquireUpdateLock(lockPath, { now: new Date(now.getTime() + 100), isPidAlive: () => false })).toBeUndefined();
  });

  it("handles .reap contention and self-reaps an abandoned .reap lock older than REAP_LOCK_STALE_MS", () => {
    const lockPath = resolveUpdateLockPath(dir);
    const reapPath = `${lockPath}.reap`;
    const t0 = new Date("2026-12-06T12:00:00.000Z");

    // Stale main lock
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: "stale", at: t0.toISOString() }));
    utimesSync(lockPath, t0, t0);

    // Fresh .reap lock held by another reaper -> fail to acquire
    const tReapFresh = new Date(t0.getTime() + DEFAULT_LOCK_STALE_MS + 5_000);
    writeFileSync(reapPath, JSON.stringify({ pid: process.pid, token: "reaper1", at: tReapFresh.toISOString() }));
    utimesSync(reapPath, tReapFresh, tReapFresh);

    expect(
      acquireUpdateLock(lockPath, {
        now: new Date(tReapFresh.getTime() + 10_000),
        isPidAlive: () => true,
      }),
    ).toBeUndefined();
    expect(existsSync(reapPath)).toBe(true);

    // Abandoned .reap lock older than REAP_LOCK_STALE_MS -> self-reaps and acquires lock
    const tReapStale = new Date(tReapFresh.getTime() + REAP_LOCK_STALE_MS + 1_000);
    const lock = acquireUpdateLock(lockPath, {
      now: tReapStale,
      isPidAlive: () => true,
    });
    expect(lock).toBeDefined();
    expect(existsSync(reapPath)).toBe(false);
    lock?.release();
  });

  it("closes the B-vs-C TOCTOU race by re-checking lock staleness inside .reap", () => {
    const lockPath = resolveUpdateLockPath(dir);
    const now = new Date("2026-12-06T12:00:00.000Z");

    // Initial stale-looking lock owned by dead PID 111111
    writeFileSync(lockPath, JSON.stringify({ pid: 111111, token: "stale-a", at: now.toISOString() }));
    utimesSync(lockPath, now, now);

    let checks = 0;
    const lock = acquireUpdateLock(lockPath, {
      now: new Date(now.getTime() + 1_000),
      isPidAlive: (pid) => {
        checks += 1;
        if (checks === 1 && pid === 111111) {
          // Simulate Process B replacing the stale lock with a live lock BEFORE Process C enters .reap
          writeFileSync(lockPath, JSON.stringify({ pid: 222222, token: "winner-b", at: now.toISOString() }));
          utimesSync(lockPath, now, now);
          return false;
        }
        return pid === 222222;
      },
    });

    expect(checks).toBe(2);
    expect(lock).toBeUndefined();
    expect(existsSync(`${lockPath}.reap`)).toBe(false);
    const winner = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
    expect(winner["token"]).toBe("winner-b");
  });

  it("guards stale .reap self-reaping with owner-token verification and falls back to unlink on corrupt .reap", () => {
    const lockPath = resolveUpdateLockPath(dir);
    const reapPath = `${lockPath}.reap`;
    const t0 = new Date("2026-12-06T12:00:00.000Z");

    // Stale main lock and stale abandoned .reap lock with token
    writeFileSync(lockPath, JSON.stringify({ pid: 999999, token: "stale-main", at: t0.toISOString() }));
    utimesSync(lockPath, t0, t0);
    const tReap = new Date(t0.getTime() + DEFAULT_LOCK_STALE_MS + 5_000);
    writeFileSync(reapPath, JSON.stringify({ pid: process.pid, token: "abandoned-reap", at: tReap.toISOString() }));
    utimesSync(reapPath, tReap, tReap);

    const tNow = new Date(tReap.getTime() + REAP_LOCK_STALE_MS + 1_000);
    let reapReadOpens = 0;
    fsHooks.onOpenSync = (filePath, flags) => {
      if (
        filePath === reapPath &&
        typeof flags === "number" &&
        (flags & (constants.O_WRONLY | constants.O_RDWR)) === 0
      ) {
        reapReadOpens += 1;
        if (reapReadOpens === 2) {
          // Simulate Process B replacing the abandoned .reap lock before Process C's releaseOwnedFile verifies the token
          writeFileSync(reapPath, JSON.stringify({ pid: process.pid, token: "winner-reap", at: tNow.toISOString() }));
          utimesSync(reapPath, tNow, tNow);
        }
      }
    };

    const contended = acquireUpdateLock(lockPath, { now: tNow, isPidAlive: () => true });
    expect(reapReadOpens).toBe(2);
    expect(contended).toBeUndefined();
    expect(JSON.parse(readFileSync(reapPath, "utf8"))).toMatchObject({ token: "winner-reap" });

    // Fallback: corrupt stale .reap without a valid JSON token is still unlinked and recovered
    fsHooks.onOpenSync = undefined;
    writeFileSync(reapPath, "{corrupt");
    utimesSync(reapPath, tReap, tReap);
    const recovered = acquireUpdateLock(lockPath, { now: tNow, isPidAlive: () => true });
    expect(recovered).toBeDefined();
    expect(existsSync(reapPath)).toBe(false);
    recovered?.release();
  });

  it.skipIf(!posix)("refuses symlinked lock parent directory, symlinked update.lock, and symlinked .reap", () => {
    const realSub = join(dir, "real-sub");
    mkdirSync(realSub);
    const linkedDir = join(dir, "linked-sub");
    symlinkSync(realSub, linkedDir);

    expect(() => acquireUpdateLock(resolveUpdateLockPath(linkedDir))).toThrow(/symbolic link/i);

    const target = join(dir, "target.lock");
    writeFileSync(target, "keep");
    const linkLock = join(realSub, UPDATE_LOCK_FILENAME);
    symlinkSync(target, linkLock);

    expect(() => acquireUpdateLock(linkLock)).toThrow(/symbolic link/i);
    expect(lstatSync(linkLock).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("keep");

    // Also refuse symlinked .reap
    const staleLock = join(dir, "stale-for-reap.lock");
    const t0 = new Date("2026-12-06T12:00:00.000Z");
    writeFileSync(staleLock, JSON.stringify({ pid: 111111, token: "old", at: t0.toISOString() }));
    utimesSync(staleLock, t0, t0);
    symlinkSync(target, `${staleLock}.reap`);
    expect(() =>
      acquireUpdateLock(staleLock, { now: new Date(t0.getTime() + DEFAULT_LOCK_STALE_MS + 1_000), isPidAlive: () => true }),
    ).toThrow(/symbolic link/i);
    expect(readFileSync(target, "utf8")).toBe("keep");
  });

  it("retries exclusive lock creation once when EEXIST races into ENOENT, and unlinks on writeSync failure", () => {
    const lockPath = resolveUpdateLockPath(dir);
    const now = new Date("2026-12-06T12:00:00.000Z");

    // Pre-create a lock file so O_EXCL hits EEXIST, then unlink right before tryLstat runs.
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: "vanishing", at: now.toISOString() }));
    let simulatedRace = false;
    fsHooks.onLstatSync = (filePath) => {
      if (!simulatedRace && filePath === lockPath) {
        simulatedRace = true;
        unlinkSync(lockPath);
      }
    };
    const retried = acquireUpdateLock(lockPath, { now, isPidAlive: () => true });
    fsHooks.onLstatSync = undefined;
    expect(simulatedRace).toBe(true);
    expect(retried).toBeDefined();
    expect(existsSync(lockPath)).toBe(true);
    retried?.release();
    expect(existsSync(lockPath)).toBe(false);

    // When writeSync throws (e.g. ENOSPC), the freshly created empty lock file must be unlinked cleanly.
    const enospcPath = join(dir, "enospc.lock");
    fsHooks.onWriteSync = () => {
      const err = Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      throw err;
    };
    try {
      expect(() => acquireUpdateLock(enospcPath, { now })).toThrow(/ENOSPC/);
      expect(existsSync(enospcPath)).toBe(false);
    } finally {
      fsHooks.onWriteSync = undefined;
    }
  });
});
