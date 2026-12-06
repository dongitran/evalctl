import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix as posixPath, win32 as win32Path } from "node:path";
import { O_NOFOLLOW_SAFE, O_NONBLOCK_SAFE, tryLstat, writeFileAtomic } from "../fsutil.js";
import { inspectStateDirWritable, resolveUpdateStateDir } from "../self-update/state.js";
import { errorCode, errorMessage, isObject, nonEmptyString, type JsonObject } from "../util.js";
import { discoverSkillTargets, type SkillTargetCandidate } from "./targets.js";

export const ENV_SKILL_SYNC = "EVALCTL_SKILL_SYNC";
export const SKILL_SYNC_STATE_FILENAME = "skill-sync-state.json";
export const SKILL_DIR_NAME = "evalctl";
export const SKILL_FILENAME = "SKILL.md";
export const MAX_SKILL_BYTES = 256 * 1024;

const MAX_SKILL_SYNC_STATE_BYTES = 16 * 1024;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
// eslint-disable-next-line no-control-regex -- rejecting ASCII control characters in explicit directory paths
const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const DISABLED_VALUES: ReadonlySet<string> = new Set(["off", "0", "false", "no", "never", "disabled"]);

export interface BundledSkill {
  readonly ok: true;
  readonly path: string;
  readonly content: string;
  readonly bytes: Buffer;
  readonly sha256: string;
}

export interface BundledSkillError {
  readonly ok: false;
  readonly reason: string;
}

export type ReadBundledSkillResult = BundledSkill | BundledSkillError;

export type SkillTargetStatus =
  | "created"
  | "updated"
  | "unchanged"
  | "would_create"
  | "would_update"
  | "skipped_symlink"
  | "skipped_unsafe_symlink"
  | "skipped_not_directory"
  | "skipped_not_file"
  | "error";

export interface SkillTargetResult {
  readonly agents: readonly string[];
  readonly skillsDir: string;
  readonly targetPath: string;
  readonly status: SkillTargetStatus;
  readonly detail?: string;
}

export interface SkillSyncReport {
  readonly ok: boolean;
  readonly version: string;
  readonly sourcePath: string;
  readonly sha256?: string;
  readonly dryRun: boolean;
  readonly skippedReason?: string;
  readonly results: readonly SkillTargetResult[];
}

export interface SyncGlobalSkillsOptions {
  readonly packageDirectory: string;
  readonly version: string;
  readonly homeDirectory?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly dryRun?: boolean;
  readonly explicitDirs?: readonly string[];
  readonly candidates?: readonly SkillTargetCandidate[];
}

export interface SkillSyncState {
  readonly version: 1;
  readonly packageVersion: string;
  readonly sha256: string;
  readonly syncedAt: string;
}

interface PlannedTarget {
  readonly kind: "target";
  readonly agents: string[];
  readonly skillsDir: string;
}

type PlanEntry = PlannedTarget | { readonly kind: "result"; readonly result: SkillTargetResult };

type PathApi = typeof posixPath;

type BoundedReadResult =
  | { readonly kind: "ok"; readonly bytes: Buffer }
  | { readonly kind: "missing" }
  | { readonly kind: "symlink" }
  | { readonly kind: "not_file" }
  | { readonly kind: "too_large" };

function defaultGetUid(): number {
  return typeof process.getuid === "function" ? process.getuid() : -1;
}

/** Returns `true` when automatic global skill sync is explicitly disabled via `EVALCTL_SKILL_SYNC`. */
export function isSkillSyncDisabled(env: NodeJS.ProcessEnv): boolean {
  const raw = env[ENV_SKILL_SYNC];
  if (raw === undefined) {
    return false;
  }
  return DISABLED_VALUES.has(raw.trim().toLowerCase());
}

/** Returns `true` when running as root under `sudo` on POSIX so user-owned files are not rewritten as root. */
export function isSudoRoot(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  getuid: () => number = defaultGetUid,
): boolean {
  if (platform === "win32" || getuid() !== 0) {
    return false;
  }
  return nonEmptyString(env["SUDO_UID"]) !== undefined || nonEmptyString(env["SUDO_USER"]) !== undefined;
}

