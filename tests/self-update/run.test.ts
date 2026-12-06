import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withOutputSinks } from "../../src/output.js";
import type { SpawnChildLike, SpawnLike } from "../../src/self-update/installer.js";
import { REEXEC_MARKER_ENV } from "../../src/self-update/policy.js";
import type { ReexecRequest } from "../../src/self-update/reexec.js";
import {
  FAILURE_BACKOFF_MS,
  inspectSelfUpdate,
  INSTALL_RETRY_BACKOFF_MS,
  NOTIFY_INTERVAL_MS,
  runSelfUpdate,
  type SelfUpdateRuntime,
} from "../../src/self-update/run.js";
import {
  acquireUpdateLock,
  readUpdateState,
  resolveUpdateLockPath,
  resolveUpdateStatePath,
  writeUpdateState,
} from "../../src/self-update/state.js";

const posix = process.platform !== "win32";
const FAKE_BUILT_MODULE = "/opt/evalctl-runtime/dist/self-update/run.js";

let tempDir: string;

class MockSpawnChild extends EventEmitter implements SpawnChildLike {
  readonly stderr = new EventEmitter() as unknown as SpawnChildLike["stderr"];
  readonly killedSignals: Array<NodeJS.Signals | undefined> = [];

  kill(signal?: NodeJS.Signals): boolean {
    this.killedSignals.push(signal);
    return true;
  }
}

interface Fixture {
  readonly prefix: string;
  readonly binPath: string;
  readonly pkgDir: string;
  readonly entryPath: string;
  readonly execPath: string;
  readonly homeDir: string;
  readonly stateDir: string;
  readonly statePath: string;
  readonly lockPath: string;
}

function createNpmGlobalFixture(root: string, version = "0.1.5", includeDistEntry = true): Fixture {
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
  if (includeDistEntry) {
    writeFileSync(entryPath, "#!/usr/bin/env node\n");
  }
  if (posix) {
    mkdirSync(join(prefix, "bin"), { recursive: true });
    symlinkSync(entryPath, binPath);
  } else {
    writeFileSync(binPath, "@echo off\r\n");
  }

  return {
    prefix,
    binPath,
    pkgDir,
    entryPath,
    execPath,
    homeDir,
    stateDir,
    statePath: resolveUpdateStatePath(stateDir),
    lockPath: resolveUpdateLockPath(stateDir),
  };
}

