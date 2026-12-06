import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpawnChildLike, SpawnLike } from "../../src/self-update/installer.js";
import { REEXEC_MARKER_ENV } from "../../src/self-update/policy.js";
import {
  reexecEnvironment,
  reexecProcess,
  resolveVerifiedEntryPath,
  signalExitCode,
  type ReexecRequest,
} from "../../src/self-update/reexec.js";

const posix = process.platform !== "win32";
let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "evalctl-reexec-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

class MockSpawnChild extends EventEmitter implements SpawnChildLike {
  readonly stderr = null;
  readonly pid?: number | undefined;
  readonly killedSignals: Array<NodeJS.Signals | undefined> = [];

  constructor(pid?: number) {
    super();
    this.pid = pid;
  }

  kill(signal?: NodeJS.Signals): boolean {
    this.killedSignals.push(signal);
    return true;
  }
}

describe("resolveVerifiedEntryPath", () => {
  it("resolves dist/index.js inside a valid package directory", () => {
    const distDir = join(tempDir, "dist");
    mkdirSync(distDir, { recursive: true });
    const entry = join(distDir, "index.js");
    writeFileSync(entry, "#!/usr/bin/env node\n");

    expect(resolveVerifiedEntryPath(tempDir)).toBe(resolve(entry));
  });

  it("returns undefined for empty paths, missing entrypoints, directories, symlinks, or invalid path errors", () => {
    expect(resolveVerifiedEntryPath("")).toBeUndefined();
    expect(resolveVerifiedEntryPath("   ")).toBeUndefined();
    expect(resolveVerifiedEntryPath("\0invalid")).toBeUndefined();
    expect(resolveVerifiedEntryPath(tempDir)).toBeUndefined();

    const dirEntryPkg = join(tempDir, "dir-entry");
    mkdirSync(join(dirEntryPkg, "dist", "index.js"), { recursive: true });
    expect(resolveVerifiedEntryPath(dirEntryPkg)).toBeUndefined();

    const fileAsDistPkg = join(tempDir, "file-as-dist");
    mkdirSync(fileAsDistPkg, { recursive: true });
    writeFileSync(join(fileAsDistPkg, "dist"), "not a dir");
    expect(resolveVerifiedEntryPath(fileAsDistPkg)).toBeUndefined();

    if (posix) {
      const target = join(tempDir, "outside.js");
      writeFileSync(target, "console.log('hi');\n");

      const symlinkFilePkg = join(tempDir, "symlink-file");
      mkdirSync(join(symlinkFilePkg, "dist"), { recursive: true });
      symlinkSync(target, join(symlinkFilePkg, "dist", "index.js"));
      expect(resolveVerifiedEntryPath(symlinkFilePkg)).toBeUndefined();

      const realDist = join(tempDir, "real-dist");
      mkdirSync(realDist, { recursive: true });
      writeFileSync(join(realDist, "index.js"), "console.log('hi');\n");
      const symlinkDistPkg = join(tempDir, "symlink-dist");
      mkdirSync(symlinkDistPkg, { recursive: true });
      symlinkSync(realDist, join(symlinkDistPkg, "dist"));
      expect(resolveVerifiedEntryPath(symlinkDistPkg)).toBeUndefined();
    }
  });
});

describe("reexecEnvironment", () => {
  it("clones env, removes case-variants of EVALCTL_SELF_UPDATE_REEXEC, and sets marker to '1'", () => {
    const source: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      [REEXEC_MARKER_ENV]: "0",
      evalctl_self_update_reexec: "false",
      Evalctl_Self_Update_Reexec: "no",
      EMPTY_ONE: undefined,
    };
    const snapshot = { ...source };

    const next = reexecEnvironment(source);
    expect(source).toEqual(snapshot);
    expect(next["PATH"]).toBe("/usr/bin");
    expect(next[REEXEC_MARKER_ENV]).toBe("1");
    expect(Object.keys(next).filter((k) => k.toLowerCase() === REEXEC_MARKER_ENV.toLowerCase())).toEqual([
      REEXEC_MARKER_ENV,
    ]);
    expect(Object.hasOwn(next, "EMPTY_ONE")).toBe(false);
  });
});

describe("signalExitCode", () => {
  it("maps known POSIX signals to 128 + signal number and never returns NaN or 0 for unknown signals", () => {
    expect(signalExitCode("SIGTERM")).toBe(128 + osConstants.signals.SIGTERM);
    expect(signalExitCode("SIGINT")).toBe(128 + osConstants.signals.SIGINT);

    const unknownCode = signalExitCode("SIGUNKNOWN_TEST" as NodeJS.Signals);
    expect(Number.isNaN(unknownCode)).toBe(false);
    expect(unknownCode).toBe(1);
  });
});

