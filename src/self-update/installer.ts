import { spawn, type SpawnOptions } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { posix as posixPath, win32 as win32Path } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { errorMessage } from "../util.js";
import { PACKAGE_NAME, type InstallKind, type InstallLocation } from "./install-location.js";
import { ENV_AUTO_UPDATE } from "./policy.js";
import { DEFAULT_NPM_REGISTRY, normalizeRegistryUrl, sanitizeReason } from "./registry.js";
import { isCanonicalStableVersion } from "./semver.js";

export const DEFAULT_INSTALL_TIMEOUT_MS = 180_000;

const MAX_STDERR_CHARS = 4_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const PACKAGE_SPEC_RE = /^evalctl@\d+\.\d+\.\d+$/;
const NPM_LOG_FOOTER_RE = /^npm (?:error|ERR!) A complete log of this run can be found in:/i;

const SCRUBBED_ENV_KEYS: ReadonlySet<string> = new Set([
  "node_options",
  "npm_config_ignore_scripts",
  "npm_config_offline",
  "npm_config_onload_script",
  "npm_config_prefer_offline",
  "npm_config_registry",
  "npm_config_script_shell",
]);

export interface SpawnStderrLike {
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

export interface SpawnChildLike {
  readonly pid?: number | undefined;
  readonly stderr: SpawnStderrLike | null;
  kill(signal?: NodeJS.Signals): boolean;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "error", listener: (err: Error) => void): unknown;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  once(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
}

export type SpawnLike = (command: string, args: readonly string[], options: SpawnOptions) => SpawnChildLike;

export interface InstallCommand {
  readonly file: string;
  readonly args: readonly string[];
  readonly display: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export type InstallResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly interrupted?: boolean };

export interface BuildInstallCommandOptions {
  readonly location: InstallLocation;
  readonly version: string;
  readonly registryUrl: string;
  readonly execPath?: string;
  readonly platform?: NodeJS.Platform;
  readonly exists?: (path: string) => boolean;
  readonly realpath?: (path: string) => string;
}

export interface RunInstallOptions {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly spawnImpl?: SpawnLike;
}

function extractLastNonEmptyLine(text: string): string | undefined {
  const lines = text.split(/\r\n|\n|\r/);
  let fallback: string | undefined;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (line === undefined || line === "") {
      continue;
    }
    fallback ??= line;
    if (!NPM_LOG_FOOTER_RE.test(line)) {
      return line;
    }
  }
  return fallback;
}

function normalizeTimeoutMs(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_INSTALL_TIMEOUT_MS;
  }
  return Math.min(Math.round(raw), MAX_TIMEOUT_MS);
}

function shouldScrubEnvKey(key: string): boolean {
  const lower = key.toLowerCase();
  return lower.startsWith("evalctl_") || SCRUBBED_ENV_KEYS.has(lower);
}

function deleteKeyCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): void {
  const lowerTarget = targetKey.toLowerCase();
  for (const existingKey of Object.keys(env)) {
    if (existingKey.toLowerCase() === lowerTarget) {
      delete env[existingKey];
    }
  }
}

/** Formats the user-facing manual upgrade command for `kind` and an optional canonical `version`. */
export function manualInstallCommand(kind: InstallKind, version?: string): string {
  const spec =
    version !== undefined && isCanonicalStableVersion(version)
      ? `${PACKAGE_NAME}@${version}`
      : `${PACKAGE_NAME}@latest`;
  switch (kind) {
    case "pnpm-global":
      return `pnpm add -g ${spec}`;
    case "yarn-global":
      return `yarn global add ${spec}`;
    case "bun-global":
      return `bun add -g ${spec}`;
    case "volta":
      return `volta install ${spec}`;
    case "npm-global":
    case "npx":
    case "local":
    case "unknown":
      return `npm install -g ${spec}`;
  }
}

