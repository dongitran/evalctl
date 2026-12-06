import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { tryLstat } from "../fsutil.js";
import { errorMessage } from "../util.js";
import type { SpawnChildLike, SpawnLike } from "./installer.js";
import { REEXEC_MARKER_ENV } from "./policy.js";

export interface ReexecRequest {
  readonly execPath: string;
  readonly execArgv: readonly string[];
  readonly entryPath: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
}

export interface ReexecResult {
  readonly exitCode: number;
}

export type ReexecImpl = (request: ReexecRequest) => Promise<ReexecResult>;

export interface ReexecRuntime {
  readonly platform?: NodeJS.Platform;
  readonly execve?: (file: string, args: readonly string[], env: NodeJS.ProcessEnv) => never;
  readonly spawnImpl?: SpawnLike;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
}

const FORWARDED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Resolves `<packageDirectory>/dist/index.js` only when it stays within `packageDirectory` and is a regular file
 * (never a symlink), breaking direct `process.argv[1]` taint before re-execution.
 */
export function resolveVerifiedEntryPath(packageDirectory: string): string | undefined {
  if (packageDirectory.trim() === "") {
    return undefined;
  }
  try {
    const base = resolve(packageDirectory);
    const distDir = resolve(base, "dist");
    const candidate = resolve(distDir, "index.js");
    const rel = relative(base, candidate);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      return undefined;
    }
    if (tryLstat(distDir)?.isDirectory() !== true) {
      return undefined;
    }
    if (tryLstat(candidate)?.isFile() !== true) {
      return undefined;
    }
    return candidate;
  } catch {
    return undefined;
  }
}

/** Clones `env`, strips any case-variant of `EVALCTL_SELF_UPDATE_REEXEC`, and sets it to `"1"`. */
export function reexecEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  const markerLower = REEXEC_MARKER_ENV.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || key.toLowerCase() === markerLower) {
      continue;
    }
    result[key] = value;
  }
  result[REEXEC_MARKER_ENV] = "1";
  return result;
}

/** Maps a POSIX termination signal to `128 + signum`, falling back to `1` if the signal constant is missing/non-finite. */
export function signalExitCode(signal: NodeJS.Signals): number {
  const signalMap: Readonly<Partial<Record<string, number>>> = osConstants.signals;
  const num = Object.hasOwn(signalMap, signal) ? signalMap[signal] : undefined;
  return typeof num === "number" && Number.isFinite(num) ? 128 + num : 1;
}

/**
 * Preflights `execPath` and `entryPath` before invoking native `process.execve`, which aborts Node.js with an
 * uncatchable `SIGABRT` on `ENOENT`/`EACCES` instead of throwing a JS error.
 */
function canUseProcessExecve(execPath: string, entryPath: string): boolean {
  try {
    if (!statSync(execPath).isFile()) {
      return false;
    }
    accessSync(execPath, fsConstants.X_OK);
    if (tryLstat(entryPath)?.isFile() !== true) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Re-executes the newly installed CLI via `process.execve` on POSIX when available, falling back cleanly to a
 * shell-free inherited child process and returning its exit code without calling `process.exit()`.
 */
export function reexecProcess(request: ReexecRequest, runtime?: ReexecRuntime): Promise<ReexecResult> {
  const platform = runtime?.platform ?? process.platform;
  const env = reexecEnvironment(request.env);
  const useRealExecve = runtime?.execve === undefined;
  const execveFn =
    runtime?.execve ??
    (typeof process.execve === "function"
      ? (file: string, args: readonly string[], childEnv: NodeJS.ProcessEnv): never => {
          if (typeof process.execve !== "function") {
            throw new Error("process.execve is unavailable");
          }
          return process.execve(file, args, childEnv);
        }
      : undefined);

  if (
    platform !== "win32" &&
    execveFn !== undefined &&
    (!useRealExecve || canUseProcessExecve(request.execPath, request.entryPath))
  ) {
    try {
      execveFn(request.execPath, [request.execPath, ...request.execArgv, request.entryPath, ...request.args], env);
    } catch {
      // Fall through to child spawn when execve fails or is unsupported.
    }
  }

  const spawnImpl: SpawnLike = runtime?.spawnImpl ?? spawn;

  return new Promise<ReexecResult>((resolvePromise, rejectPromise) => {
    let settled = false;
    const listeners = new Map<NodeJS.Signals, () => void>();
    const cleanup = (): void => {
      for (const [sig, handler] of listeners) {
        process.off(sig, handler);
      }
      listeners.clear();
    };

    let child: SpawnChildLike;
    try {
      child = spawnImpl(request.execPath, [...request.execArgv, request.entryPath, ...request.args], {
        shell: false,
        stdio: "inherit",
        env,
      });
    } catch (err) {
      rejectPromise(err instanceof Error ? err : new Error(errorMessage(err)));
      return;
    }

    for (const sig of FORWARDED_SIGNALS) {
      const handler = (): void => {
        try {
          if (runtime?.kill !== undefined && child.pid !== undefined) {
            runtime.kill(child.pid, sig);
          } else {
            child.kill(sig);
          }
        } catch {
          // Ignore errors when forwarding signals to an already exited child.
        }
      };
      listeners.set(sig, handler);
      process.on(sig, handler);
    }

    child.once("error", (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      rejectPromise(err);
    });

    child.once("exit", (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolvePromise({ exitCode: signal !== null ? signalExitCode(signal) : (code ?? 1) });
    });
  });
}
