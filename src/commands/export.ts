import type { CommandContext, CommandSpec } from "../context.js";
import { CliError, EXIT_OK, EXIT_VALIDATION } from "../errors.js";
import { checkOutputPath, resolveOutputPath, writeFileAtomic } from "../fsutil.js";
import { displayText, emitJson, out, outRaw } from "../output.js";
import { splitCsvList } from "../util.js";
import { originChoices, requireScenarioId, statusChoices } from "./common.js";

async function exportScenarios(ctx: CommandContext): Promise<number> {
  const rawIds = ctx.optList("ids");
  const ids = splitCsvList(rawIds);
  if (rawIds.length > 0 && ids.length === 0) {
    throw new CliError("--ids requires at least one scenario ID.", { exitCode: EXIT_VALIDATION });
  }
  for (const id of ids) {
    requireScenarioId(id);
  }
  const target = ctx.opt("out");
  const path = target === undefined || target === "-" ? undefined : resolveOutputPath(ctx.io.cwd, target);
  if (path !== undefined) {
    checkOutputPath(path, ctx.io.cwd);
  }
  const { body } = await ctx.client().request("GET", "/api/scenarios/export", {
    query: { origin: ctx.opt("origin") ?? "server", status: ctx.opt("status") ?? "active", ids: ids.join(",") },
  });
  const yaml = body["yaml"];
  if (typeof yaml !== "string") {
    throw new CliError("The server response is missing the exported YAML.");
  }
  if (path === undefined) {
    if (ctx.global.json) {
      emitJson(body);
    } else {
      outRaw(yaml);
    }
    return EXIT_OK;
  }

  const dry = ctx.global.dryRun;
  if (!dry) {
    checkOutputPath(path, ctx.io.cwd);
    writeFileAtomic(path, yaml, { label: "exported YAML", fileMode: 0o644, refuseSymlink: true });
  }
  if (ctx.global.json) {
    emitJson({ ok: true, ...(dry ? { dry_run: true } : {}), count: body["count"], ids: body["ids"], out: path });
  } else {
    const count = displayText(body["count"] ?? 0);
    out(dry ? `Dry run: would export ${count} scenario(s) to ${path}.` : `Exported ${count} scenario(s) to ${path}.`);
  }
  return EXIT_OK;
}

export const exportCommand: CommandSpec = {
  name: "export",
  summary: "Export scenarios as canonical YAML",
  usage: "export [--origin ORIGIN] [--status STATUS] [--ids IDS] [-o PATH]",
  options: {
    origin: { type: "string", placeholder: "ORIGIN", choices: originChoices, default: "server", description: "Where scenarios are managed: git is read-only, server is editable" },
    status: { type: "string", placeholder: "STATUS", choices: statusChoices, default: "active", description: "Only scenarios in this state" },
    ids: { type: "string", multiple: true, placeholder: "IDS", description: "Only these scenario IDs, comma-separated" },
    out: { type: "string", short: "o", placeholder: "PATH", description: "Output file; '-' or leaving it out writes to standard output" },
  },
  handler: exportScenarios,
};