/** Resolves the bundled `skills/evalctl/SKILL.md` path inside an installed package directory. */
export function resolveBundledSkillPath(packageDirectory: string): string {
  return join(packageDirectory, "skills", SKILL_DIR_NAME, SKILL_FILENAME);
}

/** Reads a regular file safely without following symlinks or blocking on FIFOs, capped at `maxBytes`. */
function readBoundedRegularFile(filePath: string, maxBytes: number): BoundedReadResult {
  const preStat = tryLstat(filePath);
  if (preStat === undefined) {
    return { kind: "missing" };
  }
  if (preStat.isSymbolicLink()) {
    return { kind: "symlink" };
  }
  if (!preStat.isFile()) {
    return { kind: "not_file" };
  }

  let fd: number | undefined;
  try {
    fd = openSync(filePath, constants.O_RDONLY | O_NOFOLLOW_SAFE | O_NONBLOCK_SAFE);
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { kind: "not_file" };
    }
    if (stat.size > maxBytes) {
      return { kind: "too_large" };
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
      return { kind: "too_large" };
    }
    return { kind: "ok", bytes: buf.subarray(0, offset) };
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT") {
      return { kind: "missing" };
    }
    if (code === "ELOOP") {
      return { kind: "symlink" };
    }
    throw err;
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

function hasValidSkillFrontmatter(content: string): boolean {
  if (!content.startsWith("---\n")) {
    return false;
  }
  const closingIndex = content.indexOf("\n---\n", 4);
  if (closingIndex === -1) {
    return false;
  }
  const frontmatter = content.slice(4, closingIndex);
  for (const line of frontmatter.split("\n")) {
    if (line.startsWith(" ") || line.startsWith("\t")) {
      continue;
    }
    const colonIndex = line.indexOf(":");
    if (colonIndex === -1 || line.slice(0, colonIndex).trim() !== "name") {
      continue;
    }
    const rawValue = line.slice(colonIndex + 1).trim();
    const unquoted =
      (rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'") && rawValue.length >= 2)
        ? rawValue.slice(1, -1)
        : rawValue;
    return unquoted === SKILL_DIR_NAME;
  }
  return false;
}

/** Safely reads, validates, normalizes (LF), and hashes the bundled `SKILL.md` without following symlinks. */
export function readBundledSkill(packageDirectory: string): ReadBundledSkillResult {
  const skillsRoot = join(packageDirectory, "skills");
  const skillSubDir = join(skillsRoot, SKILL_DIR_NAME);
  const skillPath = resolveBundledSkillPath(packageDirectory);
  try {
    if (tryLstat(skillsRoot)?.isSymbolicLink() === true || tryLstat(skillSubDir)?.isSymbolicLink() === true) {
      return { ok: false, reason: "bundled skill directory is a symbolic link" };
    }

    const preRead = readBoundedRegularFile(skillPath, MAX_SKILL_BYTES);
    if (preRead.kind === "missing") {
      return { ok: false, reason: `bundled ${SKILL_FILENAME} not found at ${skillPath}` };
    }
    if (preRead.kind === "symlink") {
      return { ok: false, reason: `bundled ${SKILL_FILENAME} is a symbolic link` };
    }
    if (preRead.kind === "not_file") {
      return { ok: false, reason: `bundled ${SKILL_FILENAME} is not a regular file` };
    }
    if (preRead.kind === "too_large") {
      return { ok: false, reason: `bundled ${SKILL_FILENAME} exceeds the ${MAX_SKILL_BYTES}-byte limit` };
    }

    if (preRead.bytes.length === 0) {
      return { ok: false, reason: `bundled ${SKILL_FILENAME} is empty` };
    }

    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(preRead.bytes).replace(/\r\n?/g, "\n");
    } catch {
      return { ok: false, reason: `bundled ${SKILL_FILENAME} is not valid UTF-8` };
    }

    if (!hasValidSkillFrontmatter(content)) {
      return { ok: false, reason: `bundled ${SKILL_FILENAME} is missing valid frontmatter with name: ${SKILL_DIR_NAME}` };
    }

    const bytes = Buffer.from(content, "utf8");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return { ok: true, path: skillPath, content, bytes, sha256 };
  } catch (err) {
    return { ok: false, reason: `could not read bundled ${SKILL_FILENAME}: ${errorMessage(err)}` };
  }
}

