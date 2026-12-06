import { closeSync, constants, fstatSync, openSync, readFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CliError, EXIT_AUTH, EXIT_RUNTIME, EXIT_VALIDATION } from "./errors.js";
import { O_NOFOLLOW_SAFE, O_NONBLOCK_SAFE, tryLstat, writeFileAtomic } from "./fsutil.js";
import { errorMessage, isObject, nonEmptyString, oneLine, type JsonObject } from "./util.js";

export const ENV_SERVER = "EVALCTL_SERVER";
export const ENV_TOKEN = "EVALCTL_TOKEN";
export const ENV_CONFIG = "EVALCTL_CONFIG";

export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1"]);

/** Config keys that belong to one login; they are dropped together on logout. */
export const TOKEN_CONFIG_KEYS = ["token", "token_id", "scope", "abs_expires", "idle_seconds"] as const;

export type ServerOrigin = readonly [scheme: string, host: string, port: number];

const SCHEME_OR_SLASH_PREFIX = /^(?:[a-z][a-z0-9+.-]*:\/\/+|\/+)/i;

/**
 * Hides credentials a person may have typed into a URL before the URL is echoed in a message: in each word, everything
 * in front of its last `@` goes (after a scheme, extra slashes or white space), whether or not a scheme was typed
 * (`user:secret@host`, `https:///user:secret@host`). A path that happens to hold an `@` is hidden too, which is the safe side.
 */
