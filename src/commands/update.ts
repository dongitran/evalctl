import type { CommandContext, CommandSpec } from "../context.js";
import { EXIT_OK, EXIT_RUNTIME } from "../errors.js";
import { displayText, emitJson, out } from "../output.js";
import { SELF_UPDATE_COMMAND } from "../self-update/policy.js";
import {
  inspectSelfUpdate,
  runSelfUpdate,
  type SelfUpdateOutcome,
  type SelfUpdateRuntime,
  type SelfUpdateStatus,
} from "../self-update/run.js";

function formatOutcomeSummary(outcome: SelfUpdateOutcome, status: SelfUpdateStatus): string {
  switch (outcome.kind) {
    case "current":
      return `up to date (${status.installed})`;
    case "updated":
    case "reexecuted":
      return `updated ${outcome.from} -> ${outcome.to}`;
    case "notified":
      return `update available (${status.installed} -> ${outcome.latest}; ${outcome.reason})`;
    case "skipped":
      return `skipped (${outcome.reason})`;
    case "failed":
      return outcome.latest !== ""
        ? `failed updating to ${outcome.latest} (${outcome.reason})`
        : `failed (${outcome.reason})`;
  }
}

async function cmdSelfUpdate(ctx: CommandContext): Promise<number> {
  const checkOnly = ctx.flag("check") || ctx.global.dryRun;
  const runtimeOverrides: Partial<SelfUpdateRuntime> = {
    env: ctx.io.env,
    platform: ctx.io.platform,
    ...ctx.io.selfUpdate,
  };
  const { status, latestResult } = await inspectSelfUpdate({ manual: true }, runtimeOverrides);

  let outcome: SelfUpdateOutcome;
  const checkFailure = status.registryError ?? status.checkError;
  if (checkFailure !== undefined) {
    outcome = { kind: "failed", latest: "", reason: checkFailure };
  } else if (!status.updateAvailable) {
    outcome = { kind: "current", latest: status.latest ?? status.installed };
  } else if (checkOnly) {
    outcome = {
      kind: "notified",
      latest: status.latest ?? status.installed,
      reason: ctx.flag("check") ? "check only" : "dry run",
    };
  } else if (status.policy.policy === "off") {
    outcome = { kind: "skipped", reason: status.policy.reason };
  } else if (status.policy.policy === "notify") {
    outcome = {
      kind: "notified",
      latest: status.latest ?? status.installed,
      reason: status.policy.reason,
    };
  } else {
    outcome = await runSelfUpdate(
      {
        commandPath: SELF_UPDATE_COMMAND,
        manual: true,
        reexec: false,
        ...(latestResult === undefined ? {} : { prefetchedLatest: latestResult }),
        silent: ctx.global.json,
      },
      runtimeOverrides,
    );
  }

  const exitCode =
    status.registryError !== undefined || status.checkError !== undefined || outcome.kind === "failed"
      ? EXIT_RUNTIME
      : EXIT_OK;

  if (ctx.global.json) {
    emitJson({
      ok: exitCode === EXIT_OK,
      package: status.packageName,
      installed: status.installed,
      latest: status.latest ?? null,
      update_available: status.updateAvailable,
      check_only: checkOnly,
      ...(ctx.global.dryRun ? { dry_run: true } : {}),
      policy: status.policy,
      install: {
        kind: status.location.kind,
        package_directory: status.location.packageDirectory ?? null,
        prefix: status.location.prefix ?? null,
        writable: status.location.writable,
        detail: status.location.detail,
      },
      registry: status.registryUrl,
      ...(status.registryError !== undefined ? { registry_error: status.registryError } : {}),
      ...(status.checkError !== undefined ? { check_error: status.checkError } : {}),
      state_path: status.statePath,
      manual_command: status.manualCommand,
      outcome,
    });
  } else {
    out(`Package: ${displayText(status.packageName)}`);
    out(`Installed: ${displayText(status.installed)}`);
    out(
      `Latest: ${
        status.latest !== undefined
          ? displayText(status.latest)
          : status.checkError !== undefined
            ? `unavailable (${displayText(status.checkError)})`
            : "-"
      }`,
    );
    out(`Policy: ${displayText(status.policy.policy)} (${displayText(status.policy.reason)})`);
    out(`Install: ${displayText(status.location.kind)} (${displayText(status.location.detail)})`);
    out(`Writable: ${status.location.writable ? "yes" : "no"}`);
    out(
      `Registry: ${displayText(status.registryUrl)}${
        status.registryError !== undefined ? ` (error: ${displayText(status.registryError)})` : ""
      }`,
    );
    out(`State: ${displayText(status.statePath)}`);
    out(`Result: ${displayText(formatOutcomeSummary(outcome, status))}`);
    if (
      outcome.kind === "notified" ||
      outcome.kind === "failed" ||
      (outcome.kind === "skipped" && status.updateAvailable)
    ) {
      out(`Manual: ${displayText(status.manualCommand)}`);
    }
  }

  return exitCode;
}

export const updateCommand: CommandSpec = {
  name: "self-update",
  summary: "Check for and install a newer evalctl release",
  usage: "self-update [--check]",
  options: {
    check: { type: "boolean", description: "Check for a newer release without installing it" },
  },
  positionals: { min: 0, max: 0 },
  handler: cmdSelfUpdate,
};
