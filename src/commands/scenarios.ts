import { basename, dirname, join, resolve } from "node:path";
import type { ApiClient, ApiResponse } from "../client.js";
import type { CommandContext, CommandHandler, CommandSpec, OptionSpec } from "../context.js";
import { splitLinesKeepEnds, unifiedDiff } from "../diff.js";
import { CliError, EXIT_CONFLICT, EXIT_OK, EXIT_VALIDATION } from "../errors.js";
import { checkOutputPath, readUtf8File, resolveOutputPath, writeFileAtomic } from "../fsutil.js";
import {
  displayText, emitJson, formatTable, formatTimestamp, hashImpactChanges, out, outRaw,
  printHashImpactBanner, printValidationIssues, printValidationMessage,
} from "../output.js";
import {
  lookupSidecar, recordScenarioAction, resolveEtagForAction, sidecarPath, SIDECAR_FILENAME, updateSidecar,
} from "../sidecar.js";
import { asArray, asObject, errorMessage, isObject, nonEmptyString, stringList, type JsonObject } from "../util.js";
import { peekScenarioId, renderTemplateYaml } from "../yaml-text.js";
import {
  ack, acknowledgedWarnings, authoringBody, confirmAction, isScenarioId, isScreenName,
  MAX_SCENARIO_BYTES, originChoices, requireScenarioId, statusChoices, yes,
} from "./common.js";

const SCENARIOS = "/api/scenarios";
const allowValidation = [422];
const requireId = requireScenarioId;

function scenarioPath(id: string): string {
  return `${SCENARIOS}/${encodeURIComponent(id)}`;
}

function summaryBody(ctx: CommandContext): JsonObject {
  const summary = ctx.opt("summary");
  return summary === undefined ? {} : { summary };
}

function withResponseEtag(response: ApiResponse): JsonObject {
  const etag = response.headers["etag"];
  return etag !== undefined && !nonEmptyString(response.body["etag"]) ? { ...response.body, etag } : response.body;
}

function yamlOf(detail: JsonObject): string {
  if (typeof detail["yaml_text"] !== "string") {
    throw new CliError("The server response is missing canonical scenario YAML.");
  }
  return detail["yaml_text"];
}

async function list(ctx: CommandContext): Promise<number> {
  const { body } = await ctx.client().request("GET", SCENARIOS, {
    query: {
      origin: ctx.opt("origin"), status: ctx.opt("status"), twin: ctx.opt("twin"),
      family: ctx.opt("family"), tag: ctx.opt("tag"), q: ctx.opt("search"),
    },
  });
  if (ctx.global.json) {
    emitJson(body);
  } else {
    const rows = asArray(body["scenarios"]).filter(isObject).map((item) => [
      item["id"], item["origin"], item["status"], item["twin"], item["family"], item["current_rev"],
      item["title"], stringList(item["tags"]).join(","),
    ]);
    out(rows.length === 0
      ? "No scenarios matched."
      : formatTable(["ID", "ORIGIN", "STATUS", "TWIN", "FAMILY", "REV", "TITLE", "TAGS"], rows));
  }
  return EXIT_OK;
}

async function show(ctx: CommandContext): Promise<number> {
  const id = requireId(ctx.positionals[0]);
  const { body } = await ctx.client().request("GET", scenarioPath(id));
  if (ctx.global.json) {
    emitJson(body);
    return EXIT_OK;
  }
  const yaml = yamlOf(body);
  if (!ctx.flag("yaml")) {
    out(`ID       ${displayText(body["id"])} (${displayText(body["origin"])}, ${displayText(body["status"])})`);
    out(`Title    ${displayText(body["title"])}`);
    out(`Twin     ${displayText(body["twin"])}  Family ${displayText(body["family"])}  Lanes ${displayText(stringList(body["lanes"]).join(", "))}`);
    if (typeof body["current_rev"] === "number") {
      out(`Rev      ${displayText(body["current_rev"])}  ETag ${displayText(body["etag"])}`);
    }
    if (body["base_scenario_id"]) {
      out(`Forked   ${displayText(body["base_scenario_id"])} (drifted=${displayText(body["upstream_drifted"])}, deleted=${displayText(body["upstream_deleted"])})`);
    }
    out(`Hashes   voice=${displayText(body["voice_hash"])}  text=${displayText(body["text_hash"])}`);
    out();
  }
  outRaw(yaml);
  return EXIT_OK;
}