export function redactUrl(raw: string): string {
  if (!raw.includes("@")) {
    return raw;
  }
  return raw.replace(/\S+/g, (token) => {
    const stopIdx = token.search(/[?#]/);
    const head = stopIdx === -1 ? token : token.slice(0, stopIdx);
    const tail = stopIdx === -1 ? "" : token.slice(stopIdx);
    const atIdx = head.lastIndexOf("@");
    if (atIdx === -1) {
      return token;
    }
    const prefix = SCHEME_OR_SLASH_PREFIX.exec(head)?.[0] ?? "";
    if (prefix.length > atIdx) {
      return token;
    }
    return `${prefix}***${head.slice(atIdx)}${tail}`;
  });
}

/**
 * Validates and normalizes a server base URL: http(s) only, no credentials, query or fragment.
 * A deliberate base path survives (`https://eval.example.com/sub/` becomes `https://eval.example.com/sub`); the trailing slash does not.
 */
export function normalizeServerUrl(raw: string | null | undefined): string {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") {
    throw new CliError(`Server URL is not configured. Pass --server URL, set ${ENV_SERVER}, or run 'login'.`, {
      exitCode: EXIT_AUTH,
    });
  }
  // WHATWG `new URL` silently strips ASCII tabs and line breaks; reject embedded control characters explicitly.
  // eslint-disable-next-line no-control-regex -- rejecting control characters in URLs is intentional
  if (/[\u0000-\u001f\u007f-\u009f]/.test(text)) {
    throw new CliError(`Invalid server URL ${JSON.stringify(oneLine(redactUrl(text)))}; expected http(s)://host[:port]`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(text)?.[1] ?? "";
  if (authority.includes("@") || /[?#]/.test(text)) {
    throw new CliError("Server URL must not contain credentials, query parameters, or fragments", {
      exitCode: EXIT_VALIDATION,
    });
  }
  // The URL parser forgives `https:///host` and `http:host`; a typo in a server address should not be forgiven.
  if (!/^https?:\/\/[^/?#]/i.test(text)) {
    throw new CliError(`Invalid server URL ${JSON.stringify(redactUrl(text))}; expected http(s)://host[:port]`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new CliError(`Invalid server URL ${JSON.stringify(redactUrl(text))}; expected http(s)://host[:port]`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === "") {
    throw new CliError(`Invalid server URL ${JSON.stringify(redactUrl(text))}; expected http(s)://host[:port]`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  // The URL parser accepts `:0`, which nothing can listen on.
  if (url.port !== "" && (Number(url.port) < 1 || Number(url.port) > 65535)) {
    throw new CliError(`Invalid server URL ${JSON.stringify(redactUrl(text))}; the port must be between 1 and 65535`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

/** `[scheme, hostname, port]` with the default port filled in, for exact origin comparison; null when not an http(s) URL. */
export function serverOrigin(url: string): ServerOrigin | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const scheme = parsed.protocol.replace(/:$/, "");
  if ((scheme !== "http" && scheme !== "https") || parsed.hostname === "") {
    return null;
  }
  const port = parsed.port === "" ? (scheme === "https" ? 443 : 80) : Number(parsed.port);
  return [scheme, parsed.hostname.toLowerCase(), port];
}

export function sameServerOrigin(a: string, b: string): boolean {
  const left = serverOrigin(a);
  const right = serverOrigin(b);
  return left !== null && right !== null && left.every((part, index) => part === right[index]);
}

/** True for plain `http:` to anything but loopback: credentials and tokens would cross the network in cleartext. */
export function isNonLoopbackHttp(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(host);
}

export interface PathContext {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
}

function expandHome(path: string, home: string): string {
  if (path === "~") {
    return home;
  }
  return path.startsWith("~/") || path.startsWith("~\\") ? join(home, path.slice(2)) : path;
}

/** `--config`, then `EVALCTL_CONFIG`, then `$XDG_CONFIG_HOME/evalctl/config.json` (`%APPDATA%` on Windows). */
export function resolveConfigPath(cliConfig?: string | null, context: PathContext = {}): string {
  const env = context.env ?? process.env;
  const platform = context.platform ?? process.platform;
  const home = context.home ?? homedir();
  if (cliConfig !== undefined && cliConfig !== null && cliConfig !== "") {
    return expandHome(cliConfig, home);
  }
  const fromEnv = nonEmptyString(env[ENV_CONFIG]);
  if (fromEnv !== undefined) {
    return expandHome(fromEnv, home);
  }
  const base =
    platform === "win32"
      ? (nonEmptyString(env["APPDATA"]) ?? join(home, ".config"))
      : (nonEmptyString(env["XDG_CONFIG_HOME"]) ?? join(home, ".config"));
  return join(base, "evalctl", "config.json");
}

/** The directory holding the config file must be a real directory: through a link, a token could be read from or written to anywhere. */
function refuseLinkedDirectory(path: string, action: "read" | "write"): void {
  const dir = dirname(path);
  if (tryLstat(dir)?.isSymbolicLink() === true) {
    throw new CliError(`Refusing to ${action} the config file through a symbolic link: ${dir}`, { exitCode: EXIT_RUNTIME });
  }
}

/** Reads the config file; a missing file is an empty config, a symbolic link or a non-object is refused. */
export function loadConfig(path: string): JsonObject {
  let stats: Stats | undefined;
  try {
    refuseLinkedDirectory(path, "read");
    stats = tryLstat(path);
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    throw new CliError(`Could not read config file ${path}: ${errorMessage(err)}`, { exitCode: EXIT_RUNTIME });
  }
  if (stats === undefined) {
    return {};
  }
  if (stats.isSymbolicLink()) {
    throw new CliError(`Refusing to read config file through a symbolic link: ${path}`, { exitCode: EXIT_RUNTIME });
  }
  if (!stats.isFile()) {
    throw new CliError(`Config path ${path} is not a regular file`, { exitCode: EXIT_RUNTIME });
  }
  let data: unknown;
  try {
    // Opened without following a link or blocking on a swapped FIFO, then judged by what was actually opened.
    const fd = openSync(path, constants.O_RDONLY | O_NOFOLLOW_SAFE | O_NONBLOCK_SAFE);
    try {
      if (!fstatSync(fd).isFile()) {
        throw new CliError(`Config path ${path} is not a regular file`, { exitCode: EXIT_RUNTIME });
      }
      const raw = readFileSync(fd, "utf8").replace(/^\uFEFF/, "");
      data = raw.trim() === "" ? {} : JSON.parse(raw);
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    throw new CliError(`Could not read config file ${path}: ${errorMessage(err)}`, { exitCode: EXIT_RUNTIME });
  }
  if (!isObject(data)) {
    throw new CliError(`Config file ${path} must hold a JSON object`, { exitCode: EXIT_RUNTIME });
  }
  return data;
}

/** Writes the config atomically with mode 0600 in a 0700 directory. A password is never stored, whatever is passed in. */
export function saveConfig(path: string, data: Readonly<JsonObject>): void {
  const clean: JsonObject = {};
  for (const [key, value] of Object.entries(data)) {
    if (key !== "password") {
      clean[key] = value;
    }
  }
  try {
    refuseLinkedDirectory(path, "write");
  } catch (err) {
    if (err instanceof CliError) {
      throw err;
    }
    throw new CliError(`Could not save config file ${path}: ${errorMessage(err)}`, { exitCode: EXIT_RUNTIME });
  }
  writeFileAtomic(path, `${JSON.stringify(clean, null, 2)}\n`, {
    fileMode: 0o600,
    dirMode: 0o700,
    refuseSymlink: true,
    label: "config file",
  });
}

/** The config minus the keys of one login. */
export function withoutTokenFields(cfg: Readonly<JsonObject>): { config: JsonObject; removed: boolean } {
  const config: JsonObject = { ...cfg };
  let removed = false;
  for (const key of TOKEN_CONFIG_KEYS) {
    if (key in config) {
      removed = true;
    }
    delete config[key];
  }
  return { config, removed };
}

export interface ConfigFileCheck {
  exists: boolean;
  ok: boolean;
  detail: string;
  /** Why it is not ok: `permissions` can be fixed with chmod, `unsafe` (a link, a directory, an unreadable path) cannot. */
  problem?: "permissions" | "unsafe";
}

/** Looks at the config file's type and permissions without reading it. */
export function inspectConfigFile(path: string, platform: NodeJS.Platform = process.platform): ConfigFileCheck {
  let stats: Stats | undefined;
  try {
    const dir = dirname(path);
    if (tryLstat(dir)?.isSymbolicLink() === true) {
      return { exists: true, ok: false, problem: "unsafe", detail: `${dir} is a symbolic link; evalctl refuses to use it` };
    }
    stats = tryLstat(path);
  } catch (err) {
    return { exists: true, ok: false, problem: "unsafe", detail: `Could not inspect ${path}: ${errorMessage(err)}` };
  }
  if (stats === undefined) {
    return { exists: false, ok: true, detail: `No config file at ${path}` };
  }
  if (stats.isSymbolicLink()) {
    return { exists: true, ok: false, problem: "unsafe", detail: `${path} is a symbolic link; evalctl refuses to use it` };
  }
  if (!stats.isFile()) {
    return { exists: true, ok: false, problem: "unsafe", detail: `${path} is not a regular file` };
  }
  if (platform === "win32") {
    return {
      exists: true,
      ok: true,
      detail: `Windows ACLs apply, POSIX modes are not enforced; keep ${path} readable by your account only`,
    };
  }
  const mode = stats.mode & 0o777;
  const ok = (mode & 0o077) === 0;
  return { exists: true, ok, ...(ok ? {} : { problem: "permissions" as const }), detail: `0${mode.toString(8)} (${path})` };
}

/** A sentence to show when the config file deserves attention, or null when there is nothing to say. */
export function configPermWarning(path: string, platform: NodeJS.Platform = process.platform): string | null {
  const check = inspectConfigFile(path, platform);
  if (!check.exists) {
    return null;
  }
  if (!check.ok) {
    // A link or a directory is not fixed by chmod; say what is wrong and nothing else.
    return check.problem === "permissions" ? `Config file permissions are too open: ${check.detail}; run chmod 600 on it` : check.detail;
  }
  return platform === "win32" ? check.detail : null;
}

/** `--server`, then `EVALCTL_SERVER`, then the saved server, normalized. */
export function resolveServer(flagServer: string | undefined, cfg: Readonly<JsonObject>, env: NodeJS.ProcessEnv = process.env): string {
  const raw = nonEmptyString(flagServer) ?? nonEmptyString(env[ENV_SERVER]) ?? nonEmptyString(cfg["server"]);
  return normalizeServerUrl(raw);
}

/**
 * The Bearer token for `serverUrl`. `EVALCTL_TOKEN` wins when it is set, since the person chose it for this run.
 * A saved token is only ever used for the origin it was issued by, so a `--server` override never leaks it elsewhere.
 */
export function resolveToken(cfg: Readonly<JsonObject>, serverUrl: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (serverOrigin(serverUrl) === null) {
    return null;
  }
  const fromEnv = nonEmptyString(env[ENV_TOKEN]);
  if (fromEnv !== undefined) {
    return fromEnv;
  }
  const savedServer = nonEmptyString(cfg["server"]);
  if (savedServer === undefined || !sameServerOrigin(serverUrl, savedServer)) {
    return null;
  }
  return nonEmptyString(cfg["token"]) ?? null;
}
