import { createHash, randomBytes } from "node:crypto";
import { splitLinesKeepEnds, unifiedDiff } from "../../src/diff.js";
import { asObject, stringList, type JsonObject } from "../../src/util.js";
import type { RecordedRequest } from "./fake-server.js";

type Origin = "git" | "server";
type ScenarioStatus = "active" | "archived";
type Outcome = "passed" | "failed" | "competing_pipelines";
type Warning = { code: string; field: string; severity: "warning"; message: string; hint?: string };
type Screen = { content: string; origin: Origin; current_rev: number | null };

interface Revision {
  rev: number;
  action: string;
  changed_at: number;
  changed_by: string;
  voice_hash: string | null;
  text_hash: string | null;
  entry_sha256: string;
  etag: string;
  change_summary: string | null;
  yaml_text: string;
}

interface FakeScenario {
  id: string;
  origin: Origin;
  status: ScenarioStatus;
  title: string;
  twin: string;
  family: string;
  tags: string[];
  lanes: string[];
  screens: string[];
  current_rev: number | null;
  yaml_text: string;
  revisions: Revision[];
  base_scenario_id?: string;
}

interface Preview {
  keys: string[];
  parts: JsonObject[];
}
interface Request extends Preview {
  polls: number;
}
type Run = { id: string; lane: string; status: string; title: string; started_at: string; summary: JsonObject; note: string };
type Send = (status: number, body: unknown, headers?: Record<string, string>) => void;

export interface EvaluationState {
  scenarios: Map<string, FakeScenario>;
  screens: Map<string, Screen>;
  meta: { default_twin?: string; templates: Record<string, string> };
  catalogue: { revision: string | null };
  previews: Map<string, Preview>;
  /** Previews whose time is up: launching one answers `409 preview_expired` instead of `preview_missing`. */
  expiredPreviews: Set<string>;
  evalRequests: Map<string, Request>;
  runs: Map<string, { run: Run; cases: JsonObject[] }>;
  idempotencyKeys: Map<string, { id: string; previewId: string }>;
  validationWarnings: Warning[];
  screenWarnings: Warning[];
  metaStatus: number;
  runBlocked: { error: string; message: string } | null;
  /** Whether this dashboard takes the tests a person sends with the request (`inline`). */
  adhocRuns: boolean;
  settleAfterPolls: number;
  outcome: Outcome;
}

const PLACE = { community: "acme", channel: "evals", host: "eval.example.com", channel_id: "alpha" };
const TEMPLATE = [
  "id: alpha",
  "title: Alpha",
  "family: qa",
  "opening: Hi Example Agent, what is in Acme Docs?",
  "scenario: A caller asks one focused question.",
  "",
].join("\n");
const hash = (text: string): string => createHash("sha256").update(text).digest("hex");

