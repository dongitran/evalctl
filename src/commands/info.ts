import { ENV_SERVER, inspectConfigFile, normalizeServerUrl, resolveToken } from "../config.js";
import { ApiClient } from "../client.js";
import type { CommandContext, CommandSpec } from "../context.js";
import { CliError, EXIT_AUTH, EXIT_OK, EXIT_RUNTIME } from "../errors.js";
import { displayText, emitJson, out } from "../output.js";
import { asObject, errorMessage, nonEmptyString, stringList, type JsonObject } from "../util.js";

const MIN_NODE_MAJOR = 22;

async function cmdWhoami(ctx: CommandContext): Promise<number> {
  const client = ctx.client();
  const { body: me } = await client.request("GET", "/api/me");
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
  out(`Email: ${displayText(me["email"] ?? "(trusted loopback)")}`);
  out(`Scope: ${displayText(JSON.stringify(me["scope"] ?? null))}`);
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
  const client = new ApiClient(serverUrl, token, io.clientOptions);

  try {
    const { body: health } = await client.request("GET", "/healthz", { requireAuth: false });
    const healthy = health["status"] === "ok";
    checks.push({ name: "healthz", ok: healthy, detail: `status=${displayText(health["status"])}` });
    if (!healthy) {
      exitCode = Math.max(exitCode, EXIT_RUNTIME);
    }
  } catch (err) {
    if (!(err instanceof CliError)) {
      throw err;
    }
    checks.push({ name: "healthz", ok: false, detail: err.message });
    exitCode = Math.max(exitCode, err.exitCode);
  }

  if (token === null) {
    checks.push({ name: "auth", ok: false, detail: "No token configured" });
    exitCode = EXIT_AUTH;
  } else {
    let authOk = false;
    try {
      const { body: me } = await client.request("GET", "/api/me");
      checks.push({ name: "auth", ok: true, detail: `email=${displayText(me["email"] ?? "(trusted loopback)")}` });
      authOk = true;
    } catch (err) {
      if (!(err instanceof CliError)) {
        throw err;
      }
      checks.push({ name: "auth", ok: false, detail: err.message });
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