/** Returns `true` when `target` equals `root` or lies strictly inside `root` for `platform`. */
export function isWithinDir(root: string, target: string, platform: NodeJS.Platform = process.platform): boolean {
  const pathApi = platform === "win32" ? win32Path : posixPath;
  const resolvedRoot = pathApi.resolve(root);
  const resolvedTarget = pathApi.resolve(target);
  const normRoot = platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot;
  const normTarget = platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget;
  if (normTarget === normRoot) {
    return true;
  }
  const rel = pathApi.relative(normRoot, normTarget);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel);
}

function tryHomedir(): string | undefined {
  try {
    return homedir();
  } catch {
    return undefined;
  }
}

function isExistingDirectory(targetPath: string): boolean {
  try {
    return tryLstat(targetPath)?.isDirectory() === true;
  } catch {
    return false;
  }
}

function tryRealpath(targetPath: string): string | undefined {
  try {
    return realpathSync(targetPath);
  } catch {
    return undefined;
  }
}

function canonicalKey(targetPath: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? targetPath.toLowerCase() : targetPath;
}

function makeResult(
  agents: readonly string[],
  skillsDir: string,
  status: SkillTargetStatus,
  pathApi: PathApi,
  detail?: string,
  targetPathOverride?: string,
): SkillTargetResult {
  const targetPath = targetPathOverride ?? pathApi.join(skillsDir, SKILL_DIR_NAME, SKILL_FILENAME);
  return detail === undefined
    ? { agents, skillsDir, targetPath, status }
    : { agents, skillsDir, targetPath, status, detail };
}

function addPlannedTarget(
  plan: PlanEntry[],
  targetsByKey: Map<string, PlannedTarget>,
  agent: string,
  canonicalSkillsDir: string,
  platform: NodeJS.Platform,
): void {
  const key = canonicalKey(canonicalSkillsDir, platform);
  const existing = targetsByKey.get(key);
  if (existing !== undefined) {
    if (!existing.agents.includes(agent)) {
      existing.agents.push(agent);
    }
    return;
  }
  const entry: PlannedTarget = { kind: "target", agents: [agent], skillsDir: canonicalSkillsDir };
  targetsByKey.set(key, entry);
  plan.push(entry);
}

type VerifiedDirResult =
  | { readonly kind: "missing" }
  | { readonly kind: "dir"; readonly path: string }
  | { readonly kind: "reject"; readonly status: SkillTargetStatus; readonly detail: string };

interface VerifyDirRules {
  readonly platform: NodeJS.Platform;
  readonly symlinkRoots?: readonly string[];
  readonly realRoots?: readonly string[];
  readonly label: string;
}

function isContainedInAny(roots: readonly string[], target: string, platform: NodeJS.Platform): boolean {
  return roots.some((root) => isWithinDir(root, target, platform));
}