function yamlField(yaml: string, key: string): string | undefined {
  const scalar = new RegExp(`^${key}:[ \\t]*(.+?)[ \\t]*$`, "m").exec(yaml)?.[1];
  if (scalar?.startsWith('"')) {
    try {
      const value: unknown = JSON.parse(scalar);
      return typeof value === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  }
  return scalar;
}

function scenarioFromYaml(id: string, yaml: string, origin: Origin, lanes: string[] = ["text"]): FakeScenario {
  const screens = [...yaml.matchAll(/^ +-[ \t]+([a-z0-9-]+\.txt)[ \t]*$/gm)].map((match) => match[1] ?? "");
  return {
    id, origin, lanes, screens, status: "active", tags: [],
    title: yamlField(yaml, "title") ?? id,
    twin: yamlField(yaml, "twin") ?? "Example Agent",
    family: yamlField(yaml, "family") ?? "qa",
    yaml_text: yaml, current_rev: null, revisions: [],
  };
}

function saveRevision(
  scenario: FakeScenario, yaml: string, action: string, email: string, summary: unknown, status: ScenarioStatus,
): void {
  const { id, origin, lanes } = scenario;
  const next = scenarioFromYaml(id, yaml, origin, lanes);
  const rev = (scenario.current_rev ?? 0) + 1;
  const digest = hash(yaml);
  const revision: Revision = {
    rev, action, changed_at: 1_700_000_000 + rev, changed_by: email,
    voice_hash: lanes.includes("voice") ? hash(yaml + "voice") : null, text_hash: hash(yaml + "text"),
    entry_sha256: digest, etag: `"${rev}:${digest}"`, change_summary: typeof summary === "string" ? summary : null, yaml_text: yaml,
  };
  Object.assign(scenario, {
    current_rev: rev, title: next.title, twin: next.twin, family: next.family, screens: next.screens, yaml_text: yaml, status,
  });
  scenario.revisions.push(revision);
}

/** Adds an active scenario, e.g. a second voice scenario so the several-callers test is offered. */
export function addScenario(state: EvaluationState, id: string, lanes: string[], origin: Origin = "server"): void {
  const title = id.charAt(0).toUpperCase() + id.slice(1);
  const scenario = scenarioFromYaml(id, `id: ${id}\ntitle: ${title}\nfamily: qa\n`, origin, lanes);
  if (origin === "server") {
    saveRevision(scenario, scenario.yaml_text, "create", "qa@example.com", "Initial revision", "active");
  }
  state.scenarios.set(id, scenario);
}

export function makeEvaluationState(email: string): EvaluationState {
  const alpha = scenarioFromYaml(
    "alpha", "id: alpha\ntitle: Alpha\nfamily: qa\nreference:\n  screens:\n    - alpha-screen.txt\n", "git", ["voice", "text"],
  );
  alpha.tags = ["smoke"];
  const beta = scenarioFromYaml("beta", "id: beta\ntitle: Beta\nfamily: qa\n", "server");
  beta.tags = ["draft"];
  saveRevision(beta, beta.yaml_text, "create", email, "Initial revision", "active");
  return {
    scenarios: new Map([["alpha", alpha], ["beta", beta]]),
    screens: new Map([["alpha-screen.txt", { content: "Alpha screen\n", origin: "server", current_rev: 1 }]]),
    meta: { default_twin: "Example Agent", templates: { qa: TEMPLATE } },
    catalogue: { revision: "abcdef0123456789abcdef0123456789abcdef01" },
    previews: new Map(),
    expiredPreviews: new Set(),
    evalRequests: new Map(),
    runs: new Map([
      ["run-0001", {
        run: {
          id: "run-0001", lane: "text", status: "passed", title: "Alpha", note: "Alpha", started_at: "2026-01-01T00:00:00Z",
          summary: { passed: 1, total: 1, failed: 0, incomplete: 0 },
        },
        cases: [{ id: "alpha", verdict: "passed", duration_s: 1.5, title: "Alpha" }],
      }],
      ["run/0002", {
        run: {
          id: "run/0002", lane: "voice", status: "failed", title: "Beta", note: "Beta", started_at: "2026-01-02T00:00:00Z",
          summary: { passed: 0, total: 1, failed: 1, incomplete: 0 },
        },
        cases: [{ id: "beta", verdict: "failed", duration_s: 2, title: "Beta" }],
      }],
    ]),
    idempotencyKeys: new Map(),
    validationWarnings: [],
    screenWarnings: [],
    metaStatus: 200,
    runBlocked: null,
    adhocRuns: true,
    settleAfterPolls: 1,
    outcome: "passed",
  };
}

function view(scenario: FakeScenario, detailed = true): JsonObject {
  const latest = scenario.revisions.at(-1);
  const { id, origin, status, title, twin, family, tags, lanes, current_rev, base_scenario_id, yaml_text, screens } = scenario;
  return {
    id, origin, status, title, twin, family, tags, lanes, current_rev,
    etag: latest?.etag ?? null, voice_hash: latest?.voice_hash ?? null, text_hash: latest?.text_hash ?? null,
    ...(base_scenario_id === undefined ? {} : { base_scenario_id, upstream_drifted: false, upstream_deleted: false }),
    ...(detailed ? { yaml_text, body: { id, title, twin, family, reference: { screens } } } : {}),
  };
}

function sendScenario(send: Send, status: number, scenario: FakeScenario): void {
  const etag = scenario.revisions.at(-1)?.etag;
  send(status, view(scenario), {
    ...(etag === undefined ? {} : { ETag: etag }),
    ...(status === 201 ? { Location: `/api/scenarios/${scenario.id}` } : {}),
  });
}

function checkEtag(scenario: FakeScenario, header: string | undefined, send: Send): boolean {
  if (scenario.origin === "git") {
    send(409, { error: "git_read_only", message: "This scenario is Git-managed." });
    return false;
  }
  if (header === undefined || header.trim() === "") {
    send(428, { error: "precondition_required", message: "Send If-Match with the scenario's ETag." });
    return false;
  }
  const etag = scenario.revisions.at(-1)?.etag;
  if (header !== etag) {
    send(409, { error: "etag_mismatch", message: "The scenario changed since it was pulled.", current: view(scenario) },
      etag === undefined ? {} : { ETag: etag });
    return false;
  }
  return true;
}

function validate(state: EvaluationState, yaml: string, data: JsonObject): JsonObject {
  const errors = [];
  for (const field of ["id", "title"]) {
    if (!yamlField(yaml, field)) {
      errors.push({
        code: "missing-field", field, severity: "error", message: `The ${field} field is required.`, hint: `Add a ${field}: line.`,
      });
    }
  }
  const warnings = state.validationWarnings;
  const acks = stringList(data["ack_warnings"]);
  const unacked = warnings.filter((warning) => !acks.includes(warning.code));
  return {
    ok: errors.length === 0, can_save: errors.length === 0 && unacked.length === 0, errors, warnings, unacked_warnings: unacked,
    twin: yamlField(yaml, "twin") ?? state.meta.default_twin, lanes: ["text"],
    voice_hash: null, text_hash: hash(yaml + "text"), yaml_text: yaml,
  };
}

function sendValidationError(send: Send, result: JsonObject): void {
  send(422, {
    ...result,
    ...(result["ok"] === true
      ? { error: "warnings_unacknowledged", message: "Acknowledge the listed warnings." }
      : { error: "validation_failed", message: "Scenario validation failed." }),
  });
}

function filteredScenarios(state: EvaluationState, query: Record<string, string>, defaultOrigin: string): FakeScenario[] {
  const origin = query["origin"] ?? defaultOrigin;
  const status = query["status"] ?? "active";
  const search = query["q"]?.toLowerCase() ?? "";
  return [...state.scenarios.values()].filter((s) =>
    (origin === "all" || s.origin === origin) && (status === "all" || s.status === status) &&
    (query["twin"] === undefined || s.twin === query["twin"]) && (query["family"] === undefined || s.family === query["family"]) &&
    (query["tag"] === undefined || s.tags.includes(query["tag"])) &&
    (s.id.includes(search) || s.title.toLowerCase().includes(search)));
}

function handleScenario(
  state: EvaluationState, scenario: FakeScenario, sub: string | undefined, arg: string | undefined,
  request: RecordedRequest, email: string, needWriter: () => boolean, send: Send,
): void {
  const { method, headers, query } = request;
  const data = asObject(request.body);
  const notFound = (): void => send(404, { error: "not_found", message: "Revision not found." });
  if (method === "GET") {
    if (sub === undefined) {
      sendScenario(send, 200, scenario);
      return;
    }
    if (scenario.origin === "git") {
      send(409, { error: "git_read_only", message: "Git scenarios have no server revisions." });
      return;
    }
    if (sub === "revisions") {
      if (arg === undefined) {
        const revisions = [...scenario.revisions].reverse().map(({ yaml_text: _yaml, ...rest }) => ({ scenario_id: scenario.id, ...rest }));
        send(200, { scenario_id: scenario.id, revisions });
      } else {
        const revision = scenario.revisions.find((item) => item.rev === Number(arg));
        if (revision === undefined) {
          notFound();
        } else {
          send(200, { scenario_id: scenario.id, ...revision }, { ETag: revision.etag });
        }
      }
      return;
    }
    if (sub === "diff") {
      const current = scenario.current_rev ?? 1;
      const to = query["to"] === "current" ? current : Number(query["to"] ?? current);
      const from = query["from"] === "current" ? current : Number(query["from"] ?? Math.max(1, to - 1));
      const fromYaml = scenario.revisions.find((item) => item.rev === from)?.yaml_text;
      const toYaml = scenario.revisions.find((item) => item.rev === to)?.yaml_text;
      if (fromYaml === undefined || toYaml === undefined) {
        notFound();
        return;
      }
      const diff = unifiedDiff(splitLinesKeepEnds(fromYaml), splitLinesKeepEnds(toYaml),
        `${scenario.id}@rev-${from}.yaml`, `${scenario.id}@rev-${to}.yaml`);
      send(200, { scenario_id: scenario.id, from_rev: from, to_rev: to, changed: diff !== "", diff, from_yaml: fromYaml, to_yaml: toYaml });
      return;
    }
    notFound();
    return;
  }
  if (!needWriter()) {
    return;
  }
  if (method === "POST" && sub === "fork") {
    if (scenario.origin !== "git") {
      send(409, { error: "not_git_scenario", message: "Choose a Git scenario to fork." });
      return;
    }
    const id = data["new_id"];
    if (typeof id === "string" && state.scenarios.has(id)) {
      sendIdCollision(state, id, send);
      return;
    }
    if (typeof id !== "string") {
      send(422, { error: "validation_failed", message: "Choose a new scenario ID." });
      return;
    }
    const yaml = (typeof data["yaml"] === "string" ? data["yaml"] : scenario.yaml_text).replace(/^id:.*$/m, `id: ${id}`);
    const validation = validate(state, yaml, data);
    if (data["dry_run"] === true) {
      send(validation["ok"] === true ? 200 : 422, { dry_run: true, source_id: scenario.id, new_id: id, validation });
    } else if (validation["can_save"] !== true) {
      sendValidationError(send, validation);
    } else {
      const fork = scenarioFromYaml(id, yaml, "server", scenario.lanes);
      fork.base_scenario_id = scenario.id;
      saveRevision(fork, yaml, "fork", email, data["summary"], "active");
      state.scenarios.set(id, fork);
      sendScenario(send, 201, fork);
    }
    return;
  }
  if (!checkEtag(scenario, headers["if-match"], send)) {
    return;
  }
  let yaml = scenario.yaml_text;
  let status = scenario.status;
  let action: string;
  if (method === "PUT" && sub === undefined) {
    yaml = typeof data["yaml"] === "string" ? data["yaml"] : "";
    action = "update";
  } else if (method === "POST" && sub === "rollback") {
    const revision = scenario.revisions.find((item) => item.rev === data["rev"]);
    if (revision === undefined) {
      notFound();
      return;
    }
    yaml = revision.yaml_text;
    action = sub;
  } else if (method === "POST" && (sub === "archive" || sub === "restore")) {
    status = sub === "archive" ? "archived" : "active";
    action = sub;
  } else {
    notFound();
    return;
  }
  if (action !== "archive") {
    const result = validate(state, yaml, data);
    // Updates, rollbacks and restores all require every warning to be acknowledged before saving.
    if (result["can_save"] !== true) {
      sendValidationError(send, result);
      return;
    }
  }
  if ((action === "update" && scenario.status === "archived") ||
      ((action === "archive" || action === "restore") && scenario.status === status)) {
    send(409, { error: "conflict", message: "This scenario is already in that state." });
    return;
  }
  saveRevision(scenario, yaml, action, email, data["summary"], status);
  sendScenario(send, 200, scenario);
}

function screenView(state: EvaluationState, name: string, screen: Screen, detail: boolean): JsonObject {
  const usedBy = [...state.scenarios.values()].filter((s) => s.status === "active" && s.screens.includes(name)).map((s) => s.id);
  return {
    name, origin: screen.origin, current_rev: screen.current_rev, sha256: hash(screen.content), size_bytes: Buffer.byteLength(screen.content),
    used_by: usedBy, referenced_by: usedBy,
    ...(detail ? { content: screen.content, warnings: state.screenWarnings } : {}),
  };
}

/** The two ways the real server refuses a new scenario ID that is taken: by a Git scenario, or by a server one (archived too). */
function sendIdCollision(state: EvaluationState, id: string, send: Send): void {
  if (state.scenarios.get(id)?.origin === "git") {
    send(409, { error: "git_id_collision", message: `Scenario id '${id}' is already used by a Git scenario.` });
  } else {
    send(409, { error: "duplicate_id", message: `Scenario id '${id}' is already in use (including archived).` });
  }
}

function handleScreen(state: EvaluationState, name: string, request: RecordedRequest, needWriter: () => boolean, send: Send): void {
  const screen = state.screens.get(name);
  if (request.method === "GET") {
    if (screen === undefined) {
      send(404, { error: "screen_not_found", message: "Screen not found." });
    } else {
      send(200, screenView(state, name, screen, true));
    }
    return;
  }
  if (!needWriter()) {
    return;
  }
  if (screen?.origin === "git") {
    // Like the real server: an upload is a name collision with the Git screen, a deletion is a plain read-only refusal.
    send(409, request.method === "PUT"
      ? { error: "git_screen_collision", message: "This screen name belongs to a Git screen and cannot be modified on the server." }
      : { error: "git_read_only", message: "This screen is Git-managed." });
    return;
  }
  if (request.method === "PUT") {
    const content = asObject(request.body)["content"];
    if (typeof content !== "string" || content.trim() === "") {
      send(422, { error: "validation_failed", message: "Provide screen content." });
      return;
    }
    const saved: Screen = { content, origin: "server", current_rev: (screen?.current_rev ?? 0) + 1 };
    state.screens.set(name, saved);
    send(200, screenView(state, name, saved, true));
    return;
  }
  if (screen === undefined) {
    send(404, { error: "screen_not_found", message: "Screen not found." });
    return;
  }
  const stored = screenView(state, name, screen, false);
  const referencing = stringList(stored["used_by"]);
  if (referencing.length > 0) {
    send(409, { error: "screen_in_use", message: "The screen is still referenced by an active scenario.", scenarios: referencing });
  } else {
    state.screens.delete(name);
    send(200, { deleted: name, current_rev: screen.current_rev, sha256: stored["sha256"] });
  }
}

function variants(state: EvaluationState): JsonObject[] {
  return [...state.scenarios.values()].filter((s) => s.status === "active").flatMap((s) => s.lanes.map((lane) => ({
    key: `${lane}:${s.id}`, id: s.id, lane, twin: s.twin, title: s.title,
  })));
}

const GROUP_KEY = "group:concurrent";
const ROSTER = ["caller-1", "caller-2", "caller-3", "caller-4"];
const DEFAULT_GROUP = ["alpha", "gamma", "delta", "epsilon"];

/** The several-callers test as the catalogue offers it: from two voice scenarios up, never more callers than scenarios. */
function groupOffer(state: EvaluationState): JsonObject | null {
  const ids = variants(state).filter((variant) => variant["lane"] === "voice").map((variant) => String(variant["id"]));
  if (ids.length < 2) {
    return null;
  }
  return {
    key: GROUP_KEY, roster: ROSTER, ids, defaults: DEFAULT_GROUP.filter((id) => ids.includes(id)),
    min_callers: 2, max_callers: Math.min(ROSTER.length, ids.length),
  };
}

function refuseGroup(send: Send, message: string, detail: string[] = []): void {
  send(422, { error: "group", message, detail });
}

/** The server's rules for the callers-at-once test; the callers it returns, or undefined after the refusal was sent. */
function playableGroup(state: EvaluationState, group: unknown, send: Send): string[] | undefined {
  const offer = groupOffer(state);
  if (offer === null) {
    refuseGroup(send, "The callers-at-once test is not offered at this revision.");
    return undefined;
  }
  const ids = asObject(group)["ids"];
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
    refuseGroup(send, "The ids of the callers-at-once test are a list of scenario ids, one for each caller.");
    return undefined;
  }
  const callers = ids as string[];
  const [low, high] = [Number(offer["min_callers"]), Number(offer["max_callers"])];
  if (callers.length < low || callers.length > high) {
    refuseGroup(send, `${callers.length} callers: from ${low} to ${high} callers can call at once.`);
    return undefined;
  }
  const again = [...new Set(callers.filter((id) => callers.filter((other) => other === id).length > 1))].sort();
  if (again.length > 0) {
    refuseGroup(send, `a scenario is played by one caller only: ${again.join(", ")} named twice`);
    return undefined;
  }
  const unplayable = callers.filter((id) => !stringList(offer["ids"]).includes(id));
  if (unplayable.length > 0) {
    refuseGroup(send, `A caller plays a voice test of the catalogue, not ${unplayable.join(", ")}.`, unplayable);
    return undefined;
  }
  return callers;
}

