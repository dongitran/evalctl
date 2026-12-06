import { ApiClient } from "../client.js";
import {
  configPermWarning,
  isNonLoopbackHttp,
  resolveServer,
  resolveToken,
  sameServerOrigin,
  saveConfig,
  withoutTokenFields,
  ENV_TOKEN,
  ENV_SERVER,
  TOKEN_CONFIG_KEYS,
  normalizeServerUrl,
} from "../config.js";
import type { CommandContext, CommandSpec } from "../context.js";
import { confirmAction, yes } from "./common.js";
import { CliError, EXIT_AUTH, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION } from "../errors.js";
import { displayText, emitJson, errOut, formatTable, formatTimestamp, out } from "../output.js";
import { promptLine, promptPassword, readStdin, type PromptIO } from "../prompt.js";
import { asArray, isObject, nonEmptyString, utcNowIso, type JsonObject } from "../util.js";

function promptIO(ctx: CommandContext): PromptIO {
  return { input: ctx.io.stdin, output: ctx.io.promptOutput };
}

function positiveInt(flag: string, raw: string): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    throw new CliError(`--${flag} must be a positive whole number.`, { exitCode: EXIT_VALIDATION });
  }
  return value;
}

function requireField(res: JsonObject, key: string): string {
  const value = res[key];
  if (typeof value !== "string" || value === "") {
    throw new CliError(`Unexpected login response: "${key}" is missing.`, { exitCode: EXIT_RUNTIME });
  }
  return value;
}