async function scaffold(ctx: CommandContext): Promise<number> {
  const id = requireId(ctx.positionals[0]);
  const path = resolveOutputPath(ctx.io.cwd, ctx.opt("out") ?? `${id}.yaml`);
  const force = ctx.flag("force");
  if (checkOutputPath(path, ctx.io.cwd) !== undefined && !force) {
    throw new CliError(`File ${path} already exists. Pass --force to overwrite.`, { exitCode: EXIT_CONFLICT });
  }
  const { body: meta } = await ctx.client().request("GET", `${SCENARIOS}/meta`);
  const templates = asObject(meta["templates"]);
  const names = Object.keys(templates);
  const template = ctx.opt("template") ?? names[0];
  const source = template !== undefined && Object.hasOwn(templates, template) ? templates[template] : undefined;
  if (template === undefined || typeof source !== "string") {
    const message = names.length === 0
      ? "The server returned no scenario templates."
      : `Unknown template ${JSON.stringify(template)}. Available templates are ${displayText(names.join(", "))}.`;
    throw new CliError(message, { exitCode: EXIT_VALIDATION });
  }
  const defaultTwin = nonEmptyString(meta["default_twin"]);
  const rawTwin = ctx.opt("twin");
  if (rawTwin !== undefined && nonEmptyString(rawTwin) === undefined) {
    throw new CliError("--twin must not be empty.", { exitCode: EXIT_VALIDATION });
  }
  const twin = nonEmptyString(rawTwin) ?? defaultTwin;
  if (twin === undefined) {
    throw new CliError("The server did not specify a default twin. Pass --twin TWIN.", { exitCode: EXIT_VALIDATION });
  }
  const yaml = renderTemplateYaml(source, id, { defaultTwin: defaultTwin ?? "", twin, title: ctx.opt("title") });
  if (ctx.global.dryRun) {
    if (ctx.global.json) {
      emitJson({ ok: true, dry_run: true, id, template, path, yaml });
    } else {
      out(`Dry run: would write ${path} from template '${displayText(template)}'.`);
    }
    return EXIT_OK;
  }
  checkOutputPath(path, ctx.io.cwd);
  writeFileAtomic(path, yaml, { label: "scenario YAML", fileMode: 0o644, exclusive: !force, refuseSymlink: true });
  if (ctx.global.json) {
    emitJson({ ok: true, id, template, path });
  } else {
    out(`Created ${path} from template '${displayText(template)}'.`);
  }
  return EXIT_OK;
}

interface PullTarget {
  /** The working directory the pull was asked into: it is trusted, everything below it is checked. */
  dir: string;
  path: string;
}

function pullDestination(ctx: CommandContext, id: string): PullTarget {
  const rawDir = ctx.opt("dir");
  if (rawDir !== undefined && (rawDir.trim() === "" || rawDir.includes("\0"))) {
    throw new CliError(`Invalid directory path: ${JSON.stringify(rawDir)}`, { exitCode: EXIT_VALIDATION });
  }
  const dir = resolve(ctx.io.cwd, rawDir ?? ".");
  const path = resolveOutputPath(dir, ctx.opt("out") ?? `${id}.yaml`);
  if (basename(path).toLowerCase() === SIDECAR_FILENAME) {
    throw new CliError(`Choose a YAML file path separate from ${SIDECAR_FILENAME}.`, { exitCode: EXIT_VALIDATION });
  }
  checkOutputPath(path, dir);
  checkOutputPath(sidecarPath(dirname(path)), dir);
  return { dir, path };
}