/** An ad-hoc run: the tests travel with the request, the server names them and nothing of them is stored. */
function previewSent(state: EvaluationState, data: JsonObject, send: Send): void {
  if (data["keys"] !== undefined || data["group"] !== undefined) {
    send(422, { error: "inline_with_selection", message: "Send tests of your own, or choose from the catalogue, not both." });
    return;
  }
  if (!state.adhocRuns) {
    send(503, { error: "adhoc_disabled", message: "This dashboard runs no tests sent with the request." });
    return;
  }
  const documents = stringList(data["inline"]);
  if (documents.length === 0 || documents.length > 5) {
    send(422, { error: "invalid_inline", message: "An ad-hoc run takes between one and five tests." });
    return;
  }
  const lane = data["lane"] === "voice" ? "voice" : "text";
  const ids = documents.map((document, index) => {
    const named = (yamlField(document, "id") ?? "test").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    return `adhoc-${named === "" ? "test" : named}-000${index + 1}`;
  });
  const keys = ids.map((id) => `${lane}:${id}`);
  const parts = [{ lane, twin: "Example Agent", mode: "single", ids, hub: false, estimated_s: 20 }];
  const id = randomBytes(16).toString("hex");
  state.previews.set(id, { keys, parts });
  send(200, {
    preview_id: id, revision: state.catalogue.revision, place: PLACE,
    items: keys.map((key, index) => ({ key, id: ids[index], lane, twin: "Example Agent", title: ids[index] })),
    parts,
    inline: { ids, screens: Object.keys(asObject(data["screens"])).sort() },
    counts: {
      tests: keys.length, voice_calls: lane === "voice" ? keys.length : 0, written: lane === "text" ? keys.length : 0,
      jobs: parts.length, sparse: false,
    },
    can_run: state.runBlocked === null, run_blocked: state.runBlocked,
  });
}