/** `login`: trades email and password for an API token and saves it, never the password, in the config file. */
export async function cmdLogin(ctx: CommandContext): Promise<number> {
  const { global: g, io } = ctx;
  const cfg = ctx.config();
  const serverUrl = resolveServer(g.server, cfg, io.env);
  if (isNonLoopbackHttp(serverUrl)) {
    errOut(
      `Warning: logging in over unencrypted HTTP (${serverUrl}); credentials and API tokens travel in cleartext. Prefer HTTPS.`,
    );
  }

  const ttlHoursRaw = ctx.opt("ttl-hours");
  const ttlSecondsRaw = ctx.opt("ttl-s");
  if (ttlHoursRaw !== undefined && ttlSecondsRaw !== undefined) {
    throw new CliError("Pass either --ttl-hours or --ttl-s, not both.", { exitCode: EXIT_VALIDATION });
  }
  let ttlSeconds: number | undefined;
  if (ttlSecondsRaw !== undefined) {
    ttlSeconds = positiveInt("ttl-s", ttlSecondsRaw);
  } else if (ttlHoursRaw !== undefined) {
    const hours = Number(ttlHoursRaw);
    if (ttlHoursRaw.trim() === "" || !Number.isFinite(hours) || hours <= 0) {
      throw new CliError("--ttl-hours must be a positive finite number.", { exitCode: EXIT_VALIDATION });
    }
    ttlSeconds = Math.max(1, Math.round(hours * 3600));
    // 1e308 hours overflows to Infinity, which JSON writes as null: the server would then quietly use its default.
    if (!Number.isSafeInteger(ttlSeconds)) {
      throw new CliError("--ttl-hours must be a positive number of hours that fits in whole seconds.", { exitCode: EXIT_VALIDATION });
    }
  }
  const idleRaw = ctx.opt("idle-s");
  const idleSeconds = idleRaw === undefined ? undefined : positiveInt("idle-s", idleRaw);
  const scope = ctx.opt("scope") ?? "read_write";
  const label = ctx.opt("label") ?? `evalctl@${io.hostname()}`.slice(0, 64);

  if (g.dryRun) {
    const plan: JsonObject = {
      ok: true,
      dry_run: true,
      action: "login",
      server: serverUrl,
      email: nonEmptyString(ctx.opt("email")) ?? null,
      scope,
      label,
      ttl_s: ttlSeconds ?? null,
      idle_s: idleSeconds ?? null,
      config_path: ctx.configPath,
    };
    if (g.json) {
      emitJson(plan);
    } else {
      out(`Dry run: would log in to ${displayText(serverUrl)} as ${displayText(plan["email"] ?? "(email prompted)")} with scope ${scope}.`);
      out(`Dry run: would save the token in ${ctx.configPath}; nothing was sent.`);
    }
    return EXIT_OK;
  }

  let email = nonEmptyString(ctx.opt("email"));
  if (email === undefined) {
    if (io.stdin.isTTY !== true) {
      throw new CliError("Pass --email when stdin is not interactive.", { exitCode: EXIT_VALIDATION });
    }
    if (ctx.flag("password-stdin")) {
      throw new CliError("Pass --email when using --password-stdin.", { exitCode: EXIT_VALIDATION });
    }
    email = (await promptLine("Email: ", promptIO(ctx))).trim();
  }
  const password = ctx.flag("password-stdin") ? await readStdin(io.stdin) : await promptPassword("Password: ", promptIO(ctx));
  if (email === "" || password === "") {
    throw new CliError("Email and password are required.", { exitCode: EXIT_VALIDATION });
  }

  const payload: JsonObject = { email, password, scope, label };
  if (ttlSeconds !== undefined) {
    payload["ttl_s"] = ttlSeconds;
  }
  if (idleSeconds !== undefined) {
    payload["idle_s"] = idleSeconds;
  }
  const anonymous = new ApiClient(serverUrl, null, io.clientOptions);
  let res: JsonObject;
  try {
    ({ body: res } = await anonymous.request("POST", "/api/tokens", { jsonBody: payload, requireAuth: false }));
  } catch (err) {
    if (err instanceof CliError && err.payload["error"] === "token_limit_reached") {
      throw new CliError(
        `${err.message} Run 'evalctl tokens list' and 'evalctl tokens revoke <id>' (or 'evalctl tokens revoke-all') to free a slot.`,
        { exitCode: err.exitCode, payload: err.payload, retryable: err.retryable, retryAfter: err.retryAfter },
      );
    }
    throw err;
  }

  const token = requireField(res, "token");
  let saved: JsonObject;
  try {
    saved = {
      ...cfg,
      server: serverUrl,
      token,
      token_id: requireField(res, "token_id"),
      email: requireField(res, "email"),
      scope: requireField(res, "scope"),
      label: res["label"] ?? label,
      abs_expires: res["abs_expires"] ?? null,
      idle_seconds: res["idle_seconds"] ?? null,
      saved_at: utcNowIso(),
    };
    delete saved["password"];
    saveConfig(ctx.configPath, saved);
  } catch (err) {
    // A token nobody can read back would live on the server unused; take it away again before reporting.
    await new ApiClient(serverUrl, token, io.clientOptions)
      .request("DELETE", "/api/tokens/current", { allowStatuses: [401] })
      .catch(() => undefined);
    throw err;
  }

  const summary: JsonObject = { ...res, server: serverUrl, config_path: ctx.configPath };
  delete summary["token"];
  if (g.json) {
    emitJson(summary);
  } else {
    out(`Logged in as ${displayText(saved["email"])} (${displayText(saved["scope"])}) on ${serverUrl}`);
    out(`Token: ${displayText(saved["token_id"])} (prefix ${displayText(res["prefix"])}), expires ${formatTimestamp(saved["abs_expires"])}`);
    out(`Saved config: ${ctx.configPath}`);
    const warning = configPermWarning(ctx.configPath, io.platform);
    if (warning !== null) {
      errOut(`Note: ${warning}`);
    }
  }
  return EXIT_OK;
}