function jsonFetch(version: string): typeof fetch {
  return async () =>
    new Response(JSON.stringify({ latest: version }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
}

function offlineFetch(message = "network unreachable"): typeof fetch {
  return async () => {
    throw new Error(message);
  };
}

function makeBaseRuntime(
  fixture: Fixture,
  overrides: Partial<SelfUpdateRuntime> = {},
): Partial<SelfUpdateRuntime> {
  return {
    env: { PATH: process.env["PATH"] ?? (posix ? "/usr/bin" : "C:\\Windows\\System32") },
    argv: [fixture.execPath, fixture.binPath, "scenarios", "list"],
    execPath: fixture.execPath,
    execArgv: [],
    platform: process.platform,
    homeDirectory: fixture.homeDir,
    stateDir: fixture.stateDir,
    now: () => new Date("2026-12-06T12:00:00Z"),
    modulePath: FAKE_BUILT_MODULE,
    currentVersion: "0.1.5",
    readNpmrc: () => undefined,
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

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "evalctl-run-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("run constants", () => {
  it("exports exact backoff and notification intervals", () => {
    expect(FAILURE_BACKOFF_MS).toBe(15 * 60_000);
    expect(NOTIFY_INTERVAL_MS).toBe(24 * 60 * 60_000);
    expect(INSTALL_RETRY_BACKOFF_MS).toBe(24 * 60 * 60_000);
  });
});

describe("early policy skips (zero I/O)", () => {
  it("skips with zero npmrc, network, or state writes when policy is off and logs when EVALCTL_DEBUG=1", async () => {
    const fixture = createNpmGlobalFixture(tempDir);
    let npmrcCalls = 0;
    let fetchCalls = 0;
    let spawnCalls = 0;
    const notices: string[] = [];

    const scenarios: Array<readonly [Record<string, string>, { commandPath?: string; dryRun?: boolean; modulePath?: string }]> = [
      [{ EVALCTL_AUTO_UPDATE: "off", EVALCTL_DEBUG: "1" }, {}],
      [{ CI: "true" }, {}],
      [{ [REEXEC_MARKER_ENV]: "1" }, {}],
      [{}, { dryRun: true }],
      [{}, { commandPath: "login" }],
      [{}, { commandPath: "self-update" }],
      [{}, { modulePath: "/opt/repo/src/self-update/run.ts" }],
    ];

    for (const [extraEnv, opts] of scenarios) {
      const outcome = await runSelfUpdate(
        opts,
        makeBaseRuntime(fixture, {
          env: { PATH: "/usr/bin", ...extraEnv },
          ...(opts.modulePath === undefined ? {} : { modulePath: opts.modulePath }),
          readNpmrc: () => {
            npmrcCalls += 1;
            return undefined;
          },
          fetchImpl: async () => {
            fetchCalls += 1;
            return new Response("{}");
          },
          spawnImpl: () => {
            spawnCalls += 1;
            return new MockSpawnChild();
          },
          notice: (line) => notices.push(line),
        }),
      );
      expect(outcome.kind).toBe("skipped");
    }

    expect(npmrcCalls).toBe(0);
    expect(fetchCalls).toBe(0);
    expect(spawnCalls).toBe(0);
    expect(existsSync(fixture.stateDir)).toBe(false);
    expect(notices.some((line) => line.includes("disabled by EVALCTL_AUTO_UPDATE"))).toBe(true);
  });
});

describe("read-only and symlinked state directory handling", () => {
  it("skips before network calls in auto mode when stateDir is read-only or symlinked, but fails in manual mode", async () => {
    const fixture = createNpmGlobalFixture(tempDir);
    mkdirSync(fixture.stateDir, { recursive: true });
    let fetchCalls = 0;

    const canEnforceReadOnly = posix && process.getuid?.() !== 0;
    if (canEnforceReadOnly) {
      chmodSync(fixture.stateDir, 0o500);
    }

    try {
      const autoOutcome = await runSelfUpdate(
        {},
        makeBaseRuntime(fixture, {
          ...(canEnforceReadOnly ? {} : { inspectStateDir: () => ({ ok: false, reason: "read-only" }) }),
          fetchImpl: async () => {
            fetchCalls += 1;
            return new Response(JSON.stringify({ latest: "0.2.0" }), { status: 200 });
          },
        }),
      );
      expect(autoOutcome.kind).toBe("skipped");
      expect(fetchCalls).toBe(0);

      const inspected = await inspectSelfUpdate(
        { manual: true },
        makeBaseRuntime(fixture, {
          fetchImpl: jsonFetch("0.2.0"),
        }),
      );
      expect(inspected.status.updateAvailable).toBe(true);
      expect(inspected.status.latest).toBe("0.2.0");
      expect(existsSync(fixture.statePath)).toBe(false);

      const manualOutcome = await runSelfUpdate(
        { manual: true },
        makeBaseRuntime(fixture, {
          ...(canEnforceReadOnly ? {} : { inspectStateDir: () => ({ ok: false, reason: "read-only" }) }),
          fetchImpl: jsonFetch("0.2.0"),
        }),
      );
      expect(manualOutcome.kind).toBe("failed");
      if (manualOutcome.kind === "failed") {
        expect(manualOutcome.latest).toBe("0.2.0");
      }
    } finally {
      if (canEnforceReadOnly) {
        chmodSync(fixture.stateDir, 0o700);
      }
    }

    if (posix) {
      const realTarget = join(tempDir, "real-state-target");
      mkdirSync(realTarget, { recursive: true });
      const linkedStateDir = join(tempDir, "linked-state");
      symlinkSync(realTarget, linkedStateDir);
      let symFetchCalls = 0;

      const symAuto = await runSelfUpdate(
        {},
        makeBaseRuntime(fixture, {
          stateDir: linkedStateDir,
          fetchImpl: async () => {
            symFetchCalls += 1;
            return new Response("{}");
          },
        }),
      );
      expect(symAuto.kind).toBe("skipped");
      expect(symFetchCalls).toBe(0);

      const symManual = await runSelfUpdate(
        { manual: true },
        makeBaseRuntime(fixture, {
          stateDir: linkedStateDir,
          fetchImpl: jsonFetch("0.2.0"),
        }),
      );
      expect(symManual.kind).toBe("failed");
    }
  });
});

describe("registry resolution, caching, and 15m offline failure backoff", () => {
  it("reads $HOME/.npmrc lazily, uses cache within interval, and backs off for 15m after offline failures without doomed install", async () => {
    const fixture = createNpmGlobalFixture(tempDir);
    let currentTime = new Date("2026-12-06T12:00:00Z");
    const requestedUrls: string[] = [];

    let envNpmrcCalls = 0;
    const badRegAuto = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        env: { EVALCTL_NPM_REGISTRY: "http://insecure.example.org" },
        readNpmrc: () => {
          envNpmrcCalls += 1;
          return undefined;
        },
        fetchImpl: async (url) => {
          requestedUrls.push(String(url));
          return new Response("{}");
        },
      }),
    );
    expect(badRegAuto.kind).toBe("skipped");
    expect(requestedUrls).toEqual([]);
    expect(envNpmrcCalls).toBe(0);

    // Non-empty EVALCTL_NPM_REGISTRY skips readNpmrc in inspectSelfUpdate as well.
    await inspectSelfUpdate(
      { manual: true },
      makeBaseRuntime(fixture, {
        env: { EVALCTL_NPM_REGISTRY: "https://mirror.example.org" },
        readNpmrc: () => {
          envNpmrcCalls += 1;
          return undefined;
        },
        fetchImpl: jsonFetch("0.1.5"),
      }),
    );
    expect(envNpmrcCalls).toBe(0);

    const badRegManual = await runSelfUpdate(
      { manual: true },
      makeBaseRuntime(fixture, {
        readNpmrc: () => "registry=https://user:secret@mirror.example.org/npm\n",
      }),
    );
    expect(badRegManual).toEqual({
      kind: "failed",
      latest: "",
      reason: "registry URL must not contain credentials, query parameters, or fragments",
    });

    // Seed an expired cache pointing to 0.2.0, then go offline -> must NOT install stale cached 0.2.0!
    writeUpdateState(fixture.statePath, {
      version: 1,
      checkedAt: "2026-12-06T09:00:00Z",
      latest: "0.2.0",
    });

    let spawnCalls = 0;
    const offlineOutcome = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        now: () => currentTime,
        readNpmrc: () => "registry=https://mirror.example.org/npm\n",
        fetchImpl: async (url) => {
          requestedUrls.push(String(url));
          throw new Error("ECONNREFUSED");
        },
        spawnImpl: () => {
          spawnCalls += 1;
          return new MockSpawnChild();
        },
      }),
    );
    expect(offlineOutcome).toEqual({ kind: "skipped", reason: "ECONNREFUSED" });
    expect(spawnCalls).toBe(0);
    expect(requestedUrls[0]).toBe("https://mirror.example.org/npm/-/package/evalctl/dist-tags");
    const stateAfterFail = readUpdateState(fixture.statePath);
    expect(stateAfterFail.lastFailureAt).toBe("2026-12-06T12:00:00Z");
    expect(stateAfterFail.lastFailureReason).toBe("ECONNREFUSED");

    // 5 minutes later (< 15m backoff): skips without network or install.
    currentTime = new Date("2026-12-06T12:05:00Z");
    const backoffOutcome = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        now: () => currentTime,
        fetchImpl: async (url) => {
          requestedUrls.push(String(url));
          return new Response("{}");
        },
        spawnImpl: () => {
          spawnCalls += 1;
          return new MockSpawnChild();
        },
      }),
    );
    expect(backoffOutcome).toEqual({ kind: "skipped", reason: "recent registry failure backoff" });
    expect(requestedUrls).toHaveLength(1);
    expect(spawnCalls).toBe(0);

    // 16 minutes later (> 15m backoff): fetches again, succeeds on 0.1.5, and clears failure state.
    currentTime = new Date("2026-12-06T12:16:00Z");
    const recoveredOutcome = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        now: () => currentTime,
        fetchImpl: async (url) => {
          requestedUrls.push(String(url));
          return new Response(JSON.stringify({ latest: "0.1.5" }), { status: 200 });
        },
      }),
    );
    expect(recoveredOutcome).toEqual({ kind: "current", latest: "0.1.5" });
    expect(requestedUrls).toHaveLength(2);
    const recoveredState = readUpdateState(fixture.statePath);
    expect(recoveredState.lastFailureAt).toBeUndefined();
    expect(recoveredState.lastFailureReason).toBeUndefined();

    // 10 minutes later (< 60m interval): uses cached 0.1.5 with zero fetches.
    currentTime = new Date("2026-12-06T12:26:00Z");
    const cachedOutcome = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        now: () => currentTime,
        fetchImpl: async (url) => {
          requestedUrls.push(String(url));
          return new Response("{}");
        },
      }),
    );
    expect(cachedOutcome).toEqual({ kind: "current", latest: "0.1.5" });
    expect(requestedUrls).toHaveLength(2);

    // Unparseable or future checkedAt forces a fresh fetch (also using default runtime.now()).
    writeUpdateState(fixture.statePath, {
      version: 1,
      checkedAt: "not-a-valid-date",
      latest: "0.1.5",
    });
    const invalidDateOutcome = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        now: undefined,
        fetchImpl: async (url) => {
          requestedUrls.push(String(url));
          return new Response(JSON.stringify({ latest: "0.1.5" }), { status: 200 });
        },
      }),
    );
    expect(invalidDateOutcome).toEqual({ kind: "current", latest: "0.1.5" });
    expect(requestedUrls).toHaveLength(3);

    writeUpdateState(fixture.statePath, {
      version: 1,
      checkedAt: "2099-01-01T00:00:00Z",
      latest: "0.1.5",
    });
    const futureOutcome = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        now: () => currentTime,
        fetchImpl: async (url) => {
          requestedUrls.push(String(url));
          return new Response(JSON.stringify({ latest: "0.1.5" }), { status: 200 });
        },
      }),
    );
    expect(futureOutcome).toEqual({ kind: "current", latest: "0.1.5" });
    expect(requestedUrls).toHaveLength(4);
  });
});

