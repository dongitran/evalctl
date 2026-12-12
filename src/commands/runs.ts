import { randomUUID } from "node:crypto";
import { basename, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ApiClient } from "../client.js";
import type { CommandContext, CommandSpec } from "../context.js";
import { CliError, EXIT_AUTH, EXIT_OK, EXIT_RUN_FAILED, EXIT_RUNTIME, EXIT_VALIDATION } from "../errors.js";
import { readUtf8File } from "../fsutil.js";
import { displayText, emitJson, errOut, formatTable, out, resolveDisplayUrl } from "../output.js";
import { readStdin } from "../prompt.js";
import { evalRequestSettled } from "../state.js";
import { asArray, asObject, isObject, nonEmptyString, oneLine, splitCsvList, stringList, type JsonObject } from "../util.js";
import {
  ack, acknowledgedWarnings, authoringBody, confirmAction, isScreenName, MAX_SCENARIO_BYTES, MAX_SCREEN_BYTES, yes,
} from "./common.js";

const REQUESTS = "/api/eval-requests";
const RUNS = "/api/runs";
const REQUEST_ID = /^[0-9a-f]{32}$/;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_POLL_RETRIES = 3;
const MAX_POLL_BACKOFF_MS = 30_000;
const DECIMAL_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
/** `--file -` and `--text -`: the document arrives on standard input, which can only be read once. */
const STDIN = "-";

function defaultWaitSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return sleep(ms, undefined, { signal });
}

function resolveRunKeys(catalogue: JsonObject, ids: readonly string[], lane: string | undefined): string[] {
  const variants = asArray(catalogue["variants"]).filter(isObject);
  const keys = new Set(variants.map((variant) => variant["key"]));
  const resolved = new Set<string>();
  for (const id of ids) {
    if (keys.has(id)) {
      resolved.add(id);
      continue;
    }
    const matches = variants.filter((variant) => variant["id"] === id);
    const matchingKeys = stringList(matches.filter((variant) => lane === undefined || variant["lane"] === lane)
      .map((variant) => variant["key"]));
    if (matchingKeys.length === 0) {
      resolved.add(lane !== undefined && matches.length > 0 ? `${lane}:${id}` : id);
    } else {
      for (const key of matchingKeys) {
        resolved.add(key);
      }
    }
  }
  return [...resolved];
}

/**
 * The tests a person sends with the run itself: `--file` documents in the order given, then `--text` ones. They are
 * never stored on the server, so nothing here needs an ID or a name; the server gives each one an ID of its own.
 */
async function sentScenarios(ctx: CommandContext): Promise<string[]> {
  const sources = [
    ...ctx.optList("file").map((value) => ({ file: true, value })),
    ...ctx.optList("text").map((value) => ({ file: false, value })),
  ];
  const documents: string[] = [];
  let readStandardInput = false;
  for (const source of sources) {
    if (source.value === STDIN) {
      if (readStandardInput) {
        throw new CliError("Standard input can only be read once: pass '-' for one test alone.", { exitCode: EXIT_VALIDATION });
      }
      readStandardInput = true;
      // A document is kept as it arrived, line endings normalized as `readUtf8File` does: its last line break is its own.
      documents.push((await readStdin(ctx.io.stdin, { keepTrailingNewline: true })).replace(/\r\n?/g, "\n"));
      continue;
    }
    documents.push(source.file ? readUtf8File(resolve(ctx.io.cwd, source.value), MAX_SCENARIO_BYTES) : source.value);
  }
  for (const [index, document] of documents.entries()) {
    if (document.trim() === "") {
      throw new CliError(`Test ${index + 1} is empty.`, { exitCode: EXIT_VALIDATION });
    }
    if (Buffer.byteLength(document, "utf8") > MAX_SCENARIO_BYTES) {
      throw new CliError(`Test ${index + 1} is longer than ${MAX_SCENARIO_BYTES} bytes.`, { exitCode: EXIT_VALIDATION });
    }
  }
  return documents;
}