async function pullToDisk(client: ApiClient, id: string, { dir, path }: PullTarget, dryRun: boolean): Promise<{
  scenario: JsonObject;
  yaml_path: string;
  screen_paths: string[];
  sidecar: JsonObject | null;
  dry_run?: true;
}> {
  const detail = withResponseEtag(await client.request("GET", scenarioPath(id)));
  if (!isScenarioId(detail["id"]) || detail["id"] !== id) {
    throw new CliError(`Unexpected scenario ID from server: ${JSON.stringify(detail["id"])}.`);
  }
  const yaml = yamlOf(detail);
  const reference = asObject(asObject(detail["body"])["reference"]);
  const names = new Set<string>();
  for (const name of asArray(reference["screens"])) {
    if (!isScreenName(name)) {
      throw new CliError(`Refusing unsafe screen filename from server: ${JSON.stringify(name)}.`);
    }
    names.add(name);
  }
  const screensDir = join(dirname(path), "screens");
  if (names.size > 0 && basename(path).toLowerCase() === "screens") {
    throw new CliError("Choose a YAML file path separate from the screens directory.", { exitCode: EXIT_VALIDATION });
  }
  const screens = [...names].map((name) => {
    const target = join(screensDir, name);
    checkOutputPath(target, dir);
    return { name, target };
  });
  const result = { scenario: detail, yaml_path: path, screen_paths: screens.map(({ target }) => target) };
  const downloads: Array<{ target: string; content: string }> = [];
  for (const { name, target } of screens) {
    const { body } = await client.request("GET", `/api/screens/${encodeURIComponent(name)}`);
    if (typeof body["content"] !== "string") {
      throw new CliError(`The server response is missing content for screen '${name}'.`);
    }
    downloads.push({ target, content: body["content"] });
  }
  if (dryRun) {
    return { ...result, dry_run: true, sidecar: null };
  }

  // Recheck after downloading. Publish the YAML and its revision state after all screens are present.
  checkOutputPath(path, dir);
  checkOutputPath(sidecarPath(dirname(path)), dir);
  for (const { target } of downloads) {
    checkOutputPath(target, dir);
  }
  for (const { target, content } of downloads) {
    writeFileAtomic(target, content, { label: "screen", fileMode: 0o644, refuseSymlink: true });
  }
  writeFileAtomic(path, yaml, { label: "scenario YAML", fileMode: 0o644, refuseSymlink: true });
  return { ...result, sidecar: updateSidecar(path, detail, client.serverUrl) };
}

async function pull(ctx: CommandContext): Promise<number> {
  const id = requireId(ctx.positionals[0]);
  const target = pullDestination(ctx, id);
  const path = target.path;
  const result = await pullToDisk(ctx.client(), id, target, ctx.global.dryRun);
  if (ctx.global.json) {
    emitJson(result);
  } else {
    const prefix = ctx.global.dryRun ? "Dry run: would pull" : "Pulled";
    out(`${prefix} ${id} (${displayText(result.scenario["origin"])}) -> ${path}`);
    for (const screenPath of result.screen_paths) {
      out(`  screen ${screenPath}`);
    }
    if (!ctx.global.dryRun && result.scenario["origin"] === "server") {
      out(`Rev ${displayText(result.scenario["current_rev"])}  ETag ${displayText(result.scenario["etag"])}`);
    } else if (!ctx.global.dryRun && result.scenario["origin"] === "git") {
      out(`Note: Git-managed (read-only); use 'evalctl fork ${id} <new-id>' to create an editable copy.`);
    }
  }
  return EXIT_OK;
}

function validationPassed(status: number, payload: JsonObject): boolean {
  return status === 200 && payload["ok"] === true && payload["can_save"] === true;
}

async function requestValidation(client: ApiClient, yaml: string, id: string | undefined, warnings: JsonObject): Promise<ApiResponse> {
  return client.request("POST", `${SCENARIOS}/validate`, {
    jsonBody: authoringBody({ yaml, ...(id === undefined ? {} : { current_id: id }), ...warnings }),
    allowStatuses: allowValidation,
  });
}

function printValidation(body: JsonObject, fallback?: string): void {
  printValidationMessage(body, fallback);
}

async function validate(ctx: CommandContext): Promise<number> {
  const file = resolve(ctx.io.cwd, ctx.positionals[0] ?? "");
  const yaml = readUtf8File(file, MAX_SCENARIO_BYTES);
  const client = ctx.client();
  const explicit = ctx.opt("id");
  // Bound by --id or by the file name recorded at the last pull, never by the `id:` typed into the file:
  // an edited or copied `id:` must not change which server scenario the file is judged against.
  const saved = lookupSidecar(file, explicit, { serverUrl: client.serverUrl });
  const savedId = saved.entry?.["origin"] === "server" ? saved.id ?? undefined : undefined;
  const id = explicit === undefined ? savedId : requireId(explicit);
  const { status, body } = await requestValidation(client, yaml, id, acknowledgedWarnings(ctx));
  const passed = validationPassed(status, body);
  if (ctx.global.json) {
    emitJson(body);
  } else {
    printValidation(body, passed ? undefined : "Scenario validation failed");
    if (body["ok"] === true) {
      const outcome = passed ? "Valid" : "Validation warnings require acknowledgement";
      out(`${outcome} (${displayText(body["twin"])}, lanes=${displayText(stringList(body["lanes"]).join(","))}, ` +
        `voice_hash=${displayText(body["voice_hash"])}, text_hash=${displayText(body["text_hash"])})`);
    }
  }
  return passed ? EXIT_OK : EXIT_VALIDATION;
}