function resolveVerifiedDir(dirPath: string, rules: VerifyDirRules): VerifiedDirResult {
  let stat: Stats | undefined;
  try {
    stat = tryLstat(dirPath);
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOTDIR") {
      return { kind: "reject", status: "skipped_not_directory", detail: `${rules.label} parent is not a directory` };
    }
    if (code === "ELOOP") {
      return { kind: "reject", status: "skipped_unsafe_symlink", detail: `${rules.label} contains a symbolic link loop` };
    }
    throw err;
  }
  if (stat === undefined) {
    return { kind: "missing" };
  }
  if (stat.isSymbolicLink()) {
    let real: string;
    try {
      real = realpathSync(dirPath);
    } catch (err) {
      if (errorCode(err) === "ELOOP") {
        return { kind: "reject", status: "skipped_unsafe_symlink", detail: `${rules.label} is a symbolic link loop` };
      }
      return { kind: "reject", status: "skipped_unsafe_symlink", detail: `${rules.label} is an unresolvable symbolic link` };
    }
    if (rules.symlinkRoots !== undefined && !isContainedInAny(rules.symlinkRoots, real, rules.platform)) {
      return { kind: "reject", status: "skipped_unsafe_symlink", detail: `${rules.label} symbolic link escapes allowed roots` };
    }
    if (!tryLstat(real)?.isDirectory()) {
      return { kind: "reject", status: "skipped_not_directory", detail: `${rules.label} symbolic link does not point to a directory` };
    }
    return { kind: "dir", path: real };
  }
  if (!stat.isDirectory()) {
    return { kind: "reject", status: "skipped_not_directory", detail: `${rules.label} is not a directory` };
  }
  let real: string;
  try {
    real = realpathSync(dirPath);
  } catch (err) {
    if (errorCode(err) === "ELOOP") {
      return { kind: "reject", status: "skipped_unsafe_symlink", detail: `${rules.label} contains a symbolic link loop` };
    }
    return { kind: "reject", status: "error", detail: `could not resolve ${rules.label}` };
  }
  if (rules.realRoots !== undefined && !isContainedInAny(rules.realRoots, real, rules.platform)) {
    return { kind: "reject", status: "skipped_unsafe_symlink", detail: `${rules.label} resolves outside allowed roots` };
  }
  return { kind: "dir", path: real };
}

type VerifiedAncestorResult =
  | { readonly kind: "dir"; readonly path: string }
  | { readonly kind: "reject"; readonly status: SkillTargetStatus; readonly detail: string };

function resolveMissingSkillsAncestor(
  targetDir: string,
  allowedRoots: readonly string[],
  platform: NodeJS.Platform,
  pathApi: PathApi,
): VerifiedAncestorResult {
  const missingSegments: string[] = [];
  let current = pathApi.resolve(targetDir);
  for (;;) {
    const parent = pathApi.dirname(current);
    if (parent === current) {
      return { kind: "reject", status: "skipped_unsafe_symlink", detail: "skills directory lies outside allowed roots" };
    }
    missingSegments.unshift(pathApi.basename(current));
    current = parent;
    const ancestorRes = resolveVerifiedDir(current, {
      platform,
      symlinkRoots: allowedRoots,
      realRoots: allowedRoots,
      label: "skills parent",
    });
    if (ancestorRes.kind === "missing") {
      continue;
    }
    if (ancestorRes.kind === "reject") {
      return ancestorRes;
    }
    return { kind: "dir", path: pathApi.join(ancestorRes.path, ...missingSegments) };
  }
}

type ResolvedTargetDir =
  | { readonly kind: "skip" }
  | { readonly kind: "ready"; readonly canonicalSkillsDir: string }
  | { readonly kind: "result"; readonly result: SkillTargetResult };