describe("reexecProcess", () => {
  const baseRequest: ReexecRequest = {
    execPath: process.execPath,
    execArgv: ["--no-warnings"],
    entryPath: "/opt/evalctl/dist/index.js",
    args: ["scenarios", "list"],
    env: { PATH: "/usr/bin", evalctl_self_update_reexec: "0" },
  };

  it("uses execve on non-win32 when available with execPath as argv[0] and reexec marker", async () => {
    let called: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv } | undefined;
    const execve = ((file: string, args: readonly string[], env: NodeJS.ProcessEnv): never => {
      called = { file, args, env };
      throw new Error("STOP_MOCK_EXECVE");
    }) as (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => never;

    const child = new MockSpawnChild();
    const spawnImpl: SpawnLike = () => {
      queueMicrotask(() => child.emit("exit", 0, null));
      return child;
    };

    const result = await reexecProcess(baseRequest, {
      platform: "linux",
      execve,
      spawnImpl,
    });

    expect(called).toBeDefined();
    expect(called?.file).toBe(process.execPath);
    expect(called?.args).toEqual([
      process.execPath,
      "--no-warnings",
      "/opt/evalctl/dist/index.js",
      "scenarios",
      "list",
    ]);
    expect(called?.env[REEXEC_MARKER_ENV]).toBe("1");
    expect(Object.hasOwn(called?.env ?? {}, "evalctl_self_update_reexec")).toBe(false);
    expect(result).toEqual({ exitCode: 0 });
  });

  it("skips execve on win32 and falls back to child spawn with shell=false and stdio=inherit", async () => {
    let execveCalled = false;
    let capturedSpawn: { file: string; args: readonly string[]; options: Record<string, unknown> } | undefined;
    const child = new MockSpawnChild();

    const resultPromise = reexecProcess(baseRequest, {
      platform: "win32",
      execve: (() => {
        execveCalled = true;
        throw new Error("should not call execve on win32");
      }) as (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => never,
      spawnImpl: (file, args, options) => {
        capturedSpawn = { file, args, options: options as Record<string, unknown> };
        return child;
      },
    });

    expect(execveCalled).toBe(false);
    expect(capturedSpawn?.file).toBe(process.execPath);
    expect(capturedSpawn?.args).toEqual(["--no-warnings", "/opt/evalctl/dist/index.js", "scenarios", "list"]);
    expect(capturedSpawn?.options["shell"]).toBe(false);
    expect(capturedSpawn?.options["stdio"]).toBe("inherit");
    expect((capturedSpawn?.options["env"] as NodeJS.ProcessEnv)[REEXEC_MARKER_ENV]).toBe("1");

    child.emit("exit", 5, null);
    expect(await resultPromise).toEqual({ exitCode: 5 });
  });

  it("spawns a real Node child fallback when execve fails and propagates its exit code cleanly", async () => {
    const entry = join(tempDir, "entry.mjs");
    writeFileSync(
      entry,
      `if (process.env.${REEXEC_MARKER_ENV} !== "1") process.exit(99);\nif (process.argv[2] !== "hello") process.exit(98);\nprocess.exit(7);\n`,
    );

    const result = await reexecProcess(
      {
        execPath: process.execPath,
        execArgv: [],
        entryPath: entry,
        args: ["hello"],
        env: { ...process.env },
      },
      {
        platform: "linux",
        execve: (() => {
          throw new Error("ENOSYS");
        }) as (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => never,
      },
    );

    expect(result).toEqual({ exitCode: 7 });
  });

  it("forwards SIGINT, SIGTERM, and SIGHUP to child, cleans up listeners, and maps signals safely", async () => {
    const child = new MockSpawnChild(4321);
    const forwardedViaKill: Array<[number, NodeJS.Signals]> = [];
    const beforeInt = process.listenerCount("SIGINT");
    const beforeTerm = process.listenerCount("SIGTERM");
    const beforeHup = process.listenerCount("SIGHUP");

    const promise = reexecProcess(baseRequest, {
      platform: "win32",
      spawnImpl: () => child,
      kill: (pid, signal) => {
        forwardedViaKill.push([pid, signal]);
      },
    });

    process.emit("SIGINT");
    process.emit("SIGTERM");
    process.emit("SIGHUP");
    expect(forwardedViaKill).toEqual([
      [4321, "SIGINT"],
      [4321, "SIGTERM"],
      [4321, "SIGHUP"],
    ]);

    child.emit("exit", null, "SIGTERM");
    expect(await promise).toEqual({ exitCode: 128 + osConstants.signals.SIGTERM });
    expect(process.listenerCount("SIGINT")).toBe(beforeInt);
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm);
    expect(process.listenerCount("SIGHUP")).toBe(beforeHup);

    const unknownSigChild = new MockSpawnChild();
    const unknownPromise = reexecProcess(baseRequest, {
      platform: "win32",
      spawnImpl: () => unknownSigChild,
    });
    process.emit("SIGINT");
    expect(unknownSigChild.killedSignals).toEqual(["SIGINT"]);
    unknownSigChild.emit("exit", null, "SIGUNKNOWN_TEST" as NodeJS.Signals);
    expect(await unknownPromise).toEqual({ exitCode: 1 });

    const nullChild = new MockSpawnChild();
    const nullPromise = reexecProcess(baseRequest, {
      platform: "win32",
      spawnImpl: () => nullChild,
    });
    nullChild.emit("exit", null, null);
    expect(await nullPromise).toEqual({ exitCode: 1 });
  });

  it("rejects on child error or synchronous spawn failure and removes signal listeners", async () => {
    const beforeInt = process.listenerCount("SIGINT");
    const errChild = new MockSpawnChild();
    const promise = reexecProcess(baseRequest, {
      platform: "win32",
      spawnImpl: () => errChild,
    });
    errChild.emit("error", new Error("spawn failed"));
    await expect(promise).rejects.toThrow("spawn failed");
    expect(process.listenerCount("SIGINT")).toBe(beforeInt);

    await expect(
      reexecProcess(baseRequest, {
        platform: "win32",
        spawnImpl: () => {
          throw new Error("sync spawn failed");
        },
      }),
    ).rejects.toThrow("sync spawn failed");

    // When runtime.execve is omitted on POSIX and process.execve throws after preflight passes, falls back to child spawn cleanly.
    if (posix && typeof process.execve === "function") {
      const realEntry = join(tempDir, "valid-entry.js");
      writeFileSync(realEntry, "");
      const execveSpy = vi.spyOn(process, "execve").mockImplementation(() => {
        throw new Error("ENOENT");
      });
      try {
        const fallbackChild = new MockSpawnChild();
        const result = await reexecProcess(
          { ...baseRequest, entryPath: realEntry },
          {
            platform: "linux",
            spawnImpl: () => {
              queueMicrotask(() => fallbackChild.emit("exit", 0, null));
              return fallbackChild;
            },
          },
        );
        expect(execveSpy).toHaveBeenCalledTimes(1);
        expect(result).toEqual({ exitCode: 0 });
      } finally {
        execveSpy.mockRestore();
      }
    }
  });

  it.skipIf(!posix)(
    "preflights execPath/entryPath before real process.execve so missing or 0o644 execPath rejects cleanly without SIGABRT",
    async () => {
      const validEntry = join(tempDir, "entry.mjs");
      writeFileSync(validEntry, "process.exit(0);\n");

      const missingExec = join(tempDir, "missing-node");
      await expect(
        reexecProcess(
          {
            execPath: missingExec,
            execArgv: [],
            entryPath: validEntry,
            args: [],
            env: { ...process.env },
          },
          { platform: "linux" },
        ),
      ).rejects.toThrow(/ENOENT/);

      const nonExec = join(tempDir, "non-exec-node");
      writeFileSync(nonExec, "#!/bin/sh\nexit 0\n");
      chmodSync(nonExec, 0o644);
      await expect(
        reexecProcess(
          {
            execPath: nonExec,
            execArgv: [],
            entryPath: validEntry,
            args: [],
            env: { ...process.env },
          },
          { platform: "linux" },
        ),
      ).rejects.toThrow(/EACCES/);

      // Preflight also skips process.execve when execPath is a directory or entryPath is missing/symlink.
      if (typeof process.execve === "function") {
        const execveSpy = vi.spyOn(process, "execve").mockImplementation(() => {
          throw new Error("should not have invoked process.execve");
        });
        try {
          const dirExec = join(tempDir, "exec-dir");
          mkdirSync(dirExec);
          const linkEntry = join(tempDir, "linked-entry.mjs");
          symlinkSync(validEntry, linkEntry);

          for (const badReq of [
            { ...baseRequest, execPath: dirExec, entryPath: validEntry },
            { ...baseRequest, entryPath: join(tempDir, "missing-entry.mjs") },
            { ...baseRequest, entryPath: linkEntry },
          ]) {
            const child = new MockSpawnChild();
            const res = await reexecProcess(badReq, {
              platform: "linux",
              spawnImpl: () => {
                queueMicrotask(() => child.emit("exit", 0, null));
                return child;
              },
            });
            expect(res).toEqual({ exitCode: 0 });
          }
          expect(execveSpy).not.toHaveBeenCalled();
        } finally {
          execveSpy.mockRestore();
        }
      }
    },
  );
});