/** The captures the sent tests name, by their file names: the server reads a reference by name, never by path. */
function sentScreens(ctx: CommandContext): Record<string, string> {
  const screens: Record<string, string> = {};
  for (const option of ctx.optList("screen")) {
    const path = resolve(ctx.io.cwd, option);
    const name = basename(path);
    if (!isScreenName(name)) {
      throw new CliError(`A capture is named like invoice-view.txt (got '${basename(path)}').`, { exitCode: EXIT_VALIDATION });
    }
    if (name in screens) {
      throw new CliError(`Two captures are both called ${name}.`, { exitCode: EXIT_VALIDATION });
    }
    screens[name] = readUtf8File(path, MAX_SCREEN_BYTES);
  }
  return screens;
}

function printPreview(preview: JsonObject): void {
  const place = asObject(preview["place"]);
  const counts = asObject(preview["counts"]);
  const parts = asArray(preview["parts"]).filter(isObject);
  const estimates = parts.map((part) => part["estimated_s"]).filter((value): value is number => typeof value === "number");
  const estimated = estimates.length > 0 && estimates.length === parts.length
    ? `${Math.round(estimates.reduce((total, seconds) => total + seconds, 0))}s`
    : counts["sparse"] ? "unknown (sparse)" : "unknown";
  out(`Preview ${displayText(preview["preview_id"])} at ${displayText(place["community"])} / #${displayText(place["channel"])} ` +
    `(rev ${displayText(preview["revision"]).slice(0, 8)})`);
  out(`Counts  tests=${displayText(counts["tests"] ?? asArray(preview["items"]).length)}, ` +
    `voice_calls=${displayText(counts["voice_calls"] ?? 0)}, written=${displayText(counts["written"] ?? 0)}, ` +
    `parts=${displayText(counts["jobs"] ?? parts.length)}, estimated=${estimated}`);
  const sent = asObject(preview["inline"]);
  const sentIds = stringList(sent["ids"]);
  if (sentIds.length > 0) {
    const captures = stringList(sent["screens"]);
    out(`Sent    ${sentIds.join(", ")}${captures.length === 0 ? "" : ` (captures: ${captures.join(", ")})`} — not stored`);
  }
  for (const part of parts) {
    const seconds = part["estimated_s"];
    const est = typeof seconds === "number" ? `${seconds}s` : "unknown";
    out(`  part [${displayText(part["lane"])}/${displayText(part["twin"])}/${displayText(part["mode"])}] ` +
      `${displayText(stringList(part["ids"]).join(", "))} (hub=${displayText(part["hub"])}, est=${est})`);
  }
}

function printRequestView(view: JsonObject): void {
  out(`Eval Request ${displayText(view["id"])} (rev ${displayText(view["revision"]).slice(0, 8)})`);
  const items = asArray(view["items"]).filter(isObject);
  if (items.length > 0) {
    out(formatTable(["KEY", "STATE", "VERDICT", "CI", "REASON", "RUN"], items.map((item) => [
      item["key"], item["state"], item["verdict"], item["ci"], item["reason"], asObject(item["report"])["run"],
    ])));
  } else {
    const parts = asArray(view["parts"]).filter(isObject);
    if (parts.length > 0) {
      out(formatTable(["LANE", "MODE", "STATE", "DETAIL"], parts.map((part) => [
        part["lane"], part["mode"], part["state"], part["detail"],
      ])));
    }
  }
  if (view["overlap"] === true) {
    out("Note: one or more continuation parts overlap with a newer retry attempt.");
  }
}

function secondsOption(ctx: CommandContext, name: string, fallback: number): number {
  const value = ctx.opt(name);
  if (value === undefined) {
    return fallback;
  }
  const trimmed = value.trim();
  const seconds = Number(trimmed);
  if (!DECIMAL_NUMBER.test(trimmed) || !Number.isFinite(seconds) || seconds <= 0 || !Number.isFinite(seconds * 1000)) {
    throw new CliError(`--${name} must be a positive finite number of seconds.`, { exitCode: EXIT_VALIDATION });
  }
  return seconds;
}