/** `logout`: revokes the token on the server and removes it from the config file. */
export async function cmdLogout(ctx: CommandContext): Promise<number> {
  const { global: g, io } = ctx;
  const localOnly = ctx.flag("local");
  const cfg = ctx.config();
  const rawServer = nonEmptyString(g.server) ?? nonEmptyString(io.env[ENV_SERVER]) ?? nonEmptyString(cfg["server"]);
  const serverUrl = rawServer === undefined ? null : normalizeServerUrl(rawServer);
  const envToken = nonEmptyString(io.env[ENV_TOKEN]);
  const token = serverUrl === null ? null : resolveToken(cfg, serverUrl, io.env);
  const savedServer = nonEmptyString(cfg["server"]);
  // The saved login is cleared only when this run is about that login: never by an environment token or another server.
  const clearsSavedLogin =
    envToken === undefined && (serverUrl === null || (savedServer !== undefined && sameServerOrigin(serverUrl, savedServer)));
  const hasSavedTokenFields = TOKEN_CONFIG_KEYS.some((key) => key in cfg);

  if (g.dryRun) {
    const info = {
      ok: true,
      dry_run: true,
      server: serverUrl,
      would_revoke_server: !localOnly && token !== null && serverUrl !== null,
      would_clear_config: clearsSavedLogin && hasSavedTokenFields,
    };
    if (g.json) {
      emitJson(info);
    } else {
      out(
        `Dry run: would logout on ${serverUrl ?? "local config"} ` +
          `(revoke_server=${String(info.would_revoke_server)}, clear_config=${String(info.would_clear_config)}).`,
      );
    }
    return EXIT_OK;
  }

  let serverRevoked = false;
  let note = "";
  if (localOnly) {
    note =
      token !== null || (clearsSavedLogin && hasSavedTokenFields)
        ? "Skipped server revocation (--local); the token may remain active on the server until expiry."
        : "No active token configured.";
  } else if (token !== null && serverUrl !== null) {
    const client = new ApiClient(serverUrl, token, io.clientOptions);
    try {
      const { status } = await client.request("DELETE", "/api/tokens/current", { allowStatuses: [401] });
      if (status === 200) {
        serverRevoked = true;
      } else {
        note = "Token was already expired or revoked on server.";
      }
    } catch (err) {
      if (err instanceof CliError && clearsSavedLogin && hasSavedTokenFields) {
        throw new CliError(`${err.message} Pass --local to clear the saved login locally without contacting the server.`, {
          exitCode: err.exitCode,
          payload: err.payload,
          retryable: err.retryable,
          retryAfter: err.retryAfter,
        });
      }
      throw err;
    }
  } else if (token === null) {
    note = "No active token configured.";
  }

  let configCleared = false;
  if (clearsSavedLogin) {
    const { config, removed } = withoutTokenFields(cfg);
    if (removed) {
      saveConfig(ctx.configPath, config);
      configCleared = true;
    }
  }

  const result: JsonObject = { ok: true, server_revoked: serverRevoked, config_cleared: configCleared };
  if (note !== "") {
    result["note"] = note;
  }
  if (g.json) {
    emitJson(result);
  } else if (serverRevoked && configCleared) {
    out("Logged out; server token revoked and local config cleared.");
  } else if (serverRevoked) {
    out("Logged out; server token revoked (local config left intact).");
  } else {
    out(`Logged out locally. ${note}`.trim());
  }
  return EXIT_OK;
}

async function tokensList(ctx: CommandContext): Promise<number> {
  const client = ctx.client();
  const { body } = await client.request("GET", "/api/tokens");
  if (ctx.global.json) {
    emitJson(body);
    return EXIT_OK;
  }
  const tokens = asArray(body["tokens"]).filter(isObject);
  if (tokens.length === 0) {
    out("No active API tokens.");
    return EXIT_OK;
  }
  const rows = tokens.map((t) => [
    t["token_id"],
    t["prefix"],
    t["scope"],
    t["label"] === "" ? "-" : (t["label"] ?? "-"),
    formatTimestamp(t["last_used"]),
    formatTimestamp(t["abs_expires"]),
  ]);
  out(formatTable(["TOKEN_ID", "PREFIX", "SCOPE", "LABEL", "LAST_USED", "EXPIRES"], rows));
  const cfg = ctx.config();
  const savedServer = nonEmptyString(cfg["server"]);
  const savedTokenId = nonEmptyString(cfg["token_id"]);
  if (
    nonEmptyString(ctx.io.env[ENV_TOKEN]) === undefined &&
    savedServer !== undefined &&
    sameServerOrigin(client.serverUrl, savedServer) &&
    savedTokenId !== undefined &&
    tokens.some((t) => t["token_id"] === savedTokenId)
  ) {
    out(`Current login: ${displayText(savedTokenId)}`);
  }
  return EXIT_OK;
}

async function tokensRevoke(ctx: CommandContext): Promise<number> {
  const tokenId = nonEmptyString(ctx.positionals[0]);
  if (tokenId === undefined) {
    throw new CliError("Pass the ID of the token to revoke (see 'tokens list').", { exitCode: EXIT_VALIDATION });
  }
  if (ctx.global.dryRun) {
    if (ctx.global.json) {
      emitJson({ ok: true, dry_run: true, action: "revoke", token_id: tokenId });
    } else {
      out(`Dry run: would revoke token '${displayText(tokenId)}'.`);
    }
    return EXIT_OK;
  }
  const client = ctx.client();
  const { body } = await client.request("DELETE", `/api/tokens/${encodeURIComponent(tokenId)}`);
  const cfg = ctx.config();
  const savedServer = nonEmptyString(cfg["server"]);
  const savedTokenId = nonEmptyString(cfg["token_id"]);
  if (
    nonEmptyString(ctx.io.env[ENV_TOKEN]) === undefined &&
    savedServer !== undefined &&
    sameServerOrigin(client.serverUrl, savedServer) &&
    savedTokenId !== undefined &&
    (tokenId === savedTokenId || tokenId === "current" || body["token_id"] === savedTokenId)
  ) {
    const { config, removed } = withoutTokenFields(cfg);
    if (removed) {
      saveConfig(ctx.configPath, config);
    }
  }
  if (ctx.global.json) {
    emitJson(body);
  } else {
    out(`Revoked token ${displayText(tokenId)}.`);
  }
  return EXIT_OK;
}