describe("notify policy, 24h install failure backoff, and lock contention", () => {
  it("notifies once per version per 24h for policy=notify and unsupported commands", async () => {
    const fixture = createNpmGlobalFixture(tempDir);
    let currentTime = new Date("2026-12-06T12:00:00Z");
    const notices: string[] = [];

    const first = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        env: { EVALCTL_AUTO_UPDATE: "notify" },
        now: () => currentTime,
        fetchImpl: jsonFetch("0.2.0"),
        notice: (line) => notices.push(line),
      }),
    );
    expect(first).toEqual({
      kind: "notified",
      latest: "0.2.0",
      reason: "set by EVALCTL_AUTO_UPDATE",
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("npm install -g evalctl@0.2.0");

    currentTime = new Date("2026-12-06T12:10:00Z");
    const second = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        env: { EVALCTL_AUTO_UPDATE: "notify" },
        now: () => currentTime,
        notice: (line) => notices.push(line),
      }),
    );
    expect(second.kind).toBe("notified");
    expect(notices).toHaveLength(1);

    currentTime = new Date("2026-12-07T12:05:00Z");
    const after24h = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        env: { EVALCTL_AUTO_UPDATE: "notify" },
        now: () => currentTime,
        fetchImpl: jsonFetch("0.2.0"),
        notice: (line) => notices.push(line),
      }),
    );
    expect(after24h.kind).toBe("notified");
    expect(notices).toHaveLength(2);

    // Windows pnpm-global degrades to notify via manual command.
    const winPnpmBin = "D:\\pnpm-home\\global\\5\\node_modules\\evalctl\\dist\\index.js";
    const winOutcome = await runSelfUpdate(
      { manual: true },
      makeBaseRuntime(fixture, {
        platform: "win32",
        env: { PNPM_HOME: "D:\\pnpm-home" },
        argv: ["node.exe", winPnpmBin],
        realpath: () => winPnpmBin,
        isWritable: () => true,
        readManifest: () => ({ name: "evalctl", version: "0.1.5" }),
        fetchImpl: jsonFetch("0.2.0"),
        notice: (line) => notices.push(line),
      }),
    );
    expect(winOutcome.kind).toBe("notified");
    expect(notices[2]).toContain("pnpm add -g evalctl@0.2.0");
  });

  it("enforces 24h install failure backoff per version in auto mode but retries in manual mode or on newer version", async () => {
    const fixture = createNpmGlobalFixture(tempDir);
    const now = new Date("2026-12-06T12:00:00Z");
    let spawnCalls = 0;

    writeUpdateState(fixture.statePath, {
      version: 1,
      checkedAt: "2026-12-06T11:55:00Z",
      latest: "0.2.0",
      lastInstall: {
        version: "0.2.0",
        at: "2026-12-06T10:00:00Z",
        ok: false,
        reason: "EACCES",
      },
    });

    const autoBackedOff = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        now: () => now,
        spawnImpl: () => {
          spawnCalls += 1;
          return new MockSpawnChild();
        },
      }),
    );
    expect(autoBackedOff).toEqual({ kind: "notified", latest: "0.2.0", reason: "EACCES" });
    expect(spawnCalls).toBe(0);

    // Manual mode bypasses 24h failure backoff and retries the exact same version 0.2.0.
    const manualRetry = await runSelfUpdate(
      { manual: true },
      makeBaseRuntime(fixture, {
        now: () => now,
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          spawnCalls += 1;
          const child = new MockSpawnChild();
          writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.2.0" }));
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
      }),
    );
    expect(spawnCalls).toBe(1);
    expect(manualRetry).toEqual({ kind: "updated", from: "0.1.5", to: "0.2.0" });

    // Re-seed failed 0.2.0 install state; newer version 0.2.1 bypasses 0.2.0 failure backoff too.
    writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.1.5" }));
    writeUpdateState(fixture.statePath, {
      version: 1,
      checkedAt: "2026-12-06T11:55:00Z",
      latest: "0.2.0",
      lastInstall: {
        version: "0.2.0",
        at: "2026-12-06T10:00:00Z",
        ok: false,
        reason: "EACCES",
      },
    });
    const newerResult = await runSelfUpdate(
      { reexec: false },
      makeBaseRuntime(fixture, {
        now: () => now,
        env: { EVALCTL_UPDATE_INTERVAL_MINUTES: "0" },
        fetchImpl: jsonFetch("0.2.1"),
        spawnImpl: () => {
          spawnCalls += 1;
          const child = new MockSpawnChild();
          writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.2.1" }));
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
      }),
    );
    expect(spawnCalls).toBe(2);
    expect(newerResult).toEqual({ kind: "updated", from: "0.1.5", to: "0.2.1" });
  });

  it("sanitizes prefetched failure reasons and persisted state.lastInstall.reason before persisting or notifying", async () => {
    const fixture = createNpmGlobalFixture(tempDir);
    const now = new Date("2026-12-06T12:00:00Z");
    const notices: string[] = [];

    const prefetchedFail = await runSelfUpdate(
      {
        prefetchedLatest: {
          ok: false,
          reason: "GET https://user:secret-tok@evil.example.org/err\u001b[31m\nboom",
        },
      },
      makeBaseRuntime(fixture, { now: () => now }),
    );
    expect(prefetchedFail.kind).toBe("skipped");
    if (prefetchedFail.kind === "skipped") {
      expect(prefetchedFail.reason).toContain("***@evil.example.org/err");
      expect(prefetchedFail.reason).not.toContain("secret-tok");
      expect(prefetchedFail.reason).not.toContain("user:");
      expect(prefetchedFail.reason).not.toContain("\u001b");
      expect(prefetchedFail.reason).not.toContain("\n");
      expect(readUpdateState(fixture.statePath).lastFailureReason).toBe(prefetchedFail.reason);
    }

    writeUpdateState(fixture.statePath, {
      version: 1,
      checkedAt: "2026-12-06T11:55:00Z",
      latest: "0.2.0",
      lastInstall: {
        version: "0.2.0",
        at: "2026-12-06T11:30:00Z",
        ok: false,
        reason: "failed https://alice:secret@mirror.example.org\u001b[2J\nbad",
      },
    });
    const backedOff = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        now: () => now,
        notice: (line) => notices.push(line),
      }),
    );
    expect(backedOff.kind).toBe("notified");
    if (backedOff.kind === "notified") {
      expect(backedOff.reason).toContain("***@mirror.example.org");
      expect(backedOff.reason).not.toContain("secret");
      expect(backedOff.reason).not.toContain("alice:");
      expect(backedOff.reason).not.toContain("\u001b");
      expect(backedOff.reason).not.toContain("\n");
    }
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("***@mirror.example.org");
    expect(notices[0]).not.toContain("secret");
    expect(notices[0]).not.toContain("\u001b");
    expect(notices[0]).not.toContain("\n");
  });

  it("handles lock contention cleanly in auto vs manual modes", async () => {
    const fixture = createNpmGlobalFixture(tempDir);
    const now = new Date("2026-12-06T12:00:00Z");
    const heldLock = acquireUpdateLock(fixture.lockPath, { now, isPidAlive: () => true });
    expect(heldLock).toBeDefined();

    try {
      const autoContended = await runSelfUpdate(
        {},
        makeBaseRuntime(fixture, {
          now: () => now,
          fetchImpl: jsonFetch("0.2.0"),
          isPidAlive: () => true,
        }),
      );
      expect(autoContended).toEqual({ kind: "skipped", reason: "another update is in progress" });

      const manualContended = await runSelfUpdate(
        { manual: true },
        makeBaseRuntime(fixture, {
          now: () => now,
          fetchImpl: jsonFetch("0.2.0"),
          isPidAlive: () => true,
        }),
      );
      expect(manualContended).toEqual({
        kind: "failed",
        latest: "0.2.0",
        reason: "another update is already in progress",
      });
    } finally {
      heldLock?.release();
    }
  });
});