function resolveCandidateSkillsDir(
  candidate: SkillTargetCandidate,
  realHome: string,
  platform: NodeJS.Platform,
  pathApi: PathApi,
): ResolvedTargetDir {
  const agents = [candidate.agent];
  try {
    let detectSymlinkRoots: readonly string[] = [realHome];
    let detectRealRoots: readonly string[] | undefined = candidate.fromEnv ? undefined : [realHome];
    if (candidate.envRoot !== undefined) {
      const envRootRes = resolveVerifiedDir(candidate.envRoot, {
        platform,
        symlinkRoots: [realHome],
        label: "environment root",
      });
      if (envRootRes.kind === "missing") {
        return { kind: "skip" };
      }
      if (envRootRes.kind === "reject") {
        return { kind: "result", result: makeResult(agents, candidate.skillsDir, envRootRes.status, pathApi, envRootRes.detail) };
      }
      detectSymlinkRoots = [realHome, envRootRes.path];
      detectRealRoots = [realHome, envRootRes.path];
    }

    const rootRes = resolveVerifiedDir(candidate.detectRoot, {
      platform,
      symlinkRoots: detectSymlinkRoots,
      ...(detectRealRoots === undefined ? {} : { realRoots: detectRealRoots }),
      label: "detect root",
    });
    if (rootRes.kind === "missing") {
      return { kind: "skip" };
    }
    if (rootRes.kind === "reject") {
      return { kind: "result", result: makeResult(agents, candidate.skillsDir, rootRes.status, pathApi, rootRes.detail) };
    }

    const canonicalRoot = rootRes.path;
    const sameDir =
      canonicalKey(pathApi.resolve(candidate.skillsDir), platform) ===
      canonicalKey(pathApi.resolve(candidate.detectRoot), platform);
    if (sameDir) {
      return { kind: "ready", canonicalSkillsDir: canonicalRoot };
    }

    const relSkills = pathApi.relative(pathApi.resolve(candidate.detectRoot), pathApi.resolve(candidate.skillsDir));
    const underRoot =
      relSkills !== "" && relSkills !== ".." && !relSkills.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relSkills);
    const allowedRoots = [realHome, canonicalRoot];

    let effectiveSkillsDir = candidate.skillsDir;
    if (underRoot) {
      const segments = relSkills.split(pathApi.sep).filter((segment) => segment.length > 0);
      let walkDir = canonicalRoot;
      let unresolvedStart = segments.length - 1;
      for (let i = 0; i < segments.length - 1; i++) {
        const segment = segments[i];
        if (segment === undefined) {
          continue;
        }
        const nextDir = pathApi.join(walkDir, segment);
        const segRes = resolveVerifiedDir(nextDir, {
          platform,
          symlinkRoots: allowedRoots,
          realRoots: allowedRoots,
          label: "skills parent",
        });
        if (segRes.kind === "missing") {
          unresolvedStart = i;
          break;
        }
        if (segRes.kind === "reject") {
          return { kind: "result", result: makeResult(agents, candidate.skillsDir, segRes.status, pathApi, segRes.detail) };
        }
        walkDir = segRes.path;
      }
      effectiveSkillsDir = pathApi.join(walkDir, ...segments.slice(unresolvedStart));
    }

    const skillsRes = resolveVerifiedDir(effectiveSkillsDir, {
      platform,
      symlinkRoots: allowedRoots,
      realRoots: allowedRoots,
      label: "skills directory",
    });
    if (skillsRes.kind === "reject") {
      return { kind: "result", result: makeResult(agents, candidate.skillsDir, skillsRes.status, pathApi, skillsRes.detail) };
    }
    if (skillsRes.kind === "dir") {
      return { kind: "ready", canonicalSkillsDir: skillsRes.path };
    }
    if (!underRoot) {
      const ancestorRes = resolveMissingSkillsAncestor(effectiveSkillsDir, allowedRoots, platform, pathApi);
      if (ancestorRes.kind === "reject") {
        return { kind: "result", result: makeResult(agents, candidate.skillsDir, ancestorRes.status, pathApi, ancestorRes.detail) };
      }
      return { kind: "ready", canonicalSkillsDir: ancestorRes.path };
    }
    return { kind: "ready", canonicalSkillsDir: effectiveSkillsDir };
  } catch (err) {
    return { kind: "result", result: makeResult(agents, candidate.skillsDir, "error", pathApi, errorMessage(err)) };
  }
}

