import { lstatSync, statSync } from "node:fs";
import { posix as posixPath, win32 as win32Path } from "node:path";

export interface SkillTargetCandidate {
  readonly agent: string;
  readonly detectRoot: string;
  readonly skillsDir: string;
  readonly fromEnv: boolean;
  readonly envRoot?: string;
}

export interface DiscoverTargetsOptions {
  readonly homeDirectory: string;
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  /** Checks whether a path exists as a directory (symlink containment is enforced in sync.ts). */
  readonly isDirectory?: (path: string) => boolean;
  /** Checks whether a path exists as a regular file or directory marker (e.g. settings.json). */
  readonly exists?: (path: string) => boolean;
}

export type EnvPathResult =
  | { readonly kind: "unset" }
  | { readonly kind: "invalid" }
  | { readonly kind: "valid"; readonly path: string };

interface ResolvedRoot {
  readonly path: string;
  readonly fromEnv: boolean;
}

interface HomeRelativeSpec {
  readonly agent: string;
  readonly envVar?: string;
  readonly homeSegments: readonly string[];
  readonly skillsSubdir?: string;
}

// eslint-disable-next-line no-control-regex -- rejecting ASCII control characters in environment path overrides
const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_ABSOLUTE_RE = /^(?:[A-Za-z]:[\\/]|[\\/]{2}(?![.?](?:[\\/]|$))[^\\/]+[\\/][^\\/]+)/;

const TIER2_HOME_SPECS: readonly HomeRelativeSpec[] = [
  { agent: "continue", homeSegments: [".continue"] },
  { agent: "kiro", homeSegments: [".kiro"] },
  { agent: "kilocode", homeSegments: [".kilocode"] },
  { agent: "augment", homeSegments: [".augment"] },
  { agent: "factory", homeSegments: [".factory"] },
  { agent: "qwen", homeSegments: [".qwen"] },
  { agent: "trae", homeSegments: [".trae"] },
];