function preview(state: EvaluationState, data: JsonObject, send: Send): void {
  if (data["revision"] !== state.catalogue.revision) {
    send(409, { error: "catalogue_changed", message: "The catalogue changed." });
    return;
  }
  if (data["inline"] !== undefined) {
    previewSent(state, data, send);
    return;
  }
  const keys = [...new Set(stringList(data["keys"]))];
  const callers = data["group"] === undefined ? [] : playableGroup(state, data["group"], send);
  if (callers === undefined) {
    return;
  }
  const byKey = new Map(variants(state).map((variant) => [variant["key"], variant]));
  const selected = keys.map((key) => byKey.get(key));
  if ((keys.length === 0 && callers.length === 0) || selected.some((item) => item === undefined)) {
    send(422, { error: "unknown_keys", message: "Choose known evaluation keys." });
    return;
  }
  const single = ["voice", "text"].flatMap((lane) => {
    const ids = selected.filter((item) => item?.["lane"] === lane).map((item) => item?.["id"]);
    return ids.length === 0 ? [] : [{
      lane, twin: "Example Agent", mode: "single", ids, hub: lane === "voice" && data["hub"] === true, estimated_s: 30,
    }];
  });
  const parts = callers.length === 0 ? single : [
    ...single,
    { lane: "voice", twin: "Example Agent", mode: "group", ids: callers, hub: data["hub"] === true, estimated_s: 60 },
  ];
  const items = callers.length === 0 ? selected : [
    ...selected,
    {
      key: GROUP_KEY, lane: "voice", twin: "Example Agent", ids: callers, callers: callers.length,
      assignments: callers.map((id, index) => ({ caller: ROSTER[index], id })),
    },
  ];
  const allKeys = callers.length === 0 ? keys : [...keys, GROUP_KEY];
  const id = randomBytes(16).toString("hex");
  state.previews.set(id, { keys: allKeys, parts });
  send(200, {
    preview_id: id, revision: state.catalogue.revision, place: PLACE, items, parts,
    counts: { tests: allKeys.length, voice_calls: keys.filter((key) => key.startsWith("voice:")).length + callers.length,
      written: keys.filter((key) => key.startsWith("text:")).length, jobs: parts.length, sparse: false },
    can_run: state.runBlocked === null, run_blocked: state.runBlocked,
  });
}