function resolveExplicitSkillsDir(
  rawDir: string,
  platform: NodeJS.Platform,
  pathApi: PathApi,
): { readonly kind: "ready"; readonly canonicalSkillsDir: string } | { readonly kind: "result"; readonly result: SkillTargetResult } {
  const agents = ["explicit"];
  const trimmed = rawDir.trim();
  if (trimmed === "") {
    return { kind: "result", result: makeResult(agents, rawDir, "error", pathApi, "explicit skills directory path is empty", rawDir) };
  }
  if (ASCII_CONTROL_RE.test(rawDir)) {
    return {
      kind: "result",
      result: makeResult(agents, rawDir, "error", pathApi, "explicit skills directory contains control characters", rawDir),
    };
  }
  if (trimmed.split(/[\\/]/).includes("..")) {
    return {
      kind: "result",
      result: makeResult(agents, rawDir, "error", pathApi, "explicit skills directory must not contain '..' segments", rawDir),
    };
  }

  try {
    const resolvedDir = pathApi.resolve(trimmed);
    const dirRes = resolveVerifiedDir(resolvedDir, { platform, label: "explicit skills directory" });
    if (dirRes.kind === "dir") {
      return { kind: "ready", canonicalSkillsDir: dirRes.path };
    }
    if (dirRes.kind === "reject") {
      return { kind: "result", result: makeResult(agents, resolvedDir, dirRes.status, pathApi, dirRes.detail) };
    }

    const parentRes = resolveVerifiedDir(pathApi.dirname(resolvedDir), { platform, label: "explicit skills parent directory" });
    if (parentRes.kind === "missing") {
      return {
        kind: "result",
        result: makeResult(agents, resolvedDir, "error", pathApi, "parent directory does not exist for explicit skills directory"),
      };
    }
    if (parentRes.kind === "reject") {
      return { kind: "result", result: makeResult(agents, resolvedDir, parentRes.status, pathApi, parentRes.detail) };
    }
    return { kind: "ready", canonicalSkillsDir: pathApi.join(parentRes.path, pathApi.basename(resolvedDir)) };
  } catch (err) {
    return { kind: "result", result: makeResult(agents, rawDir, "error", pathApi, errorMessage(err)) };
  }
}

function inspectDirNoSymlink(
  dirPath: string,
  symlinkStatus: "skipped_symlink" | "skipped_unsafe_symlink",
  label: string,
): { readonly ok: true; readonly exists: boolean } | { readonly ok: false; readonly status: SkillTargetStatus; readonly detail: string } {
  const stat = tryLstat(dirPath);
  if (stat === undefined) {
    return { ok: true, exists: false };
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, status: symlinkStatus, detail: `refusing symbolic link ${label}` };
  }
  if (!stat.isDirectory()) {
    return { ok: false, status: "skipped_not_directory", detail: `${label} exists and is not a directory` };
  }
  return { ok: true, exists: true };
}