function integerOption(
  ctx: CommandContext,
  name: string,
  options: { min: number; fallback?: number },
): number | undefined {
  const value = ctx.opt(name);
  if (value === undefined) {
    return options.fallback;
  }
  const integer = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(integer) || integer < options.min) {
    const expected = options.min === 1 ? "a positive whole number" : "a non-negative whole number";
    throw new CliError(`--${name} must be ${expected}.`, { exitCode: EXIT_VALIDATION });
  }
  return integer;
}

function wrapWaitError(
  err: unknown,
  id: string,
  url: string,
  preview: JsonObject,
  request: JsonObject,
  result: JsonObject | null,
): unknown {
  if (!(err instanceof CliError)) {
    return err;
  }
  const sep = /[.!?]$/.test(err.message) ? "" : ".";
  return new CliError(`Could not check eval request ${id}${url}: ${err.message}${sep} Check status with: evalctl status ${id}`, {
    exitCode: err.exitCode,
    payload: { ...err.payload, ok: false, request_id: id, preview, request, result },
    retryable: err.retryable,
    retryAfter: err.retryAfter,
  });
}

async function waitForRequest(
  ctx: CommandContext, client: ApiClient, id: string, url: string, preview: JsonObject, request: JsonObject,
  interval: number, timeout: number,
): Promise<number> {
  const abort = new AbortController();
  const interrupt = (): void => abort.abort();
  const isAborted = (): boolean => abort.signal.aborted;
  const waitSleep = ctx.io.sleepFn ?? defaultWaitSleep;
  const intervalMs = interval * 1000;
  const backoffCapMs = Math.max(MAX_POLL_BACKOFF_MS, intervalMs);
  const deadline = performance.now() + timeout * 1000;
  let result: JsonObject | null = null;
  let retries = 0;
  process.on("SIGINT", interrupt);
  try {
    for (;;) {
      const remaining = deadline - performance.now();
      if (remaining <= 0 || isAborted()) {
        break;
      }
      const pollDeadline = AbortSignal.timeout(Math.min(Math.ceil(remaining), MAX_TIMER_MS));
      const signal = AbortSignal.any([abort.signal, pollDeadline]);
      try {
        // Polling owns transient retries (including 429) so rate-limited polls are never retry-amplified.
        const { body } = await client.request("GET", `${REQUESTS}/${id}`, { signal, retryRateLimit: false });
        result = body;
        retries = 0;
      } catch (err) {
        if (isAborted()) {
          break;
        }
        if (pollDeadline.aborted) {
          if (remaining <= MAX_TIMER_MS) {
            break;
          }
          continue;
        }
        if (err instanceof CliError && err.retryable && retries < MAX_POLL_RETRIES) {
          const retryAfterMs = (err.retryAfter ?? 0) * 1000;
          const backoffMs = Math.min(backoffCapMs, Math.max(intervalMs * (2 ** retries), retryAfterMs));
          retries += 1;
          const sleepMs = Math.min(backoffMs, deadline - performance.now(), MAX_TIMER_MS);
          if (sleepMs > 0) {
            await waitSleep(sleepMs, abort.signal);
          }
          continue;
        }
        throw wrapWaitError(err, id, url, preview, request, result);
      }
      if (isAborted()) {
        break;
      }
      const { settled, allPassed } = evalRequestSettled(result);
      if (settled) {
        if (ctx.global.json) {
          emitJson({ ok: allPassed, preview, request, result });
        } else {
          printRequestView(result);
        }
        return allPassed ? EXIT_OK : EXIT_RUN_FAILED;
      }
      const delay = Math.min(intervalMs, deadline - performance.now(), MAX_TIMER_MS);
      if (delay > 0) {
        await waitSleep(delay, abort.signal);
      }
    }
  } catch (err) {
    if (!isAborted()) {
      throw err;
    }
  } finally {
    process.removeListener("SIGINT", interrupt);
  }
  if (isAborted()) {
    const message =
      `Interrupted while waiting for eval request ${id}${url}. The request continues running on the server. ` +
      `Check status with: evalctl status ${id}`;
    throw new CliError(message, {
      exitCode: EXIT_RUNTIME,
      payload: { ok: false, error: "interrupted", interrupted: true, request_id: id, preview, request, result },
    });
  }
  const timeoutMessage = `Timed out after ${timeout}s waiting for eval request ${id}${url}. Check status with: evalctl status ${id}`;
  if (ctx.global.json) {
    emitJson({
      ok: false,
      error: "timed_out",
      timed_out: true,
      request_id: id,
      message: timeoutMessage,
      preview,
      request,
      result,
      exit_code: EXIT_RUN_FAILED,
    });
  } else {
    if (result !== null) {
      printRequestView(result);
    }
    errOut(timeoutMessage);
  }
  return EXIT_RUN_FAILED;
}