function impact(previous: JsonObject | null, response: JsonObject): ReturnType<typeof hashImpactChanges> & { json: JsonObject } {
  const { changes, notice } = hashImpactChanges(previous, response);
  const json: JsonObject = Object.fromEntries(Object.entries(changes).map(([key, [from, to]]) => [key, { from, to }]));
  if (notice) {
    json["notice"] = notice;
  }
  return { changes, notice, json };
}

function mutationInvalid(ctx: CommandContext, body: JsonObject): number {
  if (ctx.global.json) {
    emitJson(body);
  } else {
    printValidation(body, "Scenario validation failed");
  }
  return EXIT_VALIDATION;
}

async function dryPush(
  ctx: CommandContext, client: ApiClient, yaml: string, id: string | null, updateId: string | undefined,
  previous: JsonObject | null, warnings: JsonObject,
): Promise<number> {
  let currentBody: JsonObject | null = null;
  if (updateId !== undefined) {
    const current = await client.request("GET", scenarioPath(updateId), { allowStatuses: [404] });
    if (current.status === 404) {
      throw new CliError(`Scenario '${updateId}' does not exist on the server. Pass --create to create it.`, { exitCode: EXIT_VALIDATION });
    }
    if (current.body["origin"] === "git") {
      throw gitReadOnly(updateId);
    }
    if (current.body["status"] === "archived") {
      throw new CliError(`Scenario '${updateId}' is archived. Restore it before updating.`, { exitCode: EXIT_CONFLICT });
    }
    currentBody = current.body;
  }
  const { status, body } = await requestValidation(client, yaml, updateId, warnings);
  const change = impact(currentBody ?? previous, body);
  const passed = validationPassed(status, body);
  if (ctx.global.json) {
    emitJson({ dry_run: true, action: updateId === undefined ? "create" : "update", id, validation: body, hash_impact: change.json });
  } else {
    printValidation(body, passed ? undefined : "Scenario validation failed");
    if (body["ok"] === true) {
      printHashImpactBanner(change.changes, change.notice);
    }
    if (passed) {
      out(`Dry run OK: would ${updateId === undefined ? "create" : `update ${updateId}`}.`);
    }
  }
  return passed ? EXIT_OK : EXIT_VALIDATION;
}

function gitReadOnly(id: string): CliError {
  const message = `Scenario '${id}' is Git-managed and read-only. Use 'evalctl fork ${id} <new-id>' to create an editable copy.`;
  return new CliError(message, { exitCode: EXIT_CONFLICT, payload: { error: "git_read_only", message } });
}

function requirePushEtag(id: string, value: string | undefined): string {
  if (value !== undefined) {
    return value;
  }
  const message = `An If-Match ETag is required to update '${id}'. Pull the scenario first or pass --if-match ETAG.`;
  throw new CliError(message, { exitCode: EXIT_CONFLICT, payload: { error: "precondition_required", message } });
}

