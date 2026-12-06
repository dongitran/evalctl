import {
  ENV_SERVER,
  ENV_TOKEN,
  inspectConfigFile,
  isNonLoopbackHttp,
  normalizeServerUrl,
  resolveToken,
  sameServerOrigin,
} from "../config.js";
import { ApiClient } from "../client.js";
import type { CommandContext, CommandSpec } from "../context.js";
import { CliError, EXIT_AUTH, EXIT_OK, EXIT_RUNTIME } from "../errors.js";
import { displayText, emitJson, errOut, formatTimestamp, out } from "../output.js";
import { PROTOCOL_VERSION } from "../version.js";
import { asArray, asObject, errorMessage, isObject, nonEmptyString, stringList, type JsonObject } from "../util.js";

const MIN_NODE_MAJOR = 22;

function formatIdentity(me: JsonObject): string {
  if (typeof me["auth"] !== "boolean") {
    throw new CliError('Unexpected /api/me response: "auth" field is missing.', { exitCode: EXIT_RUNTIME });
  }
  if (!me["auth"]) {
    return "(auth disabled)";
  }
  return nonEmptyString(me["email"]) ?? "(trusted loopback)";
}

function formatScope(scope: unknown): string {
  if (scope === null || scope === undefined) {
    return "null";
  }
  if (isObject(scope)) {
    if (scope["every"] === true) {
      return "all places";
    }
    if (Array.isArray(scope["places"])) {
      const places = asArray(scope["places"])
        .filter(isObject)
        .map((place) => {
          const community = nonEmptyString(place["community"]) ?? "";
          const channel = nonEmptyString(place["channel"]) ?? "";
          return channel !== "" ? `${community} / #${channel}` : community;
        })
        .filter((item) => item !== "");
      return places.length > 0 ? places.join(", ") : "(none)";
    }
  }
  return JSON.stringify(scope);
}

async function cmdWhoami(ctx: CommandContext): Promise<number> {
  const client = ctx.client();
  const { body: me } = await client.request("GET", "/api/me");
  const identity = formatIdentity(me);
  // The identity answer is what matters; a server without authoring support only costs the permission lines.
  const metaResponse = await client.request("GET", "/api/scenarios/meta", { allowStatuses: [404, 503] });
  const metaOk = metaResponse.status === 200;
  const meta = metaResponse.body;
  if (ctx.global.json) {
    const payload: JsonObject = { me, meta: metaOk ? meta : null };
    if (!metaOk) {
      payload["meta_error"] = meta;
    }
    emitJson(payload);
    return EXIT_OK;
  }
  out(`Email: ${displayText(identity)}`);
  out(`Scope: ${displayText(formatScope(me["scope"]))}`);
  const cfg = ctx.config();
  const savedServer = nonEmptyString(cfg["server"]);
  const savedScope = nonEmptyString(cfg["scope"]);
  if (
    nonEmptyString(ctx.io.env[ENV_TOKEN]) === undefined &&
    savedServer !== undefined &&
    sameServerOrigin(client.serverUrl, savedServer) &&
    savedScope !== undefined
  ) {
    out(`Token scope: ${displayText(savedScope)}`);
  }
  if (metaOk) {
    const place = asObject(meta["place"]);
    out(`Place: ${displayText(place["community"] ?? "")} / #${displayText(place["channel"] ?? "")} (rev ${shortRevision(meta["revision"])})`);
    out(`Permissions: can_edit=${displayText(meta["can_edit"])}, can_run=${displayText(meta["can_run"])}`);
    out(`Eligible twins: ${displayText(stringList(meta["eligible_twins"]).join(", "))}`);
  } else {
    out(`Authoring meta unavailable: ${displayText(meta["message"] ?? meta["error"] ?? "unknown error")}`);
  }
  return EXIT_OK;
}

function shortRevision(value: unknown): string {
  return displayText(value ?? "").slice(0, 8);
}

interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