async function run(ctx: CommandContext): Promise<number> {
  const sends = ctx.optList("file").length + ctx.optList("text").length > 0;
  const idFlags = ctx.optList("id");
  if (idFlags.length > 0 && splitCsvList(idFlags).length === 0) {
    throw new CliError("--id must list at least one scenario ID or variant key.", { exitCode: EXIT_VALIDATION });
  }
  const ids = splitCsvList([...ctx.positionals, ...idFlags]);
  // Not de-duplicated: a caller named twice must reach the server as it was typed, so it is refused there as well as here.
  const groupFlags = ctx.optList("group");
  const group = groupFlags.flatMap((raw) => raw.split(",").map((part) => part.trim()).filter((part) => part !== ""));
  if (groupFlags.length > 0 && group.length === 0) {
    throw new CliError("--group must list at least one scenario ID.", { exitCode: EXIT_VALIDATION });
  }
  // What the command means is settled before a single file is opened, so a mixture is refused for what it says.
  if (sends && (ids.length > 0 || group.length > 0)) {
    throw new CliError("Run the tests you send, or the catalogue's, not both at once.", { exitCode: EXIT_VALIDATION });
  }
  if (!sends && (ctx.optList("screen").length > 0 || ctx.optList("ack").length > 0)) {
    throw new CliError("--screen and --ack belong to a run of tests you send (--file or --text).", { exitCode: EXIT_VALIDATION });
  }
  if (ids.length === 0 && group.length === 0 && !sends) {
    throw new CliError("Specify at least one scenario ID, variant key, --group, --file or --text.", { exitCode: EXIT_VALIDATION });
  }
  const sent = sends ? await sentScenarios(ctx) : [];
  const screens = sends ? sentScreens(ctx) : {};
  const interval = secondsOption(ctx, "poll-interval", 5);
  const timeout = secondsOption(ctx, "timeout", 7200);
  const client = ctx.client();
  // A preview must carry the current catalogue revision even when every key is already qualified.
  const { body: catalogue } = await client.request("GET", "/api/catalogue");
  const revision = nonEmptyString(catalogue["revision"]);
  if (revision === undefined) {
    throw new CliError("No readable evaluation channel in scope for this account.", { exitCode: EXIT_AUTH });
  }
  const lane = ctx.opt("lane");
  if (sends) {
    const body = authoringBody({
      revision, hub: ctx.flag("hub"), inline: sent,
      ...(Object.keys(screens).length > 0 ? { screens } : {}),
      ...acknowledgedWarnings(ctx),
      ...(lane === undefined ? {} : { lane }),
    });
    return previewAndLaunch(ctx, client, body, interval, timeout);
  }
  const keys = ids.some((id) => !id.includes(":")) ? resolveRunKeys(catalogue, ids, lane) : ids;
  let groupIds = group;
  if (group.length === 1 && group[0] === "default") {
    const groupInfo = asObject(catalogue["group"]);
    groupIds = stringList(groupInfo["defaults"]);
    const minCallers = typeof groupInfo["min_callers"] === "number" ? groupInfo["min_callers"] : 0;
    if (minCallers > 0 && groupIds.length < minCallers) {
      throw new CliError(
        `The server's default group has ${groupIds.length} scenario(s), fewer than the minimum ${minCallers}. Pass explicit IDs with --group id1,id2.`,
        { exitCode: EXIT_VALIDATION },
      );
    }
  }
  return previewAndLaunch(ctx, client, {
    revision, hub: ctx.flag("hub"), ...(keys.length > 0 ? { keys } : {}), ...(group.length > 0 ? { group: { ids: groupIds } } : {}),
  }, interval, timeout);
}

