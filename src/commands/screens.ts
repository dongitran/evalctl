import { basename, resolve } from "node:path";
import type { CommandContext, CommandSpec } from "../context.js";
import { CliError, EXIT_OK, EXIT_VALIDATION } from "../errors.js";
import { readUtf8File } from "../fsutil.js";
import { displayText, emitJson, errOut, formatTable, out, outRaw, printValidationIssues } from "../output.js";
import { asArray, isObject, stringList } from "../util.js";
import { authoringBody, confirmAction, isScreenName, MAX_SCREEN_BYTES, yes } from "./common.js";

const SCREENS = "/api/screens";
const SCREEN_MAX_CHARS = 60_000;

function screenName(value: unknown): string {
  if (!isScreenName(value)) {
    throw new CliError(`Invalid screen filename ${JSON.stringify(value)}. Use 1–64 lowercase letters, digits or hyphens followed by .txt.`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  return value;
}

function screenPath(name: string): string {
  return `${SCREENS}/${encodeURIComponent(name)}`;
}

async function list(ctx: CommandContext): Promise<number> {
  const { body } = await ctx.client().request("GET", SCREENS);
  if (ctx.global.json) {
    emitJson(body);
  } else {
    const rows = asArray(body["screens"]).filter(isObject).map((screen) => [
      screen["name"], screen["origin"], screen["current_rev"], screen["size_bytes"],
      stringList(screen["used_by"]).join(","), displayText(screen["sha256"]).slice(0, 12),
    ]);
    out(rows.length === 0 ? "No screens found." : formatTable(["NAME", "ORIGIN", "REV", "BYTES", "USED_BY", "SHA256"], rows));
  }
  return EXIT_OK;
}

async function show(ctx: CommandContext): Promise<number> {
  const name = screenName(ctx.positionals[0]);
  const { body } = await ctx.client().request("GET", screenPath(name));
  if (ctx.global.json) {
    emitJson(body);
  } else {
    const usedBy = stringList(body["used_by"]);
    const content = body["content"];
    if (typeof content !== "string") {
      throw new CliError(`The server response is missing content for screen '${name}'.`);
    }
    out(`Screen ${name} (${displayText(body["origin"])}, ${displayText(body["size_bytes"])} bytes, sha256=${displayText(body["sha256"])})`);
    if (usedBy.length > 0) {
      out(`Used by ${displayText(usedBy.join(", "))}`);
    }
    printValidationIssues(body);
    out();
    outRaw(content.endsWith("\n") ? content : content + "\n");
  }
  return EXIT_OK;
}

async function upload(ctx: CommandContext): Promise<number> {
  const path = resolve(ctx.io.cwd, ctx.positionals[0] ?? "");
  // The server's rule is about the screen's name, not the local file's: `--name notes.txt /tmp/capture.log` is fine.
  const name = screenName(ctx.opt("name") ?? basename(path));
  const content = readUtf8File(path, MAX_SCREEN_BYTES);
  if (content.trim() === "" || Array.from(content).length > SCREEN_MAX_CHARS) {
    throw new CliError(`A screen must contain text and be at most ${SCREEN_MAX_CHARS} characters.`, { exitCode: EXIT_VALIDATION });
  }
  // eslint-disable-next-line no-control-regex -- permit only the layout controls accepted by the server
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(content)) {
    throw new CliError("The screen contains disallowed control characters.", { exitCode: EXIT_VALIDATION });
  }

  if (ctx.global.dryRun) {
    const size = Buffer.byteLength(content, "utf8");
    if (ctx.global.json) {
      emitJson({ dry_run: true, name, size_bytes: size });
    } else {
      out(`Dry run: would upload screen '${name}' (${size} bytes).`);
    }
    return EXIT_OK;
  }
  const { status, body } = await ctx.client().request("PUT", screenPath(name), {
    jsonBody: authoringBody({ content }), allowStatuses: [422],
  });
  if (ctx.global.json) {
    emitJson(body);
  } else {
    printValidationIssues(body);
    if (status === 422) {
      if (body["message"]) {
        errOut(displayText(body["message"]));
      }
    } else {
      const sha = displayText(body["sha256"]).slice(0, 12);
      out(`Uploaded ${name} (rev ${displayText(body["current_rev"])}, ${displayText(body["size_bytes"])} bytes, sha256=${sha})`);
    }
  }
  return status === 422 ? EXIT_VALIDATION : EXIT_OK;
}

async function remove(ctx: CommandContext): Promise<number> {
  const name = screenName(ctx.positionals[0]);
  if (ctx.global.dryRun) {
    if (ctx.global.json) {
      emitJson({ dry_run: true, name });
    } else {
      out(`Dry run: would delete screen '${name}'.`);
    }
    return EXIT_OK;
  }
  await confirmAction(ctx, `Delete server screen '${name}'? [y/N]: `, `Aborted delete for screen ${name}.`);
  const { body } = await ctx.client().request("DELETE", screenPath(name));
  if (ctx.global.json) {
    emitJson(body);
  } else {
    out(`Deleted screen ${displayText(body["deleted"])}.`);
  }
  return EXIT_OK;
}

export const screenCommands: CommandSpec = {
  name: "screen",
  summary: "Manage screen captures",
  usage: "screen <list|show|upload|delete>",
  subcommands: [
    { name: "list", summary: "List Git and server screens", usage: "screen list", handler: list },
    { name: "show", summary: "Show a screen's content", usage: "screen show <name>", positionals: { min: 1, max: 1 }, handler: show },
    {
      name: "upload",
      summary: "Upload or update a server screen",
      usage: "screen upload [--name NAME] <file>",
      positionals: { min: 1, max: 1 },
      options: { name: { type: "string", placeholder: "NAME", description: "Target screen file name" } },
      handler: upload,
    },
    {
      name: "delete", summary: "Delete an unused server screen", usage: "screen delete [--yes] <name>",
      positionals: { min: 1, max: 1 }, options: { yes }, handler: remove,
    },
  ],
};