async function tokensRevokeAll(ctx: CommandContext): Promise<number> {
  const { global: g, io } = ctx;
  if (g.dryRun) {
    if (g.json) {
      emitJson({ ok: true, dry_run: true, action: "revoke-all" });
    } else {
      out("Dry run: would revoke ALL API tokens for this account.");
    }
    return EXIT_OK;
  }
  const client = ctx.client();
  if (client.token === null) {
    throw new CliError("No API token configured. Run 'login' or set EVALCTL_TOKEN.", {
      exitCode: EXIT_AUTH,
      payload: { ok: false, error: "not_logged_in", message: "No API token configured." },
    });
  }
  await confirmAction(ctx, "Revoke ALL API tokens for this account? [y/N]: ", "Aborted token revocation.");
  const { body } = await client.request("POST", "/api/tokens/revoke-all", { jsonBody: {} });
  const cfg = ctx.config();
  const savedServer = nonEmptyString(cfg["server"]);
  if (
    nonEmptyString(io.env[ENV_TOKEN]) === undefined &&
    nonEmptyString(cfg["token"]) !== undefined &&
    savedServer !== undefined &&
    sameServerOrigin(client.serverUrl, savedServer)
  ) {
    saveConfig(ctx.configPath, withoutTokenFields(cfg).config);
  }
  if (g.json) {
    emitJson(body);
  } else {
    out(`Revoked ${displayText(body["revoked"] ?? "0")} token(s).`);
  }
  return EXIT_OK;
}

export const authCommands: readonly CommandSpec[] = [
  {
    name: "login",
    summary: "Sign in and store an API token",
    usage: "login [--email EMAIL] [--password-stdin] [--scope read|read_write] [--label TEXT] [--ttl-hours N | --ttl-s N] [--idle-s N]",
    options: {
      email: { type: "string", placeholder: "EMAIL", description: "Account email address" },
      "password-stdin": { type: "boolean", description: "Read the password from stdin instead of prompting" },
      scope: {
        type: "string",
        placeholder: "SCOPE",
        choices: ["read", "read_write"],
        default: "read_write",
        description: "What the token may do; use read for people and jobs that only look",
      },
      label: { type: "string", placeholder: "TEXT", description: "Label shown in 'tokens list' (default: evalctl@<host name>)" },
      "ttl-hours": { type: "string", placeholder: "N", description: "Token lifetime in hours (default: the server's)" },
      "ttl-s": { type: "string", placeholder: "N", description: "Token lifetime in seconds (default: the server's)" },
      "idle-s": { type: "string", placeholder: "N", description: "Seconds without use after which the token expires (default: the server's)" },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdLogin,
  },
  {
    name: "logout",
    summary: "Revoke the current token and clear the saved login",
    usage: "logout [--local]",
    options: {
      local: { type: "boolean", description: "Skip server revocation and clear only the saved local login" },
    },
    positionals: { min: 0, max: 0 },
    handler: cmdLogout,
  },
  {
    name: "tokens",
    summary: "Manage API tokens (list, revoke, revoke-all)",
    usage: "tokens <list|revoke|revoke-all>",
    subcommands: [
      { name: "list", summary: "List active tokens", usage: "tokens list", positionals: { min: 0, max: 0 }, handler: tokensList },
      {
        name: "revoke",
        summary: "Revoke one token by id",
        usage: "tokens revoke <token-id>",
        positionals: { min: 1, max: 1 },
        handler: tokensRevoke,
      },
      {
        name: "revoke-all",
        summary: "Revoke every token of this account",
        usage: "tokens revoke-all [--yes]",
        options: { yes },
        positionals: { min: 0, max: 0 },
        handler: tokensRevokeAll,
      },
    ],
  },
];
