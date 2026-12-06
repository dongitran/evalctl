import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { join, posix as posixPath, win32 as win32Path } from "node:path";
import { fileURLToPath } from "node:url";
import { O_NOFOLLOW_SAFE, O_NONBLOCK_SAFE, tryLstat } from "../fsutil.js";
import { errorMessage, isObject, nonEmptyString } from "../util.js";

export const PACKAGE_NAME = "evalctl";

export type InstallKind =
  | "npm-global"
  | "pnpm-global"
  | "yarn-global"
  | "bun-global"
  | "volta"
  | "npx"
  | "local"
  | "unknown";

export const UPGRADABLE_KINDS: ReadonlySet<InstallKind> = new Set([
  "npm-global",
  "pnpm-global",
  "yarn-global",
  "bun-global",
  "volta",
]);

export function isUpgradableKind(kind: InstallKind): boolean {
  return UPGRADABLE_KINDS.has(kind);
}

export interface PackageManifest {
  readonly name: string;
  readonly version: string;
}

export interface InstallLocation {
  readonly kind: InstallKind;
  readonly packageDirectory?: string;
  readonly prefix?: string;
  readonly writable: boolean;
  readonly detail: string;
}

export interface DetectInstallLocationOptions {
  readonly binPath: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly modulePath?: string;
  readonly realpath?: (path: string) => string;
  readonly isWritable?: (path: string) => boolean;
  readonly exists?: (path: string) => boolean;
  readonly readManifest?: (directory: string) => PackageManifest | undefined;
}

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_PARENT_WALK = 6;
const DLX_SEGMENT_RE = /\/dlx-[^/]+\//;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

/** Safely reads `package.json` inside `directory`, refusing symlinks, FIFOs, and oversized files. */
export function readPackageManifest(directory: string): PackageManifest | undefined {
  const manifestPath = join(directory, "package.json");
  let fd: number | undefined;
  try {
    if (tryLstat(manifestPath)?.isSymbolicLink() === true) {
      return undefined;
    }
    fd = openSync(manifestPath, constants.O_RDONLY | O_NOFOLLOW_SAFE | O_NONBLOCK_SAFE);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
      return undefined;
    }
    const buf = Buffer.allocUnsafe(MAX_MANIFEST_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const count = readSync(fd, buf, offset, buf.length - offset, null);
      if (count === 0) {
        break;
      }
      offset += count;
    }
    if (offset > MAX_MANIFEST_BYTES) {
      return undefined;
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, offset));
    const parsed: unknown = JSON.parse(text);
    if (!isObject(parsed) || !Object.hasOwn(parsed, "name") || !Object.hasOwn(parsed, "version")) {
      return undefined;
    }
    const name = nonEmptyString(parsed["name"]);
    const version = nonEmptyString(parsed["version"]);
    if (name === undefined || version === undefined) {
      return undefined;
    }
    return { name, version };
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

type PathApi = typeof posixPath;