function defaultIsDirectory(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function defaultExists(targetPath: string): boolean {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

/** Reads an environment variable with case-insensitive fallback on Windows. */
export function readEnvCaseAware(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (Object.hasOwn(env, key)) {
    const direct = env[key];
    if (direct !== undefined) {
      return direct;
    }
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

/**
 * Validates an environment-provided directory path for the target platform.
 * Empty or whitespace-only values are treated as unset; control characters, `..` traversal,
 * and relative paths are rejected as invalid so callers skip the override safely.
 */
export function parseAbsoluteEnvPath(raw: string | undefined, platform: NodeJS.Platform): EnvPathResult {
  if (raw === undefined) {
    return { kind: "unset" };
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { kind: "unset" };
  }
  if (ASCII_CONTROL_RE.test(raw)) {
    return { kind: "invalid" };
  }
  if (trimmed.split(/[\\/]/).includes("..")) {
    return { kind: "invalid" };
  }
  const pathApi = platform === "win32" ? win32Path : posixPath;
  if (!pathApi.isAbsolute(trimmed) || (platform === "win32" && !WINDOWS_ABSOLUTE_RE.test(trimmed))) {
    return { kind: "invalid" };
  }
  return { kind: "valid", path: pathApi.resolve(trimmed) };
}

function resolveXdgConfigRoot(
  home: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  pathApi: typeof posixPath,
): ResolvedRoot | undefined {
  const parsed = parseAbsoluteEnvPath(readEnvCaseAware(env, "XDG_CONFIG_HOME", platform), platform);
  if (parsed.kind === "invalid") {
    return undefined;
  }
  if (parsed.kind === "valid") {
    return { path: parsed.path, fromEnv: true };
  }
  return { path: pathApi.join(home, ".config"), fromEnv: false };
}

function resolveEnvOrHomeRoot(
  home: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  pathApi: typeof posixPath,
  envVar: string | undefined,
  homeSegments: readonly string[],
): ResolvedRoot | undefined {
  if (envVar !== undefined) {
    const parsed = parseAbsoluteEnvPath(readEnvCaseAware(env, envVar, platform), platform);
    if (parsed.kind === "invalid") {
      return undefined;
    }
    if (parsed.kind === "valid") {
      return { path: parsed.path, fromEnv: true };
    }
  }
  return { path: pathApi.join(home, ...homeSegments), fromEnv: false };
}

/**
 * Discovers existing global agent skill targets strictly under `homeDirectory` and explicit
 * environment overrides. Never probes cross-OS mount roots and never emits non-existent roots.
 */
export function discoverSkillTargets(options: DiscoverTargetsOptions): SkillTargetCandidate[] {
  const {
    homeDirectory,
    env,
    platform,
    isDirectory = defaultIsDirectory,
    exists = defaultExists,
  } = options;
  const pathApi = platform === "win32" ? win32Path : posixPath;
  const parsedHome = parseAbsoluteEnvPath(homeDirectory, platform);
  if (parsedHome.kind !== "valid") {
    return [];
  }
  const home = parsedHome.path;
  const xdgConfig = resolveXdgConfigRoot(home, env, platform, pathApi);
  const candidates: SkillTargetCandidate[] = [];

  const pushIfDir = (
    agent: string,
    detectRoot: string,
    skillsDir: string,
    fromEnv: boolean,
    envRoot?: string,
  ): void => {
    if (isDirectory(detectRoot)) {
      candidates.push(
        envRoot === undefined
          ? { agent, detectRoot, skillsDir, fromEnv }
          : { agent, detectRoot, skillsDir, fromEnv, envRoot },
      );
    }
  };

  const pushStandard = (spec: HomeRelativeSpec): void => {
    const resolved = resolveEnvOrHomeRoot(home, env, platform, pathApi, spec.envVar, spec.homeSegments);
    if (resolved === undefined) {
      return;
    }
    const skillsDir = spec.skillsSubdir === undefined ? resolved.path : pathApi.join(resolved.path, spec.skillsSubdir);
    pushIfDir(spec.agent, resolved.path, skillsDir, resolved.fromEnv);
  };

  // 1. Universal cross-agent root ($HOME/.agents/skills)
  pushStandard({ agent: "agents", homeSegments: [".agents"], skillsSubdir: "skills" });

  // 2. Primary CLI config root ($CLAUDE_CONFIG_DIR or $HOME/.claude/skills)
  pushStandard({ agent: "claude-code", envVar: "CLAUDE_CONFIG_DIR", homeSegments: [".claude"], skillsSubdir: "skills" });

  // 3-6. Shared .gemini sub-roots (config, cli, ide, legacy global_skills)
  const sharedRoot = pathApi.join(home, ".gemini");
  const unifiedConfigRoot = pathApi.join(sharedRoot, "config");
  const hasUnifiedConfig = isDirectory(unifiedConfigRoot);
  if (hasUnifiedConfig) {
    candidates.push({
      agent: "antigravity-config",
      detectRoot: unifiedConfigRoot,
      skillsDir: pathApi.join(unifiedConfigRoot, "skills"),
      fromEnv: false,
    });
  }

  const cliSubRoot = pathApi.join(sharedRoot, "antigravity-cli");
  const cliSubSkills = pathApi.join(cliSubRoot, "skills");
  if (isDirectory(cliSubRoot) && (isDirectory(cliSubSkills) || !hasUnifiedConfig)) {
    candidates.push({
      agent: "antigravity-cli",
      detectRoot: cliSubRoot,
      skillsDir: cliSubSkills,
      fromEnv: false,
    });
  }

  const ideSubRoot = pathApi.join(sharedRoot, "antigravity");
  pushIfDir("antigravity-ide", ideSubRoot, pathApi.join(ideSubRoot, "skills"), false);

  const ideLegacyRoot = pathApi.join(ideSubRoot, "global_skills");
  pushIfDir("antigravity-ide-legacy", ideLegacyRoot, ideLegacyRoot, false);

  // 7. Standalone .gemini CLI ($GEMINI_CLI_HOME/.gemini or $HOME/.gemini with settings.json or skills/)
  const cliHomeOverride = parseAbsoluteEnvPath(readEnvCaseAware(env, "GEMINI_CLI_HOME", platform), platform);
  if (cliHomeOverride.kind === "valid") {
    const overrideRoot = pathApi.join(cliHomeOverride.path, ".gemini");
    pushIfDir("gemini-cli", overrideRoot, pathApi.join(overrideRoot, "skills"), true, cliHomeOverride.path);
  } else if (cliHomeOverride.kind === "unset") {
    const defaultSkills = pathApi.join(sharedRoot, "skills");
    if (
      isDirectory(sharedRoot) &&
      (exists(pathApi.join(sharedRoot, "settings.json")) || isDirectory(defaultSkills))
    ) {
      candidates.push({
        agent: "gemini-cli",
        detectRoot: sharedRoot,
        skillsDir: defaultSkills,
        fromEnv: false,
      });
    }
  }

  // 8-11. Standard home-relative or env-overridable roots
  pushStandard({ agent: "codex", envVar: "CODEX_HOME", homeSegments: [".codex"], skillsSubdir: "skills" });
  pushStandard({ agent: "cursor", envVar: "CURSOR_CONFIG_DIR", homeSegments: [".cursor"], skillsSubdir: "skills" });
  pushStandard({ agent: "grok", envVar: "GROK_HOME", homeSegments: [".grok"], skillsSubdir: "skills" });
  pushStandard({ agent: "windsurf", homeSegments: [".codeium", "windsurf"], skillsSubdir: "skills" });

  // 12. OpenCode ($OPENCODE_CONFIG_DIR, else $XDG_CONFIG_HOME/opencode and %APPDATA%\opencode on win32)
  const xdgToolOverride = parseAbsoluteEnvPath(readEnvCaseAware(env, "OPENCODE_CONFIG_DIR", platform), platform);
  if (xdgToolOverride.kind === "valid") {
    pushIfDir("opencode", xdgToolOverride.path, pathApi.join(xdgToolOverride.path, "skills"), true);
  } else if (xdgToolOverride.kind === "unset") {
    let xdgRootKey: string | undefined;
    if (xdgConfig !== undefined) {
      const xdgToolRoot = pathApi.join(xdgConfig.path, "opencode");
      xdgRootKey = platform === "win32" ? xdgToolRoot.toLowerCase() : xdgToolRoot;
      pushIfDir(
        "opencode",
        xdgToolRoot,
        pathApi.join(xdgToolRoot, "skills"),
        xdgConfig.fromEnv,
        xdgConfig.fromEnv ? xdgConfig.path : undefined,
      );
    }
    if (platform === "win32") {
      const appData = parseAbsoluteEnvPath(readEnvCaseAware(env, "APPDATA", platform), platform);
      if (appData.kind === "valid") {
        const appDataRoot = pathApi.join(appData.path, "opencode");
        if (appDataRoot.toLowerCase() !== xdgRootKey) {
          pushIfDir("opencode", appDataRoot, pathApi.join(appDataRoot, "skills"), true, appData.path);
        }
      }
    }
  }

  // 13-15. Remaining Tier 1 roots
  pushStandard({ agent: "copilot", envVar: "COPILOT_HOME", homeSegments: [".copilot"], skillsSubdir: "skills" });
  pushStandard({ agent: "cline", homeSegments: [".cline"], skillsSubdir: "skills" });
  pushStandard({ agent: "roo", homeSegments: [".roo"], skillsSubdir: "skills" });

  // 16. Tier 2 verified roots (XDG-backed then home-relative)
  if (xdgConfig !== undefined) {
    const xdgEnvRoot = xdgConfig.fromEnv ? xdgConfig.path : undefined;
    const xdgAgentsRoot = pathApi.join(xdgConfig.path, "agents");
    pushIfDir("amp", xdgAgentsRoot, pathApi.join(xdgAgentsRoot, "skills"), xdgConfig.fromEnv, xdgEnvRoot);

    const xdgGooseRoot = pathApi.join(xdgConfig.path, "goose");
    pushIfDir("goose", xdgGooseRoot, pathApi.join(xdgGooseRoot, "skills"), xdgConfig.fromEnv, xdgEnvRoot);
  }

  for (const spec of TIER2_HOME_SPECS) {
    pushStandard({ ...spec, skillsSubdir: "skills" });
  }

  return candidates;
}
