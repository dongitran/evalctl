import { dirname, posix as posixPath, resolve, win32 as win32Path } from "node:path";
import { fileURLToPath } from "node:url";
import type { CommandContext, CommandSpec } from "../context.js";
import { CliError, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../errors.js";
import { displayText, emitJson, errOut, out } from "../output.js";
import { inspectStateDirWritable } from "../self-update/state.js";
import {
  resolveSkillSyncStateDir,
  resolveSkillSyncStatePath,
  syncGlobalSkills,
  writeSkillSyncState,
  type SkillTargetResult,
} from "../skills/sync.js";
import { utcNowIso } from "../util.js";
import { VERSION } from "../version.js";

// eslint-disable-next-line no-control-regex -- rejecting ASCII control characters in --dir paths
const ASCII_CONTROL_RE = /[\u0000-\u001f\u007f]/;

interface SkillSyncSummary {
  created: number;
  updated: number;
  unchanged: number;
  would_create: number;
  would_update: number;
  skipped: number;
  errors: number;
}

function defaultPackageDirectory(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function validateExplicitDirs(dirs: readonly string[]): void {
  for (const rawDir of dirs) {
    if (ASCII_CONTROL_RE.test(rawDir)) {
      throw new CliError("Invalid --dir path: path must not contain control characters", {
        exitCode: EXIT_VALIDATION,
      });
    }
    const trimmed = rawDir.trim();
    if (trimmed === "") {
      throw new CliError("Invalid --dir path: path must not be empty", {
        exitCode: EXIT_VALIDATION,
      });
    }
    if (trimmed.split(/[\\/]/).includes("..")) {
      throw new CliError(`Invalid --dir path: '${displayText(trimmed)}' must not contain '..' segments`, {
        exitCode: EXIT_VALIDATION,
      });
    }
  }
}

function summarizeResults(results: readonly SkillTargetResult[]): SkillSyncSummary {
  const summary: SkillSyncSummary = {
    created: 0,
    updated: 0,
    unchanged: 0,
    would_create: 0,
    would_update: 0,
    skipped: 0,
    errors: 0,
  };
  for (const item of results) {
    switch (item.status) {
      case "created":
        summary.created += 1;
        break;
      case "updated":
        summary.updated += 1;
        break;
      case "unchanged":
        summary.unchanged += 1;
        break;
      case "would_create":
        summary.would_create += 1;
        break;
      case "would_update":
        summary.would_update += 1;
        break;
      case "skipped_symlink":
      case "skipped_unsafe_symlink":
      case "skipped_not_directory":
      case "skipped_not_file":
        summary.skipped += 1;
        break;
      case "error":
        summary.errors += 1;
        break;
    }
  }
  return summary;
}

function formatSummaryLine(summary: SkillSyncSummary, version: string, dryRun: boolean): string {
  const parts: string[] = [];
  if (dryRun) {
    if (summary.would_create > 0) {
      parts.push(`${summary.would_create} would create`);
    }
    if (summary.would_update > 0) {
      parts.push(`${summary.would_update} would update`);
    }
  } else {
    if (summary.created > 0) {
      parts.push(`${summary.created} created`);
    }
    if (summary.updated > 0) {
      parts.push(`${summary.updated} updated`);
    }
  }
  if (summary.unchanged > 0) {
    parts.push(`${summary.unchanged} unchanged`);
  }
  if (summary.skipped > 0) {
    parts.push(`${summary.skipped} skipped`);
  }
  if (summary.errors > 0) {
    parts.push(`${summary.errors} ${summary.errors === 1 ? "error" : "errors"}`);
  }
  const prefix = dryRun ? "Dry run summary" : "Synced skill";
  return `${prefix} (${displayText(version)}): ${parts.join(", ")}.`;
}

function cmdSkillSync(ctx: CommandContext): Promise<number> {
  const explicitDirs = ctx.optList("dir");
  validateExplicitDirs(explicitDirs);
  const pathApi = ctx.io.platform === "win32" ? win32Path : posixPath;
  const resolvedExplicitDirs = explicitDirs.map((rawDir) => {
    const trimmed = rawDir.trim();
    return pathApi.isAbsolute(trimmed) ? trimmed : pathApi.resolve(ctx.io.cwd, trimmed);
  });

  const packageDirectory = ctx.io.skillSync?.packageDirectory ?? defaultPackageDirectory();
  const version = ctx.io.skillSync?.currentVersion ?? VERSION;
  const syncImpl = ctx.io.skillSync?.syncImpl ?? syncGlobalSkills;

  const report = syncImpl({
    packageDirectory,
    version,
    dryRun: ctx.global.dryRun,
    env: ctx.io.env,
    platform: ctx.io.platform,
    ...(ctx.io.skillSync?.homeDirectory === undefined ? {} : { homeDirectory: ctx.io.skillSync.homeDirectory }),
    ...(resolvedExplicitDirs.length > 0 ? { explicitDirs: resolvedExplicitDirs } : {}),
  });

  const summary = summarizeResults(report.results);

  if (
    !ctx.global.dryRun &&
    explicitDirs.length === 0 &&
    report.ok &&
    report.sha256 !== undefined &&
    report.skippedReason === undefined &&
    summary.errors === 0
  ) {
    try {
      const stateDir =
        ctx.io.skillSync?.stateDir ??
        resolveSkillSyncStateDir({
          env: ctx.io.env,
          platform: ctx.io.platform,
          ...(ctx.io.skillSync?.homeDirectory === undefined ? {} : { home: ctx.io.skillSync.homeDirectory }),
        });
      const inspectStateDir = ctx.io.skillSync?.inspectStateDir ?? inspectStateDirWritable;
      if (inspectStateDir(stateDir).ok) {
        const now = ctx.io.skillSync?.now ?? (() => new Date());
        writeSkillSyncState(resolveSkillSyncStatePath(stateDir), {
          version: 1,
          packageVersion: version,
          sha256: report.sha256,
          syncedAt: utcNowIso(now()),
        });
      }
    } catch {
      // State cache persistence is best-effort for manual skill sync.
    }
  }

  const ok = report.ok && summary.errors === 0;
  const exitCode = ok ? EXIT_OK : EXIT_RUNTIME;

  if (ctx.global.json) {
    emitJson({
      ok,
      version: report.version,
      source_path: report.sourcePath,
      ...(report.sha256 === undefined ? {} : { sha256: report.sha256 }),
      dry_run: report.dryRun,
      ...(report.skippedReason === undefined ? {} : { skipped_reason: report.skippedReason }),
      summary,
      results: report.results.map((item) => ({
        skills_dir: item.skillsDir,
        agents: item.agents,
        path: item.targetPath,
        status: item.status,
        ...(item.detail === undefined ? {} : { reason: item.detail }),
      })),
    });
  } else if (!report.ok && report.skippedReason !== undefined) {
    errOut(`Skill sync failed: ${displayText(report.skippedReason)}`);
  } else if (report.skippedReason !== undefined) {
    out(`Skill sync skipped: ${displayText(report.skippedReason)}. Use --dir PATH to target a specific directory.`);
  } else if (report.results.length === 0) {
    out("No existing global agent directories detected.");
    out("Only existing global agent directories are synced automatically. Use --dir PATH to sync to a specific directory.");
  } else {
    for (const item of report.results) {
      const agentsLabel = item.agents.length > 0 ? ` [${item.agents.map(displayText).join(", ")}]` : "";
      const detailSuffix = item.detail === undefined ? "" : ` (${displayText(item.detail)})`;
      out(`${displayText(item.status)}: ${displayText(item.targetPath)}${agentsLabel}${detailSuffix}`);
    }
    out(formatSummaryLine(summary, report.version, report.dryRun));
  }

  return Promise.resolve(exitCode);
}

const syncSubcommand: CommandSpec = {
  name: "sync",
  summary: "Sync the bundled SKILL.md into detected global agent directories",
  usage: "skill sync [--dir PATH]",
  options: {
    dir: {
      type: "string",
      placeholder: "PATH",
      multiple: true,
      description: "Target skills directory (repeatable; skips global auto-detection)",
    },
  },
  positionals: { min: 0, max: 0 },
  handler: cmdSkillSync,
};

export const skillCommand: CommandSpec = {
  name: "skill",
  summary: "Manage bundled agent skill synchronization",
  usage: "skill <subcommand>",
  subcommands: [syncSubcommand],
};