/** Preview what the body selects, then launch it unless this is a dry run or the server says the account may not. */
async function previewAndLaunch(
  ctx: CommandContext, client: ApiClient, previewBody: JsonObject, interval: number, timeout: number,
): Promise<number> {
  const { body: preview } = await client.request("POST", `${REQUESTS}/preview`, { jsonBody: previewBody });
  if (!ctx.global.json) {
    printPreview(preview);
  }
  if (preview["can_run"] !== true) {
    const blocked = preview["run_blocked"];
    const code = nonEmptyString(asObject(blocked)["error"]) ?? "run_blocked";
    const reason = nonEmptyString(asObject(blocked)["message"]) ?? nonEmptyString(blocked) ?? "This account cannot start runs.";
    if (ctx.global.json) {
      emitJson({ ok: false, can_run: false, run_blocked: blocked ?? null, preview });
    } else {
      errOut(`Run blocked (${oneLine(code)}): ${oneLine(reason)}`);
    }
    return code === "writer_unavailable" || code === "bundle_dispatch_not_configured" ? EXIT_RUNTIME : EXIT_AUTH;
  }
  if (ctx.global.dryRun) {
    if (ctx.global.json) {
      emitJson({ ok: true, dry_run: true, can_run: true, preview });
    } else {
      out("Dry run: preview succeeded.");
    }
    return EXIT_OK;
  }

  const previewId = nonEmptyString(preview["preview_id"]);
  if (previewId === undefined) {
    throw new CliError("The server response is missing the evaluation preview ID.");
  }
  await confirmAction(ctx, `Launch eval request (${asArray(preview["parts"]).length} part(s))? [y/N]: `, "Run launch aborted by user.");
  const { body: request } = await client.request("POST", REQUESTS, {
    jsonBody: { preview_id: previewId }, headers: { "Idempotency-Key": randomUUID() },
  });
  const id = request["id"];
  if (typeof id !== "string" || !REQUEST_ID.test(id)) {
    throw new CliError("The server response is missing a valid evaluation request ID.");
  }
  const displayUrl = oneLine(resolveDisplayUrl(client.serverUrl, request["url"]));
  const url = displayUrl === "" ? "" : ` (${displayUrl})`;
  if (!ctx.global.json) {
    const waiting = ctx.flag("wait") ? ". Waiting for completion…" : "";
    out(`Launched eval request ${id}${url}${waiting}`);
    if (!ctx.flag("wait")) {
      out(`Check status with: evalctl status ${id}`);
    }
  }
  if (ctx.flag("wait")) {
    return waitForRequest(ctx, client, id, url, preview, request, interval, timeout);
  }
  if (ctx.global.json) {
    emitJson({ ok: true, preview, request });
  }
  return EXIT_OK;
}

async function runs(ctx: CommandContext): Promise<number> {
  const query = {
    lane: ctx.opt("lane"), status: ctx.opt("status"), q: ctx.opt("search"),
    limit: integerOption(ctx, "limit", { min: 1, fallback: 20 }),
    offset: integerOption(ctx, "offset", { min: 0 }),
  };
  const { body } = await ctx.client().request("GET", RUNS, { query });
  if (ctx.global.json) {
    emitJson(body);
  } else {
    const rows = asArray(body["runs"]).filter(isObject).map((item) => {
      const summary = asObject(item["summary"]);
      const score = `${displayText(summary["passed"] ?? 0)}/${displayText(summary["total"] ?? 0)}`;
      return [item["id"], item["lane"], item["status"], item["started_at"], score, item["title"]];
    });
    out(rows.length === 0 ? "No runs found." : formatTable(["RUN_ID", "LANE", "STATUS", "STARTED_AT", "PASSED", "TITLE"], rows));
  }
  return EXIT_OK;
}