async function push(ctx: CommandContext): Promise<number> {
  const create = ctx.flag("create");
  const explicitId = ctx.opt("id");
  const explicitEtag = nonEmptyString(ctx.opt("if-match"));
  if (create && explicitId !== undefined) {
    throw new CliError("--id cannot be used with --create; set 'id:' in the YAML file.", { exitCode: EXIT_VALIDATION });
  }
  if (create && ctx.opt("if-match") !== undefined) {
    throw new CliError("--if-match cannot be used with --create.", { exitCode: EXIT_VALIDATION });
  }
  const file = resolve(ctx.io.cwd, ctx.positionals[0] ?? "");
  const yaml = readUtf8File(file, MAX_SCENARIO_BYTES);
  const client = ctx.client();
  const peeked = peekScenarioId(yaml);
  let saved: { id: string | null; entry: JsonObject | null };
  let id: string | null;
  if (!create && explicitId === undefined) {
    const tracked = lookupSidecar(file, undefined, { serverUrl: client.serverUrl });
    if (tracked.entry !== null && tracked.id !== null) {
      if (peeked !== null && peeked !== tracked.id) {
        throw new CliError(
          `File '${basename(file)}' is tracked as scenario '${tracked.id}', but its YAML declares id '${displayText(peeked)}'. ` +
            `Keep 'id: ${tracked.id}', pass --id ${displayText(peeked)} to update that scenario, or pass --create to create a new one.`,
          { exitCode: EXIT_VALIDATION },
        );
      }
      saved = tracked;
      id = tracked.id;
    } else {
      saved = lookupSidecar(file, peeked, { serverUrl: client.serverUrl });
      id = peeked ?? saved.id;
    }
  } else {
    const requested = explicitId ?? peeked;
    saved = lookupSidecar(file, requested, { serverUrl: client.serverUrl });
    id = requested ?? saved.id;
  }
  const updateId = create ? undefined : requireId(id);
  const warnings = acknowledgedWarnings(ctx);
  if (ctx.global.dryRun) {
    return dryPush(ctx, client, yaml, id, updateId, saved.entry, warnings);
  }

  const jsonBody = authoringBody({ yaml, ...summaryBody(ctx), ...warnings });
  if (updateId !== undefined && explicitEtag === undefined && saved.entry?.["origin"] === "git") {
    throw gitReadOnly(updateId); // pulling again never yields an ETag for a Git scenario: only a fork can be edited
  }
  const savedEtag = nonEmptyString(saved.entry?.["etag"]);
  const etag = updateId === undefined ? undefined : requirePushEtag(updateId, explicitEtag ?? savedEtag);
  checkOutputPath(sidecarPath(dirname(file)), dirname(file));
  let response: ApiResponse;
  try {
    response = await client.request(updateId === undefined ? "POST" : "PUT", updateId === undefined ? SCENARIOS : scenarioPath(updateId), {
      jsonBody, ...(etag === undefined ? {} : { headers: { "If-Match": etag } }), allowStatuses: allowValidation,
    });
  } catch (err) {
    if (updateId !== undefined && err instanceof CliError && err.exitCode === EXIT_CONFLICT) {
      throw new CliError(`${err.message} Local file '${file}' was left untouched.`, {
        exitCode: err.exitCode,
        payload: err.payload,
        retryable: err.retryable,
        retryAfter: err.retryAfter,
      });
    }
    throw err;
  }
  if (response.status === 422) {
    return mutationInvalid(ctx, response.body);
  }
  const body = withResponseEtag(response);
  if (!isScenarioId(body["id"]) || (updateId !== undefined && body["id"] !== updateId)) {
    throw new CliError("The server returned an unexpected scenario ID after saving.");
  }
  // When --if-match overrides a stale sidecar ETag, the sidecar hashes no longer reflect the server baseline.
  const baseline = explicitEtag !== undefined && explicitEtag !== savedEtag ? null : saved.entry;
  const change = impact(baseline, body);
  const sidecar = updateSidecar(file, body, client.serverUrl);
  if (ctx.global.json) {
    emitJson({ scenario: body, sidecar, hash_impact: change.json });
  } else {
    printValidationIssues(body);
    printHashImpactBanner(change.changes, change.notice);
    out(`Pushed ${displayText(body["id"])} -> rev ${displayText(body["current_rev"])} (etag ${displayText(body["etag"])})`);
  }
  return EXIT_OK;
}

async function fork(ctx: CommandContext): Promise<number> {
  const sourceId = requireId(ctx.positionals[0]);
  const newId = requireId(ctx.positionals[1]);
  const file = ctx.opt("file");
  const yaml = file === undefined ? undefined : readUtf8File(resolve(ctx.io.cwd, file), MAX_SCENARIO_BYTES);
  const dry = ctx.global.dryRun;
  const target = ctx.flag("no-pull") ? undefined : pullDestination(ctx, newId);
  const client = ctx.client();
  const response = await client.request("POST", `${scenarioPath(sourceId)}/fork`, {
    jsonBody: authoringBody({
      new_id: newId, ...(yaml === undefined ? {} : { yaml }), ...summaryBody(ctx), ...acknowledgedWarnings(ctx),
      ...(dry ? { dry_run: true } : {}),
    }),
    allowStatuses: allowValidation,
  });
  const { status, body } = response;
  if (dry) {
    const validation = isObject(body["validation"]) ? body["validation"] : body;
    const passed = validationPassed(status, validation);
    if (ctx.global.json) {
      emitJson(body);
    } else {
      printValidation({ ...validation, message: body["message"] ?? validation["message"] }, passed ? undefined : "Fork validation failed");
      if (passed) {
        out(`Dry run OK: would fork '${sourceId}' -> '${newId}'.`);
      }
    }
    return passed ? EXIT_OK : EXIT_VALIDATION;
  }
  if (status === 422) {
    return mutationInvalid(ctx, body);
  }
  const created = withResponseEtag(response);
  if (created["id"] !== newId) {
    throw new CliError("The server returned an unexpected scenario ID after forking.");
  }
  let pulled = null;
  if (target !== undefined) {
    try {
      pulled = await pullToDisk(client, newId, target, false);
    } catch (err) {
      const message = `Forked '${sourceId}' to '${newId}' on the server. Pull failed: ${errorMessage(err)}`;
      throw new CliError(message, {
        exitCode: err instanceof CliError ? err.exitCode : undefined,
        payload: { error: "fork_pull_failed", message, scenario: created },
      });
    }
  }
  if (ctx.global.json) {
    emitJson({ scenario: created, pulled });
  } else {
    printValidationIssues(created);
    out(`Forked ${sourceId} -> ${newId} (rev ${displayText(created["current_rev"])}, etag ${displayText(created["etag"])})`);
    if (pulled) {
      out(`Pulled to ${pulled.yaml_path}`);
    }
  }
  return EXIT_OK;
}