function findPackageManifestWithPath(
  startDir: string,
  expectedName: string,
  readManifest: (directory: string) => PackageManifest | undefined,
  pathApi: PathApi,
): { directory: string; manifest: PackageManifest } | undefined {
  let current = startDir;
  for (let depth = 0; depth <= MAX_PARENT_WALK; depth += 1) {
    const manifest = readManifest(current);
    if (manifest?.name === expectedName) {
      return { directory: current, manifest };
    }
    const parent = pathApi.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return undefined;
}

/** Walks up at most 6 parent levels from `startDir` looking for a manifest matching `expectedName`. */
export function findPackageManifest(
  startDir: string,
  expectedName = PACKAGE_NAME,
  readManifest: (directory: string) => PackageManifest | undefined = readPackageManifest,
): { directory: string; manifest: PackageManifest } | undefined {
  const pathApi = startDir.includes("\\") || WINDOWS_DRIVE_RE.test(startDir) ? win32Path : posixPath;
  return findPackageManifestWithPath(startDir, expectedName, readManifest, pathApi);
}

function toPosix(path: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? path.replaceAll("\\", "/") : path;
}

function readEnvCaseAware(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
  const direct = env[key];
  if (direct !== undefined) {
    return direct;
  }
  if (platform !== "win32") {
    return undefined;
  }
  const lowerKey = key.toLowerCase();
  for (const [entryKey, entryValue] of Object.entries(env)) {
    if (entryKey.toLowerCase() === lowerKey && entryValue !== undefined) {
      return entryValue;
    }
  }
  return undefined;
}

function normalizePnpmHome(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  const raw = readEnvCaseAware(env, "PNPM_HOME", platform);
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  let normalized = toPosix(raw, platform);
  while (normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  if (normalized === "") {
    return undefined;
  }
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

function defaultIsWritable(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

interface Classification {
  readonly kind: InstallKind;
  readonly prefix?: string;
  readonly detail: string;
}

function classifyPackageDirectory(
  packageDirectory: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
  pathApi: PathApi,
): Classification {
  const posix = toPosix(packageDirectory, platform);
  const matchPath = platform === "win32" ? posix.toLowerCase() : posix;
  const normalizedPnpmHome = normalizePnpmHome(env, platform);

  // 1. Ephemeral runner caches take precedence over any manager-shaped parent segments.
  if (
    matchPath.includes("/_npx/") ||
    DLX_SEGMENT_RE.test(matchPath) ||
    matchPath.includes("/pnpm/dlx/") ||
    matchPath.includes("/.cache/pnpm/dlx/") ||
    matchPath.includes("/bunx-")
  ) {
    return { kind: "npx", detail: "ephemeral runner cache" };
  }

  // 2. Volta
  if (
    matchPath.includes("/.volta/tools/image/packages/") ||
    (platform === "win32" && matchPath.includes("/volta/tools/image/packages/"))
  ) {
    return { kind: "volta", detail: "Volta managed package" };
  }

  // 3. Bun global
  if (matchPath.includes("/.bun/install/global/")) {
    return { kind: "bun-global", detail: "Bun global package" };
  }

  // 4. Yarn global
  if (
    matchPath.includes("/.config/yarn/global/") ||
    matchPath.includes("/yarn/global/node_modules/") ||
    (platform === "win32" && matchPath.includes("/yarn/data/global/node_modules/"))
  ) {
    return { kind: "yarn-global", detail: "Yarn global package" };
  }

  // 5. pnpm global
  if (
    matchPath.includes("/pnpm/global/") ||
    (normalizedPnpmHome !== undefined && matchPath.startsWith(`${normalizedPnpmHome}/global/`))
  ) {
    return { kind: "pnpm-global", detail: "pnpm global package" };
  }

  // 6. Local checkout or npm link (resolved path does not live inside node_modules)
  if (!matchPath.includes("/node_modules/")) {
    return { kind: "local", detail: "local checkout or linked package" };
  }

  // 7. npm-global vs project-local node_modules
  const nodeModules = pathApi.dirname(packageDirectory);
  const nodeModulesName =
    platform === "win32" ? pathApi.basename(nodeModules).toLowerCase() : pathApi.basename(nodeModules);
  if (nodeModulesName !== "node_modules") {
    return { kind: "local", detail: "nested package outside global node_modules" };
  }

  const parent = pathApi.dirname(nodeModules);
  if (exists(pathApi.join(parent, "package.json"))) {
    return { kind: "local", detail: "project-local node_modules" };
  }

  if (platform === "win32") {
    if (pathApi.basename(parent).toLowerCase() === "npm" || exists(pathApi.join(parent, "evalctl.cmd"))) {
      return { kind: "npm-global", prefix: parent, detail: `npm global prefix ${parent}` };
    }
    return { kind: "local", detail: "non-global Windows node_modules directory" };
  }

  const prefix = pathApi.dirname(parent);
  if (pathApi.basename(parent) === "lib" && exists(pathApi.join(prefix, "bin", "evalctl"))) {
    return { kind: "npm-global", prefix, detail: `npm global prefix ${prefix}` };
  }
  return { kind: "local", detail: "non-global POSIX node_modules directory" };
}

/** Classifies how `evalctl` was installed and whether the install location is writable. */
export function detectInstallLocation(options: DetectInstallLocationOptions): InstallLocation {
  const {
    binPath,
    platform = process.platform,
    env = process.env,
    modulePath = fileURLToPath(import.meta.url),
    realpath = (target: string) => realpathSync(target),
    isWritable = defaultIsWritable,
    exists = (target: string) => existsSync(target),
    readManifest = readPackageManifest,
  } = options;

  const normalizedModule = modulePath.replaceAll("\\", "/");
  if (normalizedModule.endsWith(".ts") || normalizedModule.includes("/src/self-update/")) {
    return { kind: "local", writable: false, detail: "running from source checkout" };
  }

  if (binPath.trim() === "") {
    return { kind: "unknown", writable: false, detail: "binary path is unavailable" };
  }

  let resolvedBin: string;
  try {
    resolvedBin = realpath(binPath);
  } catch (err) {
    return { kind: "unknown", writable: false, detail: `could not resolve binary path: ${errorMessage(err)}` };
  }

  const pathApi = platform === "win32" ? win32Path : posixPath;
  const found = findPackageManifestWithPath(pathApi.dirname(resolvedBin), PACKAGE_NAME, readManifest, pathApi);
  if (found === undefined) {
    return { kind: "unknown", writable: false, detail: "could not locate evalctl package manifest" };
  }

  const packageDirectory = found.directory;
  const classified = classifyPackageDirectory(packageDirectory, platform, env, exists, pathApi);
  const targets = [packageDirectory, pathApi.dirname(packageDirectory)];
  if (classified.prefix !== undefined) {
    targets.push(platform === "win32" ? classified.prefix : pathApi.join(classified.prefix, "bin"));
  }
  const writable = isUpgradableKind(classified.kind) && targets.every(isWritable);

  return {
    kind: classified.kind,
    packageDirectory,
    ...(classified.prefix === undefined ? {} : { prefix: classified.prefix }),
    writable,
    detail: classified.detail,
  };
}