function printChecks(checks: readonly DoctorCheck[]): void {
  for (const check of checks) {
    out(`[${check.ok ? "PASS" : "FAIL"}] ${check.name}: ${displayText(check.detail)}`);
  }
}

async function cmdDoctor(ctx: CommandContext): Promise<number> {
  const { global: g, io } = ctx;
  const checks: DoctorCheck[] = [];
  let exitCode = EXIT_OK;

  const major = Number(io.nodeVersion.split(".")[0]);
  const nodeOk = Number.isFinite(major) && major >= MIN_NODE_MAJOR;
  checks.push({
    name: "node",
    ok: nodeOk,
    detail: nodeOk ? io.nodeVersion : `${io.nodeVersion} (evalctl needs Node ${MIN_NODE_MAJOR} or newer)`,
  });
  if (!nodeOk) {
    exitCode = EXIT_RUNTIME;
  }

  const perms = inspectConfigFile(ctx.configPath, io.platform);
  checks.push({ name: "config_perms", ok: perms.ok, detail: perms.detail });
  if (!perms.ok) {
    exitCode = EXIT_RUNTIME;
  }

  let cfg: JsonObject = {};
  try {
    cfg = ctx.config();
  } catch (err) {
    checks.push({ name: "config", ok: false, detail: err instanceof CliError ? err.message : errorMessage(err) });
    exitCode = EXIT_RUNTIME;
  }

  const rawServer = nonEmptyString(g.server) ?? nonEmptyString(io.env[ENV_SERVER]) ?? nonEmptyString(cfg["server"]);
  if (rawServer === undefined) {
    checks.push({ name: "server_url", ok: false, detail: "Not configured" });
    if (g.json) {
      emitJson({ ok: false, checks });
    } else {
      printChecks(checks);
    }
    return EXIT_AUTH;
  }

  let serverUrl: string;
  try {
    serverUrl = normalizeServerUrl(rawServer);
  } catch (err) {
    checks.push({ name: "server_url", ok: false, detail: err instanceof CliError ? err.message : errorMessage(err) });
    if (g.json) {
      emitJson({ ok: false, checks });
    } else {
      printChecks(checks);
    }
    return err instanceof CliError ? err.exitCode : EXIT_RUNTIME;
  }
  const token = resolveToken(cfg, serverUrl, io.env);
  if (token === null && isNonLoopbackHttp(serverUrl)) {
    errOut(`Warning: server URL uses unencrypted HTTP (${serverUrl}); credentials and API tokens travel in cleartext. Prefer HTTPS.`);
  }
  const client = new ApiClient(serverUrl, token, io.clientOptions);

  let healthzFailed = false;
  try {
    const { body: health } = await client.request("GET", "/healthz", { requireAuth: false });
    const healthy = health["status"] === "ok";
    checks.push({ name: "healthz", ok: healthy, detail: `status=${displayText(health["status"])}` });
    if (!healthy) {
      healthzFailed = true;
      exitCode = Math.max(exitCode, EXIT_RUNTIME);
    }
  } catch (err) {
    if (!(err instanceof CliError)) {
      throw err;
    }
    healthzFailed = true;
    checks.push({ name: "healthz", ok: false, detail: err.message });
    exitCode = Math.max(exitCode, err.exitCode);
  }

  const envToken = nonEmptyString(io.env[ENV_TOKEN]);
  const savedServer = nonEmptyString(cfg["server"]);
  if (token === null) {
    const savedToken = nonEmptyString(cfg["token"]);
    const originNote =
      envToken === undefined && savedToken !== undefined && savedServer !== undefined && !sameServerOrigin(serverUrl, savedServer)
        ? ` (saved login is for ${savedServer})`
        : "";
    checks.push({ name: "auth", ok: false, detail: `No token configured${originNote}` });
    exitCode = healthzFailed ? Math.max(exitCode, EXIT_RUNTIME) : EXIT_AUTH;
  } else {
    let authOk = false;
    try {
      const { body: me } = await client.request("GET", "/api/me");
      const identity = formatIdentity(me);
      checks.push({ name: "auth", ok: true, detail: `email=${displayText(identity)}` });
      authOk = true;
    } catch (err) {
      if (!(err instanceof CliError)) {
        throw err;
      }
      let extra = "";
      if (err.exitCode === EXIT_AUTH) {
        if (envToken !== undefined) {
          extra = " (from EVALCTL_TOKEN)";
        } else if (typeof cfg["abs_expires"] === "number" && cfg["abs_expires"] * 1000 < Date.now()) {
          extra = ` (saved token expired at ${formatTimestamp(cfg["abs_expires"])}; run 'evalctl login')`;
        }
      }
      checks.push({ name: "auth", ok: false, detail: `${err.message}${extra}` });
      exitCode = err.exitCode === EXIT_AUTH ? err.exitCode : Math.max(exitCode, err.exitCode);
    }
    if (authOk) {
      try {
        const { body: meta } = await client.request("GET", "/api/scenarios/meta");
        checks.push({
          name: "meta",
          ok: true,
          detail:
            `can_edit=${displayText(meta["can_edit"])}, can_run=${displayText(meta["can_run"])}, ` +
            `rev=${shortRevision(meta["revision"])}`,
        });
      } catch (err) {
        if (!(err instanceof CliError)) {
          throw err;
        }
        checks.push({ name: "meta", ok: false, detail: err.message });
        if (exitCode === EXIT_OK) {
          exitCode = err.exitCode;
        }
      }
    }
  }

  if (client.requiredProtocolVersion !== null) {
    checks.push({
      name: "protocol",
      ok: false,
      detail: `server requires CLI protocol v${client.requiredProtocolVersion} (this evalctl implements v${PROTOCOL_VERSION}); upgrade evalctl`,
    });
    exitCode = Math.max(exitCode, EXIT_RUNTIME);
  }

  const overallOk = checks.every((check) => check.ok) && exitCode === EXIT_OK;
  if (g.json) {
    emitJson({ ok: overallOk, checks });
  } else {
    printChecks(checks);
  }
  return exitCode;
}