async function history(ctx: CommandContext): Promise<number> {
  const id = requireId(ctx.positionals[0]);
  const { body } = await ctx.client().request("GET", `${scenarioPath(id)}/revisions`);
  if (ctx.global.json) {
    emitJson(body);
  } else {
    const rows = asArray(body["revisions"]).filter(isObject).map((rev) => [
      rev["rev"], rev["action"], formatTimestamp(rev["changed_at"]), rev["changed_by"], rev["voice_hash"], rev["text_hash"], rev["change_summary"],
    ]);
    out(rows.length === 0
      ? `No revisions for ${id}.`
      : formatTable(["REV", "ACTION", "CHANGED_AT", "BY", "VOICE_HASH", "TEXT_HASH", "SUMMARY"], rows));
  }
  return EXIT_OK;
}

function parseRevision(selector: string | undefined): string | undefined {
  if (selector === undefined) {
    return undefined;
  }
  if (selector === "current") {
    return "current";
  }
  if (!/^[1-9]\d*$/.test(selector) || !Number.isSafeInteger(Number(selector))) {
    throw new CliError(`A revision must be 'current' or a positive whole number (got ${JSON.stringify(selector)}).`, {
      exitCode: EXIT_VALIDATION,
    });
  }
  return selector;
}

/**
 * The server revision a local file is compared with: `--to` or `--from` (one of them), `current` or a positive whole number.
 * Anything else is refused here, since the server would answer a different question than the one that was asked.
 */
function localRevision(from: string | undefined, to: string | undefined): string | undefined {
  if (from !== undefined && to !== undefined) {
    throw new CliError("With --local pass only one of --from and --to: the other side is the local file.", {
      exitCode: EXIT_VALIDATION,
    });
  }
  const parsed = parseRevision(to ?? from);
  return parsed === "current" ? undefined : parsed;
}

async function diff(ctx: CommandContext): Promise<number> {
  const id = requireId(ctx.positionals[0]);
  const path = scenarioPath(id);
  const local = ctx.opt("local");
  const from = ctx.opt("from");
  const to = ctx.opt("to");
  const rev = local === undefined ? undefined : localRevision(from, to);
  const remoteFrom = local === undefined ? parseRevision(from) : undefined;
  const remoteTo = local === undefined ? parseRevision(to) : undefined;
  const client = ctx.client();
  if (local !== undefined) {
    const localYaml = readUtf8File(resolve(ctx.io.cwd, local), MAX_SCENARIO_BYTES);
    const { body } = await client.request("GET", rev === undefined ? path : `${path}/revisions/${rev}`);
    const label = rev === undefined ? `${id}@server.yaml` : `${id}@rev-${rev}.yaml`;
    const patch = unifiedDiff(splitLinesKeepEnds(yamlOf(body)), splitLinesKeepEnds(localYaml), label, local);
    if (ctx.global.json) {
      emitJson({ scenario_id: id, changed: patch !== "", diff: patch, local });
    } else {
      outRaw(patch || "No differences.\n");
    }
    return EXIT_OK;
  }

  const { body } = await client.request("GET", `${path}/diff`, { query: { from: remoteFrom, to: remoteTo } });
  if (ctx.global.json) {
    emitJson(body);
  } else if (body["changed"] === true && typeof body["diff"] === "string" && body["diff"] !== "") {
    outRaw(body["diff"]);
  } else {
    out("No differences.");
  }
  return EXIT_OK;
}

