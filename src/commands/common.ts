import type { CommandContext, OptionSpec } from "../context.js";
import { CliError, EXIT_RUNTIME, EXIT_VALIDATION } from "../errors.js";
import { WINDOWS_DEVICE_NAME } from "../fsutil.js";
import { confirmPrompt } from "../prompt.js";
import { splitCsvList, type JsonObject } from "../util.js";

export const ack: OptionSpec = {
  type: "string",
  multiple: true,
  placeholder: "CODE",
  description: "Accept a validation warning by the code validate prints for it (repeatable or comma-separated)",
};
export const yes: OptionSpec = { type: "boolean", short: "y", description: "Skip the confirmation prompt" };
export const originChoices = ["git", "server", "all"] as const;
export const statusChoices = ["active", "archived", "all"] as const;
export const MAX_SCENARIO_BYTES = 64 * 1024;
export const MAX_SCREEN_BYTES = 64 * 1024;
export const AUTHORING_BODY_LIMIT = 192 * 1024;

export function acknowledgedWarnings(ctx: CommandContext): JsonObject {
  const codes = splitCsvList(ctx.optList("ack"));
  return codes.length > 0 ? { ack_warnings: codes } : {};
}

/** Path words the server routes on (`/api/scenarios/meta`, `/export`, ...): a scenario with such an ID could never be reached. */
const RESERVED_SCENARIO_IDS: ReadonlySet<string> = new Set(["all", "concurrent", "meta", "export", "validate"]);

export function isReservedScenarioId(value: string): boolean {
  return RESERVED_SCENARIO_IDS.has(value);
}

export function isScenarioId(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{1,40}$/.test(value) && !RESERVED_SCENARIO_IDS.has(value);
}

export function requireScenarioId(value: unknown): string {
  if (typeof value === "string" && isReservedScenarioId(value)) {
    throw new CliError(`'${value}' is a reserved name and cannot be a scenario ID.`, { exitCode: EXIT_VALIDATION });
  }
  if (!isScenarioId(value)) {
    throw new CliError("Use a scenario ID of 2–41 lowercase letters, digits or hyphens starting with a letter.", {
      exitCode: EXIT_VALIDATION,
    });
  }
  return value;
}

export function isScreenName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9-]{0,63}\.txt$/.test(value) && !WINDOWS_DEVICE_NAME.test(value);
}

export function authoringBody(body: JsonObject): JsonObject {
  if (Buffer.byteLength(JSON.stringify(body), "utf8") > AUTHORING_BODY_LIMIT) {
    throw new CliError("The JSON request exceeds the 192 KiB authoring limit.", { exitCode: EXIT_VALIDATION });
  }
  return body;
}

const NEEDS_YES_MESSAGE = "Confirmation requires --yes when stdin is not a terminal.";

/** Without a terminal nobody could answer a prompt, so say that plainly instead of reporting a refusal nobody made. */
export function assertCanConfirm(ctx: CommandContext): void {
  if (!ctx.flag("yes") && ctx.io.stdin.isTTY !== true) {
    throw new CliError(NEEDS_YES_MESSAGE, {
      exitCode: EXIT_RUNTIME,
      payload: { ok: false, error: "confirmation_required", message: NEEDS_YES_MESSAGE },
    });
  }
}

export async function confirmAction(ctx: CommandContext, prompt: string, declined: string): Promise<void> {
  assertCanConfirm(ctx);
  if (!await confirmPrompt(prompt, ctx.flag("yes"), { input: ctx.io.stdin, output: ctx.io.promptOutput })) {
    throw new CliError(declined);
  }
}