describe("install, pnpm-global path shift verification, SIGINT, and reexec orchestration", () => {
  it.skipIf(!posix)(
    "verifies pnpm-global content-addressed path shift, releases lock BEFORE reexec, and propagates exitCode",
    async () => {
      const pnpmHome = join(tempDir, "pnpm-home");
      const binDir = join(pnpmHome, "global", "5", "node_modules", ".bin");
      const oldPkgDir = join(pnpmHome, "global", "5", ".pnpm", "evalctl@0.1.5", "node_modules", "evalctl");
      const newPkgDir = join(pnpmHome, "global", "5", ".pnpm", "evalctl@0.2.0", "node_modules", "evalctl");
      const binPath = join(binDir, "evalctl");
      const stateDir = join(tempDir, "state");
      const homeDir = join(tempDir, "home");

      mkdirSync(binDir, { recursive: true });
      mkdirSync(join(oldPkgDir, "dist"), { recursive: true });
      mkdirSync(join(newPkgDir, "dist"), { recursive: true });
      mkdirSync(homeDir, { recursive: true });

      writeFileSync(join(oldPkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.1.5" }));
      writeFileSync(join(oldPkgDir, "dist", "index.js"), "// old\n");
      writeFileSync(join(newPkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.2.0" }));
      const newEntry = join(newPkgDir, "dist", "index.js");
      writeFileSync(newEntry, "// new\n");
      symlinkSync(join(oldPkgDir, "dist", "index.js"), binPath);

      const notices: string[] = [];
      let lockPresentDuringInstall = false;
      let lockPresentDuringReexec = true;
      let capturedReexec: ReexecRequest | undefined;
      let capturedSpawnCwd: string | undefined;

      const spawnImpl: SpawnLike = (_file, _args, options) => {
        capturedSpawnCwd = String(options.cwd);
        lockPresentDuringInstall = lstatSync(resolveUpdateLockPath(stateDir)).isFile();
        // Simulate pnpm shifting global bin symlink to the new content-addressed directory.
        unlinkSync(binPath);
        symlinkSync(newEntry, binPath);
        const child = new MockSpawnChild();
        queueMicrotask(() => child.emit("close", 0, null));
        return child;
      };

      const outcome = await runSelfUpdate(
        {},
        {
          env: { PATH: "/usr/bin", PNPM_HOME: pnpmHome },
          argv: [process.execPath, binPath, "runs", "list", "--json"],
          execPath: process.execPath,
          execArgv: ["--no-warnings"],
          platform: "linux",
          homeDirectory: homeDir,
          stateDir,
          now: () => new Date("2026-12-06T12:00:00Z"),
          modulePath: FAKE_BUILT_MODULE,
          currentVersion: "0.1.5",
          readNpmrc: () => undefined,
          fetchImpl: jsonFetch("0.2.0"),
          spawnImpl,
          reexecImpl: async (req) => {
            lockPresentDuringReexec = existsSync(resolveUpdateLockPath(stateDir));
            capturedReexec = req;
            return { exitCode: 42 };
          },
          notice: (line) => notices.push(line),
        },
      );

      expect(capturedSpawnCwd).toBe(stateDir);
      expect(lockPresentDuringInstall).toBe(true);
      expect(lockPresentDuringReexec).toBe(false);
      expect(outcome).toEqual({
        kind: "reexecuted",
        from: "0.1.5",
        to: "0.2.0",
        exitCode: 42,
      });
      expect(capturedReexec).toEqual({
        execPath: process.execPath,
        execArgv: ["--no-warnings"],
        entryPath: resolve(newEntry),
        args: ["runs", "list", "--json"],
        env: expect.objectContaining({ [REEXEC_MARKER_ENV]: "1" }),
      });
      expect(notices).toEqual([
        "updating 0.1.5 -> 0.2.0 ...",
        "updated to 0.2.0; re-running the command",
      ]);
      const finalState = readUpdateState(resolveUpdateStatePath(stateDir));
      expect(finalState.lastInstall).toEqual({
        version: "0.2.0",
        at: "2026-12-06T12:00:00Z",
        ok: true,
      });
    },
  );

  it("fails post-install verification when version did not change or dist/index.js is missing, and never reexecs", async () => {
    const fixture = createNpmGlobalFixture(tempDir, "0.1.5");
    let reexecCalls = 0;

    const staleOutcome = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
        reexecImpl: async () => {
          reexecCalls += 1;
          return { exitCode: 0 };
        },
      }),
    );

    expect(staleOutcome.kind).toBe("failed");
    if (staleOutcome.kind === "failed") {
      expect(staleOutcome.reason).toContain("expected evalctl@0.2.0");
    }
    expect(reexecCalls).toBe(0);
    expect(readUpdateState(fixture.statePath).lastInstall?.ok).toBe(false);

    // Missing dist/index.js after update also fails verification.
    const missingEntryFixture = createNpmGlobalFixture(join(tempDir, "missing-entry"), "0.1.5", true);
    const stubBin = join(missingEntryFixture.pkgDir, "bin-stub.js");
    writeFileSync(stubBin, "// stub\n");
    if (posix) {
      unlinkSync(missingEntryFixture.binPath);
      symlinkSync(stubBin, missingEntryFixture.binPath);
    }
    const missingOutcome = await runSelfUpdate(
      {},
      makeBaseRuntime(missingEntryFixture, {
        env: { EVALCTL_UPDATE_INTERVAL_MINUTES: "0" },
        ...(posix
          ? {}
          : {
              realpath: (target) =>
                target === missingEntryFixture.binPath ? realpathSync(stubBin) : realpathSync(target),
            }),
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          writeFileSync(
            join(missingEntryFixture.pkgDir, "package.json"),
            JSON.stringify({ name: "evalctl", version: "0.2.0" }),
          );
          unlinkSync(missingEntryFixture.entryPath);
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
        reexecImpl: async () => {
          reexecCalls += 1;
          return { exitCode: 0 };
        },
      }),
    );
    expect(missingOutcome.kind).toBe("failed");
    if (missingOutcome.kind === "failed") {
      expect(missingOutcome.reason).toContain("missing evalctl entrypoint");
    }
    expect(reexecCalls).toBe(0);
  });

  it("does NOT record 24h failure backoff when install is interrupted by SIGINT", async () => {
    const fixture = createNpmGlobalFixture(tempDir);
    const notices: string[] = [];

    const outcome = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          const child = new MockSpawnChild();
          queueMicrotask(() => {
            process.emit("SIGINT");
            child.emit("close", 130, null);
          });
          return child;
        },
        notice: (line) => notices.push(line),
      }),
    );

    expect(outcome).toEqual({
      kind: "failed",
      latest: "0.2.0",
      reason: "update interrupted by signal",
    });
    expect(existsSync(fixture.lockPath)).toBe(false);
    expect(readUpdateState(fixture.statePath).lastInstall).toBeUndefined();
  });

  it("falls back cleanly to 'updated' if reexecImpl rejects, and skips reexec on manual or reexec=false", async () => {
    const fixture = createNpmGlobalFixture(tempDir);
    const notices: string[] = [];

    const reexecFailOutcome = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.2.0" }));
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
        reexecImpl: async () => {
          throw new Error("execve permission denied");
        },
        notice: (line) => notices.push(line),
      }),
    );

    expect(reexecFailOutcome).toEqual({ kind: "updated", from: "0.1.5", to: "0.2.0" });
    expect(notices).toEqual([
      "updating 0.1.5 -> 0.2.0 ...",
      "updated to 0.2.0; re-running the command",
      "updated to 0.2.0, but re-exec failed (execve permission denied); continuing on 0.1.5",
    ]);

    let reexecCalled = false;
    const manualOutcome = await runSelfUpdate(
      { manual: true },
      makeBaseRuntime(fixture, {
        currentVersion: "0.2.0",
        fetchImpl: jsonFetch("0.3.0"),
        spawnImpl: () => {
          writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.3.0" }));
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
        reexecImpl: async () => {
          reexecCalled = true;
          return { exitCode: 0 };
        },
      }),
    );
    expect(manualOutcome).toEqual({ kind: "updated", from: "0.2.0", to: "0.3.0" });
    expect(reexecCalled).toBe(false);
  });

  it("supports inspectSelfUpdate + prefetchedLatest single-fetch flow and never throws in auto mode", async () => {
    const fixture = createNpmGlobalFixture(tempDir);
    let fetchCalls = 0;

    const inspectResult = await inspectSelfUpdate(
      { manual: true },
      makeBaseRuntime(fixture, {
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response(JSON.stringify({ latest: "0.2.0" }), { status: 200 });
        },
      }),
    );

    expect(fetchCalls).toBe(1);
    expect(inspectResult.status.updateAvailable).toBe(true);
    expect(inspectResult.status.packageName).toBe("evalctl");
    expect(inspectResult.status.installed).toBe("0.1.5");
    expect(inspectResult.status.latest).toBe("0.2.0");
    expect(inspectResult.status.manualCommand).toBe("npm install -g evalctl@0.2.0");
    expect(inspectResult.latestResult).toEqual({ ok: true, version: "0.2.0" });

    const runOutcome = await runSelfUpdate(
      { manual: true, prefetchedLatest: inspectResult.latestResult },
      makeBaseRuntime(fixture, {
        fetchImpl: async () => {
          fetchCalls += 1;
          return new Response("{}");
        },
        spawnImpl: () => {
          writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.2.0" }));
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
      }),
    );

    expect(fetchCalls).toBe(1);
    expect(runOutcome).toEqual({ kind: "updated", from: "0.1.5", to: "0.2.0" });

    // Failed prefetchedLatest skips second fetch too.
    const failedPrefetched = await runSelfUpdate(
      { prefetchedLatest: { ok: false, reason: "prefetched offline" } },
      makeBaseRuntime(fixture, {
        currentVersion: "0.2.0",
        fetchImpl: offlineFetch(),
      }),
    );
    expect(failedPrefetched).toEqual({ kind: "skipped", reason: "prefetched offline" });

    // Unexpected thrown errors are caught cleanly in automatic mode and mapped to failed in manual mode.
    const thrownAuto = await runSelfUpdate(
      {},
      makeBaseRuntime(fixture, {
        now: () => {
          throw new Error("unexpected clock failure");
        },
      }),
    );
    expect(thrownAuto).toEqual({ kind: "skipped", reason: "unexpected clock failure" });

    const thrownManual = await runSelfUpdate(
      { manual: true },
      makeBaseRuntime(fixture, {
        now: () => {
          throw new Error("unexpected clock failure");
        },
      }),
    );
    expect(thrownManual).toEqual({ kind: "failed", latest: "", reason: "unexpected clock failure" });
  });

  it("handles non-interrupted install failure, post-install realpath/manifest errors, silent mode, TOCTOU lock error, and default errOut notice", async () => {
    const fixture = createNpmGlobalFixture(tempDir);

    // Non-interrupted install failure persists lastInstall.ok=false and emits notice via default errOut.
    const stderrLines: string[] = [];
    const sink = {
      write(chunk: string): boolean {
        stderrLines.push(chunk);
        return true;
      },
    };
    const { notice: _omitNotice, ...baseWithoutNotice } = makeBaseRuntime(fixture, {
      argv: [fixture.execPath, fixture.binPath],
      fetchImpl: jsonFetch("0.2.0"),
      spawnImpl: () => {
        const child = new MockSpawnChild();
        queueMicrotask(() => {
          (child.stderr as unknown as EventEmitter).emit("data", "EACCES: permission denied\n");
          child.emit("close", 1, null);
        });
        return child;
      },
    });
    const installFail = await withOutputSinks({ stdout: sink, stderr: sink }, () =>
      runSelfUpdate({ manual: true }, baseWithoutNotice),
    );
    expect(installFail).toEqual({
      kind: "failed",
      latest: "0.2.0",
      reason: "EACCES: permission denied",
    });
    expect(readUpdateState(fixture.statePath).lastInstall).toEqual({
      version: "0.2.0",
      at: "2026-12-06T12:00:00Z",
      ok: false,
      reason: "EACCES: permission denied",
    });
    expect(stderrLines.join("")).toContain("evalctl: updating 0.1.5 -> 0.2.0 ...");
    expect(stderrLines.join("")).toContain("evalctl: update to 0.2.0 failed (EACCES: permission denied)");

    // Post-install realpath throw and missing manifest after install.
    let binRealpathCount = 0;
    const realpathFail = await runSelfUpdate(
      { manual: true },
      makeBaseRuntime(fixture, {
        fetchImpl: jsonFetch("0.2.0"),
        realpath: (p) => {
          if (p === fixture.binPath) {
            binRealpathCount += 1;
            if (binRealpathCount >= 2) {
              throw new Error("bin symlink vanished");
            }
            return realpathSync(fixture.entryPath);
          }
          return realpathSync(p);
        },
        spawnImpl: () => {
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
      }),
    );
    expect(realpathFail.kind).toBe("failed");
    if (realpathFail.kind === "failed") {
      expect(realpathFail.reason).toContain("bin symlink vanished");
    }

    let installTriggered = false;
    const missingManifestFail = await runSelfUpdate(
      { manual: true },
      makeBaseRuntime(fixture, {
        fetchImpl: jsonFetch("0.2.0"),
        readManifest: (dir) =>
          !installTriggered && dir === fixture.pkgDir ? { name: "evalctl", version: "0.1.5" } : undefined,
        spawnImpl: () => {
          installTriggered = true;
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
      }),
    );
    expect(missingManifestFail.kind).toBe("failed");
    if (missingManifestFail.kind === "failed") {
      expect(missingManifestFail.reason).toContain("could not locate updated package manifest");
    }

    // Virtual custom readManifest + silent=true suppresses notices and verifies virtual entrypoint via exists.
    const virtualNotices: string[] = [];
    const virtualPkgBin = "/virtual/prefix/bin/evalctl";
    const virtualPkgDir = "/virtual/prefix/lib/node_modules/evalctl";
    const virtualEntry = "/virtual/prefix/lib/node_modules/evalctl/dist/index.js";
    let virtualVersion = "0.1.5";
    const silentVirtual = await runSelfUpdate(
      { silent: true },
      makeBaseRuntime(fixture, {
        platform: "linux",
        stateDir: join(tempDir, "virtual-state"),
        env: { PATH: "/usr/bin", EVALCTL_UPDATE_INTERVAL_MINUTES: "0" },
        argv: [process.execPath, virtualPkgBin],
        realpath: (p) => (p === virtualPkgBin ? virtualEntry : p),
        exists: (p) => p === "/virtual/prefix/bin/evalctl" || p === virtualEntry,
        isWritable: () => true,
        readManifest: (dir) => (dir === virtualPkgDir ? { name: "evalctl", version: virtualVersion } : undefined),
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          virtualVersion = "0.2.0";
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
        reexecImpl: async () => ({ exitCode: 0 }),
        notice: (line) => virtualNotices.push(line),
      }),
    );
    expect(silentVirtual).toEqual({ kind: "reexecuted", from: "0.1.5", to: "0.2.0", exitCode: 0 });
    expect(virtualNotices).toEqual([]);

    // Virtual custom readManifest WITHOUT exists override + default reexecImpl on win32 exercises fallback branches.
    const virtualBunBin = "D:\\bun-root\\.bun\\install\\global\\node_modules\\evalctl\\dist\\index.js";
    const virtualBunPkgDir = "D:\\bun-root\\.bun\\install\\global\\node_modules\\evalctl";
    let bunVersion = "0.1.5";
    const defaultReexecOutcome = await runSelfUpdate(
      { silent: true },
      makeBaseRuntime(fixture, {
        stateDir: join(tempDir, "bun-virtual-state"),
        platform: "win32",
        execPath: join(tempDir, "missing-node.exe"),
        env: { PATH: "C:\\Windows", EVALCTL_UPDATE_INTERVAL_MINUTES: "0" },
        argv: ["node.exe", virtualBunBin, "scenarios"],
        realpath: () => virtualBunBin,
        isWritable: () => true,
        readManifest: (dir) => (dir === virtualBunPkgDir ? { name: "evalctl", version: bunVersion } : undefined),
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          bunVersion = "0.2.0";
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
      }),
    );
    expect(defaultReexecOutcome).toEqual({
      kind: "updated",
      from: "0.1.5",
      to: "0.2.0",
    });

    // TOCTOU lock creation error (inspectStateDir lies ok=true while stateDir is actually a symlink)
    if (posix) {
      const realDir = join(tempDir, "toctou-target");
      mkdirSync(realDir, { recursive: true });
      const symDir = join(tempDir, "toctou-sym");
      symlinkSync(realDir, symDir);
      const toctouAuto = await runSelfUpdate(
        {},
        makeBaseRuntime(fixture, {
          stateDir: symDir,
          inspectStateDir: () => ({ ok: true }),
          fetchImpl: jsonFetch("0.2.0"),
        }),
      );
      expect(toctouAuto.kind).toBe("skipped");

      const toctouManual = await runSelfUpdate(
        { manual: true },
        makeBaseRuntime(fixture, {
          stateDir: symDir,
          inspectStateDir: () => ({ ok: true }),
          fetchImpl: jsonFetch("0.2.0"),
        }),
      );
      expect(toctouManual.kind).toBe("failed");
    }

    // inspectSelfUpdate with invalid registry and offline checkError, plus prefetched invalid/manual-failed cases.
    const invalidRegInspect = await inspectSelfUpdate(
      { manual: true },
      makeBaseRuntime(fixture, {
        env: { EVALCTL_NPM_REGISTRY: "http://bad.example.org" },
      }),
    );
    expect(invalidRegInspect.status.registryError).toBeDefined();
    expect(invalidRegInspect.status.checkError).toBe(invalidRegInspect.status.registryError);
    expect(invalidRegInspect.status.updateAvailable).toBe(false);
    expect(invalidRegInspect.latestResult).toBeUndefined();

    const offlineInspect = await inspectSelfUpdate(
      { manual: true },
      makeBaseRuntime(fixture, {
        fetchImpl: offlineFetch("timed out"),
      }),
    );
    expect(offlineInspect.status.checkError).toBe("timed out");
    expect(offlineInspect.status.manualCommand).toBe("npm install -g evalctl@latest");

    const invalidPrefetchedManual = await runSelfUpdate(
      { manual: true, prefetchedLatest: { ok: true, version: "0.2.0-rc.1" } },
      makeBaseRuntime(fixture),
    );
    expect(invalidPrefetchedManual).toEqual({
      kind: "failed",
      latest: "",
      reason: "registry returned an invalid version",
    });

    const failedPrefetchedManual = await runSelfUpdate(
      { manual: true, prefetchedLatest: { ok: false, reason: "offline" } },
      makeBaseRuntime(fixture),
    );
    expect(failedPrefetchedManual).toEqual({ kind: "failed", latest: "", reason: "offline" });

    const offlineManual = await runSelfUpdate(
      { manual: true },
      makeBaseRuntime(fixture, {
        fetchImpl: offlineFetch("down"),
      }),
    );
    expect(offlineManual).toEqual({ kind: "failed", latest: "", reason: "down" });
  });
});