function syncOneTarget(
  agents: readonly string[],
  canonicalSkillsDir: string,
  source: BundledSkill,
  dryRun: boolean,
  pathApi: PathApi,
): SkillTargetResult {
  const skillDir = pathApi.join(canonicalSkillsDir, SKILL_DIR_NAME);
  const targetPath = pathApi.join(skillDir, SKILL_FILENAME);
  try {
    const skillsCheck = inspectDirNoSymlink(canonicalSkillsDir, "skipped_unsafe_symlink", "skills directory");
    if (!skillsCheck.ok) {
      return makeResult(agents, canonicalSkillsDir, skillsCheck.status, pathApi, skillsCheck.detail, targetPath);
    }

    const leafDirCheck = skillsCheck.exists
      ? inspectDirNoSymlink(skillDir, "skipped_symlink", "directory")
      : { ok: true as const, exists: false };
    if (!leafDirCheck.ok) {
      return makeResult(agents, canonicalSkillsDir, leafDirCheck.status, pathApi, leafDirCheck.detail, targetPath);
    }

    let existed = false;
    const existingTargetStat: Stats | undefined = leafDirCheck.exists ? tryLstat(targetPath) : undefined;
    if (existingTargetStat !== undefined) {
      const existingRead = readBoundedRegularFile(targetPath, source.bytes.length);
      if (existingRead.kind === "symlink") {
        return makeResult(agents, canonicalSkillsDir, "skipped_symlink", pathApi, "refusing symbolic link file", targetPath);
      }
      if (existingRead.kind === "not_file") {
        return makeResult(
          agents,
          canonicalSkillsDir,
          "skipped_not_file",
          pathApi,
          "skill path exists and is not a regular file",
          targetPath,
        );
      }
      if (existingRead.kind === "ok" && existingRead.bytes.equals(source.bytes)) {
        return makeResult(agents, canonicalSkillsDir, "unchanged", pathApi, undefined, targetPath);
      }
      existed = existingRead.kind !== "missing";
    }

    if (dryRun) {
      return makeResult(agents, canonicalSkillsDir, existed ? "would_update" : "would_create", pathApi, undefined, targetPath);
    }

    mkdirSync(canonicalSkillsDir, { recursive: true, mode: 0o755 });
    const skillsAfter = inspectDirNoSymlink(canonicalSkillsDir, "skipped_unsafe_symlink", "skills directory");
    if (!skillsAfter.ok || !skillsAfter.exists) {
      return makeResult(
        agents,
        canonicalSkillsDir,
        skillsAfter.ok ? "error" : skillsAfter.status,
        pathApi,
        skillsAfter.ok ? "skills directory disappeared after creation" : skillsAfter.detail,
        targetPath,
      );
    }

    mkdirSync(skillDir, { recursive: true, mode: 0o755 });
    const leafAfter = inspectDirNoSymlink(skillDir, "skipped_symlink", "directory");
    if (!leafAfter.ok || !leafAfter.exists) {
      return makeResult(
        agents,
        canonicalSkillsDir,
        leafAfter.ok ? "error" : leafAfter.status,
        pathApi,
        leafAfter.ok ? "skill directory disappeared after creation" : leafAfter.detail,
        targetPath,
      );
    }

    const targetBeforeWrite = tryLstat(targetPath);
    if (targetBeforeWrite?.isSymbolicLink() === true) {
      return makeResult(agents, canonicalSkillsDir, "skipped_symlink", pathApi, "refusing symbolic link file", targetPath);
    }
    if (targetBeforeWrite !== undefined && !targetBeforeWrite.isFile()) {
      return makeResult(agents, canonicalSkillsDir, "skipped_not_file", pathApi, "skill path is not a regular file", targetPath);
    }

    writeFileAtomic(targetPath, source.content, {
      fileMode: 0o644,
      dirMode: 0o755,
      refuseSymlink: true,
      label: "agent skill",
    });
    return makeResult(agents, canonicalSkillsDir, existed ? "updated" : "created", pathApi, undefined, targetPath);
  } catch (err) {
    return makeResult(agents, canonicalSkillsDir, "error", pathApi, errorMessage(err), targetPath);
  }
}

/**
 * Safely synchronizes the bundled `evalctl` skill file into detected global agent skill roots
 * (or caller-supplied `explicitDirs`). Never throws on per-target filesystem failures.
 */