const actionVerbs = { rollback: "Rolled back", archive: "Archived", restore: "Restored" } as const;

async function changeState(ctx: CommandContext, action: keyof typeof actionVerbs): Promise<number> {
  const id = requireId(ctx.positionals[0]);
  const jsonBody = { ...summaryBody(ctx), ...acknowledgedWarnings(ctx) };
  let prompt: string;
  if (action === "rollback") {
    const input = ctx.positionals[1] ?? "";
    const rev = Number(input);
    if (!/^\d+$/.test(input) || !Number.isSafeInteger(rev) || rev < 1) {
      throw new CliError("Revision number must be a positive integer.", { exitCode: EXIT_VALIDATION });
    }
    jsonBody["rev"] = rev;
    prompt = `Roll back '${id}' to rev ${rev}? [y/N]: `;
  } else {
    prompt = `${action === "archive" ? "Archive" : "Restore"} scenario '${id}'? [y/N]: `;
  }
  const client = ctx.client();
  const { etag, detail: fetchedDetail } = await resolveEtagForAction(client, id, ctx.opt("if-match"), ctx.io.cwd);
  let resolvedDetail = fetchedDetail;
  if (ctx.global.dryRun && resolvedDetail === null) {
    ({ body: resolvedDetail } = await client.request("GET", scenarioPath(id)));
  }
  if (resolvedDetail?.["origin"] === "git") {
    throw gitReadOnly(id);
  }
  if (ctx.global.dryRun) {
    if (resolvedDetail !== null) {
      if (action === "archive" && resolvedDetail["status"] === "archived") {
        throw new CliError(`Scenario '${id}' is already archived.`, {
          exitCode: EXIT_CONFLICT,
          payload: { error: "already_archived", message: `Scenario '${id}' is already archived.` },
        });
      }
      if (action === "restore" && resolvedDetail["status"] === "active") {
        throw new CliError(`Scenario '${id}' is already active.`, {
          exitCode: EXIT_CONFLICT,
          payload: { error: "already_active", message: `Scenario '${id}' is already active.` },
        });
      }
      if (action === "rollback" && resolvedDetail["status"] === "archived") {
        throw new CliError(`Scenario '${id}' is archived. Restore it before rolling back.`, {
          exitCode: EXIT_CONFLICT,
          payload: { error: "scenario_archived", message: `Scenario '${id}' is archived.` },
        });
      }
    }
    if (ctx.global.json) {
      emitJson({ dry_run: true, action, id, if_match: etag, ...jsonBody });
    } else {
      out(`Dry run: would ${action} '${id}' (If-Match: ${displayText(etag)}).`);
    }
    return EXIT_OK;
  }
  client.assertAuthenticated();
  await confirmAction(ctx, prompt, `Aborted ${action} for ${id}.`);
  const result = await client.request("POST", `${scenarioPath(id)}/${action}`, {
    jsonBody: authoringBody(jsonBody), ...(etag === null ? {} : { headers: { "If-Match": etag } }),
    allowStatuses: allowValidation,
  });
  if (result.status === 422) {
    return mutationInvalid(ctx, result.body);
  }
  const detail = withResponseEtag(result);
  const needsPull = recordScenarioAction(ctx.io.cwd, id, detail, client.serverUrl, action === "archive" ? etag ?? undefined : undefined);
  if (ctx.global.json) {
    emitJson(result.body);
  } else {
    printValidationIssues(detail);
    out(`${actionVerbs[action]} ${id} -> status=${displayText(detail["status"])}, rev=${displayText(detail["current_rev"])}, etag=${displayText(detail["etag"])}`);
    if (needsPull) {
      out(`Run 'evalctl pull ${id}' to sync local YAML with the server revision.`);
    }
  }
  return EXIT_OK;
}

const summary: OptionSpec = { type: "string", placeholder: "TEXT", description: "Revision change summary" };
const ifMatch: OptionSpec = {
  type: "string",
  placeholder: "ETAG",
  description: "Revision tag (ETag) the change must start from; default: the one saved by pull or push",
};
const dir: OptionSpec = { type: "string", placeholder: "DIR", description: "Target directory", default: "." };
const outPath: OptionSpec = { type: "string", placeholder: "PATH", description: "Output YAML path" };

