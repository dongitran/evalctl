import type { InstallLocation } from "./install-location.js";

export const ENV_AUTO_UPDATE = "EVALCTL_AUTO_UPDATE";
export const ENV_UPDATE_INTERVAL = "EVALCTL_UPDATE_INTERVAL_MINUTES";
export const ENV_DEBUG = "EVALCTL_DEBUG";
export const REEXEC_MARKER_ENV = "EVALCTL_SELF_UPDATE_REEXEC";
export const SELF_UPDATE_COMMAND = "self-update";
export const DEFAULT_CHECK_INTERVAL_MINUTES = 60;

export const EXCLUDED_AUTO_COMMANDS: ReadonlySet<string> = new Set([
  "self-update",
  "skill sync",
  "login",
  "logout",
  "tokens revoke",
  "tokens revoke-all",
]);

export const CI_ENV_VARS: readonly string[] = [
  "CI",
  "GITHUB_ACTIONS",
  "GITLAB_CI",
  "BUILDKITE",
  "TF_BUILD",
  "JENKINS_URL",
  "CIRCLECI",
];

export type UpdatePolicy = "on" | "notify" | "off";

export interface PolicyDecision {
  readonly policy: UpdatePolicy;
  readonly reason: string;
  readonly explicit: boolean;
}

export interface ResolvePolicyInput {
  readonly env: NodeJS.ProcessEnv;
  readonly location: InstallLocation;
  readonly commandPath?: string;
  readonly dryRun?: boolean;
  readonly manual?: boolean;
}

const FALSY_FLAGS: ReadonlySet<string> = new Set(["", "0", "false", "no", "off"]);

/** Parses `EVALCTL_AUTO_UPDATE` strings into a known `UpdatePolicy` or `undefined`. */
export function parsePolicy(raw: string | undefined): UpdatePolicy | undefined {
  if (raw === undefined) {
    return undefined;
  }
  switch (raw.trim().toLowerCase()) {
    case "on":
    case "1":
    case "true":
    case "yes":
    case "auto":
    case "always":
      return "on";
    case "notify":
    case "check":
      return "notify";
    case "off":
    case "0":
    case "false":
    case "no":
    case "never":
    case "disabled":
      return "off";
    default:
      return undefined;
  }
}

/** Returns `true` when an environment flag is defined and not explicitly falsy (`""`, `"0"`, `"false"`, `"no"`, `"off"`). */
export function isTruthyFlag(raw: string | undefined): boolean {
  if (raw === undefined) {
    return false;
  }
  return !FALSY_FLAGS.has(raw.trim().toLowerCase());
}

/** Resolves the update check interval in milliseconds, defaulting to 60 minutes on missing or invalid input. */
export function resolveCheckIntervalMs(env: NodeJS.ProcessEnv): number {
  const defaultMs = DEFAULT_CHECK_INTERVAL_MINUTES * 60_000;
  const raw = env[ENV_UPDATE_INTERVAL];
  if (raw === undefined || raw.trim() === "") {
    return defaultMs;
  }
  const minutes = Number(raw.trim());
  if (!Number.isFinite(minutes) || minutes < 0) {
    return defaultMs;
  }
  const ms = Math.round(minutes * 60_000);
  if (!Number.isSafeInteger(ms)) {
    return defaultMs;
  }
  return ms === 0 ? 0 : ms;
}

/** Determines the effective self-update policy from environment flags, command context, and install location. */
export function resolveUpdatePolicy(input: ResolvePolicyInput): PolicyDecision {
  const { env, location, commandPath, dryRun, manual = false } = input;
  const explicit = parsePolicy(env[ENV_AUTO_UPDATE]);

  if (!manual && isTruthyFlag(env[REEXEC_MARKER_ENV])) {
    return { policy: "off", reason: "already re-executed after an update", explicit: false };
  }

  if (!manual && dryRun === true) {
    return { policy: "off", reason: "skipped during --dry-run", explicit: false };
  }

  if (!manual && commandPath !== undefined && EXCLUDED_AUTO_COMMANDS.has(commandPath)) {
    return { policy: "off", reason: "excluded command", explicit: false };
  }

  if (!manual && explicit === "off") {
    return { policy: "off", reason: "disabled by EVALCTL_AUTO_UPDATE", explicit: true };
  }

  if (!manual && explicit === undefined) {
    if (isTruthyFlag(env["NO_UPDATE_NOTIFIER"])) {
      return { policy: "off", reason: "disabled by NO_UPDATE_NOTIFIER", explicit: false };
    }
    for (const ciVar of CI_ENV_VARS) {
      if (isTruthyFlag(env[ciVar])) {
        return { policy: "off", reason: `disabled in CI (${ciVar})`, explicit: false };
      }
    }
    if (env["NODE_ENV"] === "test" || isTruthyFlag(env["VITEST"])) {
      return { policy: "off", reason: "disabled in test environment", explicit: false };
    }
  }

  if (location.kind === "local" || location.kind === "npx" || location.kind === "unknown") {
    return { policy: "off", reason: location.detail, explicit: false };
  }

  if (!location.writable) {
    return { policy: "notify", reason: "install directory is not writable by this user", explicit: false };
  }

  if (manual) {
    return { policy: "on", reason: "requested explicitly", explicit: true };
  }

  if (explicit !== undefined) {
    return { policy: explicit, reason: "set by EVALCTL_AUTO_UPDATE", explicit: true };
  }

  return { policy: "on", reason: "default", explicit: false };
}