function launch(state: EvaluationState, request: RecordedRequest, send: Send): void {
  const key = request.headers["idempotency-key"];
  const previewId = asObject(request.body)["preview_id"];
  if (typeof key !== "string" || key === "") {
    send(400, { error: "idempotency_key_required", message: "Supply an Idempotency-Key." });
    return;
  }
  const accepted = (status: number, id: string): void => send(status, { id, url: `/#/eval-request/${id}` }, {
    Location: `/api/eval-requests/${id}`,
  });
  const prior = state.idempotencyKeys.get(key);
  if (prior !== undefined) {
    if (prior.previewId === previewId) {
      accepted(200, prior.id);
    } else {
      send(409, { error: "conflict", message: "The idempotency key belongs to a different preview." });
    }
    return;
  }
  const saved = typeof previewId === "string" ? state.previews.get(previewId) : undefined;
  if (typeof previewId !== "string" || saved === undefined) {
    send(409, { error: "preview_missing", message: "There is no such preview of yours: review the selection again." });
    return;
  }
  if (state.expiredPreviews.has(previewId)) {
    send(409, { error: "preview_expired", message: "The preview has expired: review the selection again." });
    return;
  }
  const id = randomBytes(16).toString("hex");
  state.idempotencyKeys.set(key, { id, previewId });
  state.evalRequests.set(id, { ...saved, polls: 0 });
  accepted(202, id);
}