async function status(ctx: CommandContext): Promise<number> {
  const id = ctx.positionals[0]?.trim() ?? "";
  if (id === "" || id === "." || id === "..") {
    throw new CliError("Pass an evaluation request ID or run ID.", { exitCode: EXIT_VALIDATION });
  }
  const requestId = REQUEST_ID.test(id);
  const path = requestId ? `${REQUESTS}/${id}` : `${RUNS}/${encodeURIComponent(id)}`;
  const { body } = await ctx.client().request("GET", path);
  if (ctx.global.json) {
    emitJson(body);
  } else if (requestId) {
    printRequestView(body);
  } else {
    const runInfo = isObject(body["run"]) ? body["run"] : body;
    const summary = asObject(runInfo["summary"]);
    out(`Run ${displayText(runInfo["id"])} (${displayText(runInfo["lane"])}, status=${displayText(runInfo["status"])})`);
    const errorCount = typeof summary["error"] === "number" && summary["error"] > 0 ? `, error=${summary["error"]}` : "";
    out(`Title ${displayText(runInfo["title"])}  Cases ${displayText(summary["passed"] ?? 0)}/${displayText(summary["total"] ?? 0)} passed ` +
      `(failed=${displayText(summary["failed"] ?? 0)}, incomplete=${displayText(summary["incomplete"] ?? 0)}${errorCount})`);
    const cases = asArray(body["cases"]).filter(isObject);
    if (cases.length > 0) {
      out(formatTable(["CASE_ID", "VERDICT", "DUR_S", "TITLE"], cases.map((item) =>
        [item["id"], item["verdict"], item["duration_s"], item["title"]])));
    }
  }
  return EXIT_OK;
}

export const runCommands: readonly CommandSpec[] = [
  {
    name: "run", summary: "Preview and launch an evaluation run",
    usage: "run [<id|key>...] [--file PATH] [--text YAML] [--screen PATH] [--lane voice|text] [--group IDS] [--hub] [--yes] [--wait]",
    positionals: { min: 0, max: 2000 },
    options: {
      id: { type: "string", multiple: true, placeholder: "ID", description: "Scenario ID or variant key (repeatable or comma-separated)" },
      file: {
        type: "string", multiple: true, placeholder: "PATH",
        description: "Run a scenario YAML of your own, which the server never stores; '-' reads standard input (repeatable, not with IDs)",
      },
      text: {
        type: "string", multiple: true, placeholder: "YAML",
        description: "The same test as text instead of a file; '-' reads standard input (repeatable, not with IDs)",
      },
      screen: {
        type: "string", multiple: true, placeholder: "PATH",
        description: "A capture a sent test names, taken under its file name (repeatable, with --file or --text)",
      },
      ack,
      lane: {
        type: "string", placeholder: "LANE", choices: ["voice", "text"],
        description: "Lane to run a bare scenario ID or a sent test in (default: every lane it has)",
      },
      group: {
        type: "string", multiple: true, placeholder: "IDS",
        description: "Scenario IDs for one test with several callers at once, one ID per caller, comma-separated; 'default' lets the server choose",
      },
      hub: { type: "boolean", description: "Capture the screen share through the hub on voice screen tests" },
      yes,
      wait: { type: "boolean", description: "Poll until the request finishes" },
      "poll-interval": { type: "string", placeholder: "SECONDS", description: "Seconds between polls with --wait", default: "5" },
      timeout: { type: "string", placeholder: "SECONDS", description: "Seconds to wait before giving up with --wait", default: "7200" },
    },
    handler: run,
  },
  {
    name: "runs", summary: "List evaluation runs",
    usage: "runs [--lane voice|text|all] [--status passed|failed|incomplete|all] [--limit N] [--offset N] [-q TEXT]",
    options: {
      lane: { type: "string", placeholder: "LANE", choices: ["voice", "text", "all"], description: "Only runs of this lane" },
      status: { type: "string", placeholder: "STATUS", choices: ["passed", "failed", "incomplete", "all"], description: "Only runs with this outcome" },
      limit: { type: "string", placeholder: "N", description: "How many runs to list", default: "20" },
      offset: { type: "string", placeholder: "N", description: "Skip this many runs" },
      search: { type: "string", short: "q", placeholder: "TEXT", description: "Free-text search" },
    },
    handler: runs,
  },
  {
    name: "status", summary: "Show an evaluation request or a run", usage: "status <request-id|run-id>",
    positionals: { min: 1, max: 1 }, handler: status,
  },
];