async function cmdTwins(ctx: CommandContext): Promise<number> {
  const { body: meta } = await ctx.client().request("GET", "/api/scenarios/meta");
  const voiceField = Object.hasOwn(meta, "voices")
    ? "voices"
    : Object.keys(meta).find((name) => /^[a-z][a-z0-9_]*_voices$/.test(name)) ?? "voices";
  const voices = stringList(meta[voiceField]);
  const payload = {
    eligible_twins: stringList(meta["eligible_twins"]),
    default_twin: meta["default_twin"] ?? null,
    families: stringList(meta["families"]),
    text_families: stringList(meta["text_families"]),
    lanes: stringList(meta["lanes"]),
  };
  if (ctx.global.json) {
    emitJson({ ...payload, [voiceField]: voices });
    return EXIT_OK;
  }
  for (const twin of payload.eligible_twins) {
    out(`- ${displayText(twin)}${twin === payload.default_twin ? " (default)" : ""}`);
  }
  out(`Families: ${displayText(payload.families.join(", "))}`);
  out(`Text families: ${displayText(payload.text_families.join(", "))}`);
  out(`Lanes: ${displayText(payload.lanes.join(", "))}`);
  out(`Voices: ${displayText(voices.join(", "))}`);
  return EXIT_OK;
}

export const infoCommands: readonly CommandSpec[] = [
  {
    name: "whoami",
    summary: "Show the signed-in identity, scope and permissions",
    usage: "whoami",
    positionals: { min: 0, max: 0 },
    handler: cmdWhoami,
  },
  {
    name: "doctor",
    summary: "Check Node, config permissions, server health and sign-in",
    usage: "doctor",
    positionals: { min: 0, max: 0 },
    handler: cmdDoctor,
  },
  {
    name: "twins",
    summary: "List eligible twins, families, lanes and voices",
    usage: "twins",
    positionals: { min: 0, max: 0 },
    handler: cmdTwins,
  },
];