function requestView(state: EvaluationState, id: string, send: Send): void {
  const request = state.evalRequests.get(id);
  if (request === undefined) {
    send(404, { error: "not_found", message: "No such evaluation request." });
    return;
  }
  request.polls += 1;
  const settled = request.polls > state.settleAfterPolls;
  const competing = settled && state.outcome === "competing_pipelines";
  send(200, {
    id, revision: state.catalogue.revision, place: PLACE,
    items: request.keys.map((key) => ({
      key, state: competing ? "unconfirmed" : settled ? "done" : "running",
      verdict: settled && !competing ? state.outcome : null, ci: null,
      reason: competing ? "competing_pipelines" : null, report: settled && !competing ? { run: "run-0001" } : null,
    })),
    parts: request.parts.map((part) => ({
      ...part, state: competing ? "unconfirmed" : "submitted", detail: competing ? "competing_pipelines" : null,
    })),
  });
}

export function handleEvaluation(
  state: EvaluationState, request: RecordedRequest, email: string, writer: boolean, needWriter: () => boolean, send: Send,
): void {
  const { method, path, query } = request;
  const data = asObject(request.body);
  const revision = state.catalogue.revision;
  if (method === "GET" && path === "/api/scenarios/meta") {
    if (state.metaStatus !== 200) {
      send(state.metaStatus, { error: "not_found", message: "Authoring is not available here." });
    } else {
      send(200, {
        revision, fresh: true, place: PLACE,
        eligible_twins: ["Example Agent", "Beta Agent"], families: ["qa", "screen"], text_families: ["qa"], lanes: ["voice", "text"],
        max_voice_turns: 12, max_title_len: 120, screens_max_chars: 60_000,
        example_voices: ["Alpha", "Beta"], can_edit: writer, can_run: writer && state.runBlocked === null,
        bundle_pull_configured: false, ...state.meta,
      });
    }
  } else if (method === "GET" && path === "/api/catalogue") {
    send(200, { ...state.catalogue, variants: variants(state), group: groupOffer(state), place: PLACE, can_run: writer, can_edit: writer });
  } else if (method === "GET" && path === "/api/scenarios") {
    const found = filteredScenarios(state, query, "all");
    send(200, { revision, fresh: true, place: PLACE, count: found.length, scenarios: found.map((s) => view(s, false)) });
  } else if (method === "GET" && path === "/api/scenarios/export") {
    const found = filteredScenarios(state, query, "server");
    const byId = new Map(found.map((s) => [s.id, s]));
    const chosen = query["ids"] === undefined ? found : query["ids"].split(",").flatMap((id) => byId.get(id) ?? []);
    const yaml = chosen.map((s) => s.yaml_text.trimEnd().split("\n").map((line, index) =>
      (index === 0 ? "- " : "  ") + line,
    ).join("\n")).join("\n\n");
    send(200, { revision, count: chosen.length, ids: chosen.map((s) => s.id),
      yaml: yaml === "" ? "[]\n" : yaml + "\n", scenarios: chosen.map((s) => view(s)["body"]) });
  } else if (method === "POST" && path === "/api/scenarios/validate") {
    const result = validate(state, typeof data["yaml"] === "string" ? data["yaml"] : "", data);
    send(result["ok"] === true ? 200 : 422, result);
  } else if (method === "POST" && path === "/api/scenarios") {
    if (needWriter()) {
      const yaml = typeof data["yaml"] === "string" ? data["yaml"] : "";
      const result = validate(state, yaml, data);
      const id = yamlField(yaml, "id");
      if (id === undefined || result["can_save"] !== true) {
        sendValidationError(send, result);
      } else if (state.scenarios.has(id)) {
        sendIdCollision(state, id, send);
      } else {
        const scenario = scenarioFromYaml(id, yaml, "server");
        saveRevision(scenario, yaml, "create", email, data["summary"], "active");
        state.scenarios.set(id, scenario);
        sendScenario(send, 201, scenario);
      }
    }
  } else if (path.startsWith("/api/scenarios/")) {
    const [, , , rawId, sub, arg] = path.split("/");
    const scenario = state.scenarios.get(decodeURIComponent(rawId ?? ""));
    if (scenario === undefined) {
      send(404, { error: "not_found", message: "Scenario not found." });
    } else {
      handleScenario(state, scenario, sub, arg, request, email, needWriter, send);
    }
  } else if (method === "GET" && path === "/api/screens") {
    const screens = [...state.screens].map(([name, screen]) => screenView(state, name, screen, false));
    send(200, { revision, count: screens.length, screens });
  } else if (path.startsWith("/api/screens/")) {
    handleScreen(state, decodeURIComponent(path.slice("/api/screens/".length)), request, needWriter, send);
  } else if (method === "POST" && path === "/api/eval-requests/preview") {
    if (needWriter()) {
      preview(state, data, send);
    }
  } else if (method === "POST" && path === "/api/eval-requests") {
    if (needWriter()) {
      launch(state, request, send);
    }
  } else if (method === "GET" && path.startsWith("/api/eval-requests/")) {
    requestView(state, path.slice("/api/eval-requests/".length), send);
  } else if (method === "GET" && path === "/api/runs") {
    const lane = query["lane"] ?? "all";
    const status = query["status"] ?? "all";
    const search = query["q"]?.toLowerCase() ?? "";
    const offset = Math.max(0, Number(query["offset"] ?? 0));
    const limit = Math.max(1, Math.min(200, Number(query["limit"] ?? 50)));
    const all = [...state.runs.values()].map(({ run }) => run)
      .filter((run) => (lane === "all" || run.lane === lane) && (status === "all" || run.status === status) &&
        (run.id.includes(search) || run.note.toLowerCase().includes(search)));
    send(200, { runs: all.slice(offset, offset + limit), total: all.length });
  } else if (method === "GET" && path.startsWith("/api/runs/")) {
    const run = state.runs.get(decodeURIComponent(path.slice("/api/runs/".length)));
    if (run === undefined) {
      send(404, { error: `Run not found: ${decodeURIComponent(path.slice("/api/runs/".length))}` });
    } else {
      send(200, run);
    }
  } else {
    send(404, { error: "Not found" });
  }
}