export function syncGlobalSkills(options: SyncGlobalSkillsOptions): SkillSyncReport {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const dryRun = options.dryRun === true;
  const pathApi = platform === "win32" ? win32Path : posixPath;

  const bundled = readBundledSkill(options.packageDirectory);
  if (!bundled.ok) {
    return {
      ok: false,
      version: options.version,
      sourcePath: resolveBundledSkillPath(options.packageDirectory),
      dryRun,
      skippedReason: bundled.reason,
      results: [],
    };
  }

  const plan: PlanEntry[] = [];
  const targetsByKey = new Map<string, PlannedTarget>();

  if (options.explicitDirs !== undefined && options.explicitDirs.length > 0) {
    for (const rawDir of options.explicitDirs) {
      const resolved = resolveExplicitSkillsDir(rawDir, platform, pathApi);
      if (resolved.kind === "ready") {
        addPlannedTarget(plan, targetsByKey, "explicit", resolved.canonicalSkillsDir, platform);
      } else {
        plan.push({ kind: "result", result: resolved.result });
      }
    }
  } else {
    const homeDirectory = options.homeDirectory ?? tryHomedir();
    const realHome = homeDirectory === undefined ? undefined : tryRealpath(homeDirectory);
    if (homeDirectory === undefined || realHome === undefined || !isExistingDirectory(realHome)) {
      return {
        ok: true,
        version: options.version,
        sourcePath: bundled.path,
        sha256: bundled.sha256,
        dryRun,
        skippedReason: "home directory unavailable",
        results: [],
      };
    }

    const candidates = options.candidates ?? discoverSkillTargets({ homeDirectory, env, platform });
    for (const candidate of candidates) {
      const resolved = resolveCandidateSkillsDir(candidate, realHome, platform, pathApi);
      if (resolved.kind === "ready") {
        addPlannedTarget(plan, targetsByKey, candidate.agent, resolved.canonicalSkillsDir, platform);
      } else if (resolved.kind === "result") {
        plan.push({ kind: "result", result: resolved.result });
      }
    }
  }

  const results: SkillTargetResult[] = [];
  for (const entry of plan) {
    if (entry.kind === "result") {
      results.push(entry.result);
    } else {
      results.push(syncOneTarget(entry.agents, entry.skillsDir, bundled, dryRun, pathApi));
    }
  }

  return {
    ok: results.every((item) => item.status !== "error"),
    version: options.version,
    sourcePath: bundled.path,
    sha256: bundled.sha256,
    dryRun,
    results,
  };
}

/** Resolves the private per-user directory for persisted skill sync state (ignores `EVALCTL_CONFIG`). */
export function resolveSkillSyncStateDir(
  context: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; home?: string } = {},
): string {
  return resolveUpdateStateDir(context);
}

/** Resolves `skill-sync-state.json` inside `stateDir`. */
export function resolveSkillSyncStatePath(stateDir: string): string {
  return join(stateDir, SKILL_SYNC_STATE_FILENAME);
}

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

function ownNonEmptyString(obj: Readonly<JsonObject>, key: string): string | undefined {
  if (!Object.hasOwn(obj, key)) {
    return undefined;
  }
  const value = obj[key];
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/** Reads and validates persisted skill sync state, returning `undefined` on missing, corrupt, or unsafe paths. */
export function readSkillSyncState(statePath: string): SkillSyncState | undefined {
  try {
    if (findSymlinkUpToNearestExisting(dirname(statePath)) !== undefined) {
      return undefined;
    }
    const read = readBoundedRegularFile(statePath, MAX_SKILL_SYNC_STATE_BYTES);
    if (read.kind !== "ok" || read.bytes.length === 0) {
      return undefined;
    }
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
    if (raw.trim() === "") {
      return undefined;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!isObject(parsed) || !Object.hasOwn(parsed, "version") || parsed["version"] !== 1) {
      return undefined;
    }
    const packageVersion = ownNonEmptyString(parsed, "packageVersion");
    const sha256 = ownNonEmptyString(parsed, "sha256");
    const syncedAt = ownNonEmptyString(parsed, "syncedAt");
    if (packageVersion === undefined || sha256 === undefined || !SHA256_HEX_RE.test(sha256) || syncedAt === undefined) {
      return undefined;
    }
    return {
      version: 1,
      packageVersion,
      sha256: sha256.toLowerCase(),
      syncedAt,
    };
  } catch {
    return undefined;
  }
}

/** Writes `state` atomically with strict 0600/0700 permissions after refusing symlinked directories or files. */
export function writeSkillSyncState(statePath: string, state: SkillSyncState): void {
  const stateDir = dirname(statePath);
  const dirCheck = inspectStateDirWritable(stateDir);
  if (!dirCheck.ok) {
    throw new Error(dirCheck.reason ?? `Refusing to write skill sync state in ${stateDir}`);
  }
  if (tryLstat(statePath)?.isSymbolicLink() === true) {
    throw new Error(`Refusing symbolic link state file: ${statePath}`);
  }
  writeFileAtomic(statePath, `${JSON.stringify(state, null, 2)}\n`, {
    fileMode: 0o600,
    dirMode: 0o700,
    refuseSymlink: true,
    label: "skill sync state",
  });
}