function command(
  name: string, summaryText: string, args: string, count: number, handler: CommandHandler, options?: Record<string, OptionSpec>,
): CommandSpec {
  return { name, summary: summaryText, usage: name + args, positionals: { min: count, max: count }, handler, options };
}

export const scenarioCommands: readonly CommandSpec[] = [
  command("list", "List scenarios", " [--origin ORIGIN] [--status STATUS] [--twin TWIN] [--family FAMILY] [--tag TAG] [-q TEXT]", 0, list, {
    origin: { type: "string", placeholder: "ORIGIN", choices: originChoices, description: "Where scenarios are managed: git is read-only, server is editable" },
    status: { type: "string", placeholder: "STATUS", choices: statusChoices, description: "Only scenarios in this state" },
    twin: { type: "string", placeholder: "TWIN", description: "Only scenarios for this twin" },
    family: { type: "string", placeholder: "FAMILY", description: "Only scenarios of this family" },
    tag: { type: "string", placeholder: "TAG", description: "Only scenarios with this tag" },
    search: { type: "string", short: "q", placeholder: "TEXT", description: "Free-text search" },
  }),
  command("show", "Show one scenario", " <id> [--yaml]", 1, show, {
    yaml: { type: "boolean", description: "Print only the canonical YAML" },
  }),
  command("new", "Scaffold a scenario YAML file from a server template", " <id> [--template NAME] [--twin TWIN] [--title TEXT] [--out PATH] [--force]", 1, scaffold, {
    template: { type: "string", placeholder: "NAME", description: "Server template name (default: the first template the server offers)" },
    twin: { type: "string", placeholder: "TWIN", description: "Twin the scenario talks to (default: the server's default twin)" },
    title: { type: "string", placeholder: "TEXT", description: "Scenario title" },
    out: { ...outPath, description: "Output file (default: <id>.yaml)" },
    force: { type: "boolean", description: "Overwrite an existing file" },
  }),
  command("pull", "Download a scenario and its screens into a local directory", " <id> [--dir DIR] [--out PATH]", 1, pull, {
    dir, out: outPath,
  }),
  command("validate", "Validate a local scenario file against the server's rules", " <file> [--id ID] [--ack CODE]", 1, validate, {
    id: { type: "string", placeholder: "ID", description: "Existing server scenario being edited" },
    ack,
  }),
  command("push", "Create or update a server scenario from a local file", " <file> [--create | --id ID] [--if-match ETAG] [--ack CODE] [--summary TEXT]", 1, push, {
    id: { type: "string", placeholder: "ID", description: "Target scenario ID" },
    create: { type: "boolean", description: "Create a new server scenario (cannot be combined with --id or --if-match)" },
    ack, summary, "if-match": ifMatch,
  }),
  command("fork", "Fork a Git-managed scenario into an editable server copy", " <git-id> <new-id> [--file PATH]", 2, fork, {
    file: { type: "string", placeholder: "PATH", description: "YAML file overriding the source" },
    summary, ack, dir, out: outPath,
    "no-pull": { type: "boolean", description: "Skip downloading the fork" },
  }),
  command("history", "Show a scenario's revision history", " <id>", 1, history),
  command("diff", "Diff two revisions, or a revision against a local file", " <id> [--from REV] [--to REV] [--local FILE]", 1, diff, {
    from: { type: "string", placeholder: "REV", description: "Older revision: a number or 'current'; with --local, the revision to compare (instead of --to)" },
    to: { type: "string", placeholder: "REV", description: "Newer revision: a number or 'current'; with --local, the revision to compare (instead of --from)" },
    local: { type: "string", placeholder: "FILE", description: "Compare a local YAML file with one server revision (default: the current one)" },
  }),
  command("rollback", "Roll a server scenario back to an earlier revision", " <id> <rev> [--if-match ETAG] [--ack CODE] [--summary TEXT] [--yes]", 2, (ctx) => changeState(ctx, "rollback"), {
    summary, ack, "if-match": ifMatch, yes,
  }),
  command("archive", "Archive a server scenario", " <id> [--if-match ETAG] [--summary TEXT] [--yes]", 1, (ctx) => changeState(ctx, "archive"), {
    summary, "if-match": ifMatch, yes,
  }),
  command("restore", "Restore an archived server scenario", " <id> [--if-match ETAG] [--ack CODE] [--summary TEXT] [--yes]", 1, (ctx) => changeState(ctx, "restore"), {
    summary, ack, "if-match": ifMatch, yes,
  }),
];