/** Builds a shell-free, `--ignore-scripts` package manager command, or returns `undefined` when unsafe/unsupported. */
export function buildInstallCommand(options: BuildInstallCommandOptions): InstallCommand | undefined {
  const { location, version, registryUrl } = options;
  if (!isCanonicalStableVersion(version)) {
    return undefined;
  }
  const normalizedRegistry = normalizeRegistryUrl(registryUrl);
  if (!normalizedRegistry.ok) {
    return undefined;
  }
  const safeRegistryUrl = normalizedRegistry.url;

  const spec = `${PACKAGE_NAME}@${version}`;
  if (!PACKAGE_SPEC_RE.test(spec)) {
    return undefined;
  }

  const execPath = options.execPath ?? process.execPath;
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? ((target: string) => existsSync(target));
  const realpath = options.realpath ?? ((target: string) => realpathSync(target));
  const pathApi = platform === "win32" ? win32Path : posixPath;
  const display = manualInstallCommand(location.kind, version);

  switch (location.kind) {
    case "npm-global": {
      if (location.prefix === undefined || location.prefix.trim() === "") {
        return undefined;
      }
      let file: string;
      let leadingArgs: readonly string[];
      if (platform === "win32") {
        const bundledCli = pathApi.join(pathApi.dirname(execPath), "node_modules", "npm", "bin", "npm-cli.js");
        if (!exists(bundledCli)) {
          return undefined;
        }
        file = execPath;
        leadingArgs = [bundledCli];
      } else {
        file = "npm";
        leadingArgs = [];
        try {
          const resolvedNpm = realpath(pathApi.join(pathApi.dirname(execPath), "npm"));
          if (resolvedNpm.endsWith(".js") && exists(resolvedNpm)) {
            file = execPath;
            leadingArgs = [resolvedNpm];
          }
        } catch {
          // Fall back to literal "npm" when no sibling npm script resolves to a .js CLI entrypoint.
        }
      }
      return {
        file,
        args: [
          ...leadingArgs,
          "install",
          "--global",
          `--prefix=${location.prefix}`,
          spec,
          "--registry",
          safeRegistryUrl,
          "--prefer-online",
          "--ignore-scripts",
          "--no-fund",
          "--no-audit",
          "--no-update-notifier",
          "--loglevel=error",
        ],
        display,
      };
    }
    case "pnpm-global":
      if (platform === "win32") {
        return undefined;
      }
      return {
        file: "pnpm",
        args: ["add", "--global", spec, "--registry", safeRegistryUrl, "--ignore-scripts"],
        display,
      };
    case "yarn-global":
      if (platform === "win32") {
        return undefined;
      }
      return {
        file: "yarn",
        args: ["global", "add", spec, "--registry", safeRegistryUrl, "--ignore-scripts"],
        display,
      };
    case "bun-global":
      return {
        file: platform === "win32" ? "bun.exe" : "bun",
        args: ["add", "--global", spec, "--registry", safeRegistryUrl, "--ignore-scripts"],
        display,
      };
    case "volta":
      if (safeRegistryUrl !== DEFAULT_NPM_REGISTRY) {
        return undefined;
      }
      return {
        file: platform === "win32" ? "volta.exe" : "volta",
        args: ["install", spec],
        display,
      };
    case "npx":
    case "local":
    case "unknown":
      return undefined;
  }
}

/** Returns a cloned environment with secrets, `NODE_OPTIONS`, and npm script/offline/registry overrides stripped case-insensitively. */
export function sanitizeInstallerEnv(
  sourceEnv: NodeJS.ProcessEnv,
  extraEnv?: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined || shouldScrubEnvKey(key)) {
      continue;
    }
    result[key] = value;
  }
  if (extraEnv !== undefined) {
    for (const [key, value] of Object.entries(extraEnv)) {
      deleteKeyCaseInsensitive(result, key);
      result[key] = value;
    }
  }
  deleteKeyCaseInsensitive(result, ENV_AUTO_UPDATE);
  deleteKeyCaseInsensitive(result, "npm_config_ignore_scripts");
  result[ENV_AUTO_UPDATE] = "off";
  result["npm_config_ignore_scripts"] = "true";
  return result;
}

/** Runs `command` in a sandboxed, shell-free child process with bounded stderr capture and SIGINT/timeout handling. */
export function runInstall(command: InstallCommand, options: RunInstallOptions): Promise<InstallResult> {
  const timeoutMs = normalizeTimeoutMs(options.timeoutMs);
  const spawnImpl: SpawnLike = options.spawnImpl ?? spawn;
  const env = sanitizeInstallerEnv(options.env, command.extraEnv);

  return new Promise<InstallResult>((resolve) => {
    let child: SpawnChildLike;
    try {
      child = spawnImpl(command.file, [...command.args], {
        cwd: options.cwd,
        env,
        shell: false,
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({ ok: false, reason: sanitizeReason(errorMessage(err)) });
      return;
    }

    const decoder = new StringDecoder("utf8");
    let stderrTail = "";
    const appendStderr = (text: string): void => {
      if (text === "") {
        return;
      }
      stderrTail += text;
      if (stderrTail.length > MAX_STDERR_CHARS) {
        stderrTail = stderrTail.slice(-MAX_STDERR_CHARS);
      }
    };

    if (child.stderr !== null) {
      child.stderr.on("data", (chunk: Buffer | string) => {
        appendStderr(typeof chunk === "string" ? chunk : decoder.write(chunk));
      });
    }

    let settled = false;
    let timedOut = false;
    let interrupted = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill failures on an already exited process.
      }
    }, timeoutMs);

    const onSigint = (): void => {
      interrupted = true;
      try {
        child.kill("SIGINT");
      } catch {
        // Ignore kill failures on an already exited process.
      }
    };
    process.on("SIGINT", onSigint);

    const cleanup = (): void => {
      clearTimeout(timer);
      process.off("SIGINT", onSigint);
    };

    child.once("error", (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      resolve({ ok: false, reason: sanitizeReason(errorMessage(err)) });
    });

    child.once("close", (code, signal) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      appendStderr(decoder.end());

      if (code === 0) {
        resolve({ ok: true });
        return;
      }
      if (interrupted) {
        resolve({ ok: false, interrupted: true, reason: "update interrupted by signal" });
        return;
      }
      if (timedOut) {
        resolve({
          ok: false,
          reason: `${command.display} timed out after ${Math.round(timeoutMs / 1000)}s`,
        });
        return;
      }
      if (signal !== null) {
        resolve({ ok: false, reason: `${command.display} exited on signal ${signal}` });
        return;
      }
      const lastLine = extractLastNonEmptyLine(stderrTail);
      resolve({
        ok: false,
        reason:
          lastLine !== undefined
            ? sanitizeReason(lastLine)
            : `${command.display} exited with code ${code ?? "unknown"}`,
      });
    });
  });
}
