import { hostname } from "node:os";
import { parseArgs } from "node:util";
import { ApiClient } from "./client.js";
import { buildRegistry } from "./commands/index.js";
import { ENV_TOKEN, loadConfig, resolveConfigPath, resolveServer, resolveToken, sameServerOrigin } from "./config.js";
import type {
  CommandContext,
  CommandSpec,
  GlobalOptions,
  OptionSpec,
  OptionValue,
  RuntimeIO,
} from "./context.js";
import { CliError, EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION, errorToJson } from "./errors.js";
import { emitJson, errOut, out, withOutputSinks, type TextSink } from "./output.js";
import { runSelfUpdate } from "./self-update/run.js";
import { maybeAutoSyncSkills } from "./skills/postinstall.js";
import { errorCode, errorMessage, type JsonObject } from "./util.js";
import { PROGRAM, VERSION } from "./version.js";

const DESCRIPTION = "Zero-dependency CLI for direct evaluation scenario authoring and run orchestration";

export const GLOBAL_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  server: { type: "string", placeholder: "URL", description: "Server base URL (default: EVALCTL_SERVER, then the saved login)" },
  config: {
    type: "string",
    placeholder: "PATH",
    description:
      "Config file (default: EVALCTL_CONFIG, then $XDG_CONFIG_HOME/evalctl/config.json or ~/.config/evalctl/config.json; " +
      "%APPDATA%\\evalctl\\config.json on Windows)",
  },
  json: { type: "boolean", description: "Print machine-readable JSON" },
  "dry-run": { type: "boolean", description: "Show what would happen without changing anything" },
  version: { type: "boolean", short: "V", description: "Print the version and exit" },
  help: { type: "boolean", short: "h", description: "Show help" },
};

export interface RunOverrides extends Partial<RuntimeIO> {
  stdout?: TextSink;
  stderr?: TextSink;
}

type ParseOptions = Record<string, { type: "boolean" | "string"; short?: string; multiple?: boolean }>;

function toParseOptions(...groups: ReadonlyArray<Readonly<Record<string, OptionSpec>> | undefined>): ParseOptions {
  const result: ParseOptions = {};
  for (const group of groups) {
    for (const [name, spec] of Object.entries(group ?? {})) {
      result[name] = {
        type: spec.type,
        ...(spec.short === undefined ? {} : { short: spec.short }),
        ...(spec.multiple === true ? { multiple: true } : {}),
      };
    }
  }
  return result;
}

/** The first positional argument (the command or subcommand word) and where it sits, reading leniently past unknown options. */
function firstPositional(args: readonly string[], options: ParseOptions): { value: string; index: number } | undefined {
  const { tokens } = parseArgs({ args: [...args], options, strict: false, allowPositionals: true, tokens: true });
  for (const token of tokens) {
    if (token.kind === "positional") {
      return { value: token.value, index: token.index };
    }
    if (token.kind === "option-terminator") {
      break;
    }
  }
  return undefined;
}

function without(args: readonly string[], index: number): string[] {
  return args.filter((_, position) => position !== index);
}

interface Parsed {
  path: CommandSpec[];
  spec: CommandSpec | undefined;
  values: Record<string, OptionValue>;
  positionals: string[];
  global: GlobalOptions;
  wantsVersion: boolean;
  wantsHelp: boolean;
}

function parseCommandLine(argv: readonly string[], registry: readonly CommandSpec[]): Parsed {
  const path: CommandSpec[] = [];
  let rest = [...argv];
  const first = firstPositional(rest, toParseOptions(GLOBAL_OPTIONS));
  if (first?.value === "help") {
    // `help [command]` is `[command] --help`
    return parseCommandLine([...without(rest, first.index), "--help"], registry);
  }
  if (first !== undefined) {
    const command = registry.find((candidate) => candidate.name === first.value);
    if (command === undefined) {
      throw new CliError(`Unknown command: ${first.value}. Run '${PROGRAM} --help' to list the commands.`, {
        exitCode: EXIT_VALIDATION,
      });
    }
    path.push(command);
    rest = without(rest, first.index);
    if (command.subcommands !== undefined) {
      // Options of any subcommand may come before the subcommand's name (`screen --name x upload f.txt`).
      const second = firstPositional(
        rest,
        toParseOptions(GLOBAL_OPTIONS, command.options, ...command.subcommands.map((candidate) => candidate.options)),
      );
      if (second !== undefined) {
        const sub = command.subcommands.find((candidate) => candidate.name === second.value);
        if (sub === undefined) {
          throw new CliError(`Unknown ${command.name} subcommand: ${second.value}`, { exitCode: EXIT_VALIDATION });
        }
        path.push(sub);
        rest = without(rest, second.index);
      }
    }
  }

  const spec = path[path.length - 1];
  let parsed;
  try {
    parsed = parseArgs({
      args: rest,
      options: toParseOptions(GLOBAL_OPTIONS, ...path.map((step) => step.options)),
      strict: true,
      allowPositionals: true,
    });
  } catch (err) {
    // Node's message ends with advice about `--` that does not apply here; keep its first sentence.
    const message = errorMessage(err).split(". ")[0] ?? "Invalid arguments";
    const unknownOption = errorCode(err) === "ERR_PARSE_ARGS_UNKNOWN_OPTION";
    const where = [PROGRAM, ...path.map((step) => step.name)].join(" ");
    throw new CliError(unknownOption ? `${message}. Run '${where} --help' to list its options.` : message, {
      exitCode: EXIT_VALIDATION,
    });
  }
  const values = parsed.values as Record<string, OptionValue>;
  return {
    path,
    spec,
    values,
    positionals: parsed.positionals,
    global: {
      server: typeof values["server"] === "string" ? values["server"] : undefined,
      config: typeof values["config"] === "string" ? values["config"] : undefined,
      json: values["json"] === true,
      dryRun: values["dry-run"] === true,
    },
    wantsVersion: values["version"] === true,
    wantsHelp: values["help"] === true,
  };
}

function checkChoices(path: readonly CommandSpec[], values: Readonly<Record<string, OptionValue>>): void {
  for (const step of path) {
    for (const [name, option] of Object.entries(step.options ?? {})) {
      const value = values[name];
      if (option.choices === undefined || value === undefined || typeof value === "boolean") {
        continue;
      }
      for (const item of typeof value === "string" ? [value] : value) {
        if (typeof item === "string" && !option.choices.includes(item)) {
          throw new CliError(`--${name} must be one of: ${option.choices.join(", ")} (got '${item}')`, {
            exitCode: EXIT_VALIDATION,
          });
        }
      }
    }
  }
}

function optionLine(name: string, spec: OptionSpec): [string, string] {
  const short = spec.short === undefined ? "" : `-${spec.short}, `;
  const value = spec.type === "string" ? ` ${spec.placeholder ?? "VALUE"}` : "";
  const notes = [
    ...(spec.choices === undefined ? [] : [`one of: ${spec.choices.join(", ")}`]),
    ...(spec.default === undefined ? [] : [`default: ${spec.default}`]),
  ];
  return [`${short}--${name}${value}`, notes.length === 0 ? spec.description : `${spec.description} (${notes.join("; ")})`];
}

function table(rows: ReadonlyArray<readonly [string, string]>): string[] {
  const width = Math.max(0, ...rows.map(([left]) => left.length));
  return rows.map(([left, right]) => `  ${left.padEnd(width)}  ${right}`);
}

function renderHelp(path: readonly CommandSpec[], registry: readonly CommandSpec[]): string {
  const lines: string[] = [];
  const spec = path[path.length - 1];
  if (spec === undefined) {
    lines.push(`${PROGRAM} ${VERSION}`, DESCRIPTION, "", `Usage: ${PROGRAM} [global options] <command> [command options]`, "", "Commands:");
    lines.push(
      ...table([
        ...registry.map((command): [string, string] => [command.name, command.summary]),
        ["help [command]", `Show help; the same as '${PROGRAM} <command> --help'`],
      ]),
    );
  } else {
    lines.push(`Usage: ${PROGRAM} [global options] ${spec.usage}`, "", spec.summary);
    if (spec.subcommands !== undefined) {
      lines.push("", "Subcommands:", ...table(spec.subcommands.map((sub): [string, string] => [sub.name, sub.summary])));
    }
    const own = path.flatMap((step) => Object.entries(step.options ?? {}));
    if (own.length > 0) {
      lines.push("", "Options:", ...table(own.map(([name, option]) => optionLine(name, option))));
    }
  }
  lines.push("", "Global options (accepted before or after the command):");
  lines.push(...table(Object.entries(GLOBAL_OPTIONS).map(([name, option]) => optionLine(name, option))));
  if (spec === undefined) {
    lines.push("", `Run '${PROGRAM} <command> --help' for the options of one command.`);
  }
  return lines.join("\n");
}

function makeContext(parsed: Parsed, io: RuntimeIO): CommandContext {
  const configPath = resolveConfigPath(parsed.global.config, { env: io.env, platform: io.platform });
  let config: JsonObject | undefined;
  let client: ApiClient | undefined;
  const lastString = (value: OptionValue): string | undefined => {
    if (typeof value === "string") {
      return value;
    }
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) {
        const item: unknown = value[i];
        if (typeof item === "string") {
          return item;
        }
      }
      return undefined;
    }
    return undefined;
  };
  const ctx: CommandContext = {
    global: parsed.global,
    values: parsed.values,
    positionals: parsed.positionals,
    io,
    configPath,
    config: () => {
      config ??= loadConfig(configPath);
      return config;
    },
    client: () => {
      if (client === undefined) {
        const cfg = ctx.config();
        const serverUrl = resolveServer(parsed.global.server, cfg, io.env);
        const token = resolveToken(cfg, serverUrl, io.env);
        const savedServer = typeof cfg["server"] === "string" ? cfg["server"].trim() : "";
        const hasSavedToken = typeof cfg["token"] === "string" && cfg["token"].trim() !== "";
        const hasEnvToken = typeof io.env[ENV_TOKEN] === "string" && io.env[ENV_TOKEN].trim() !== "";
        const missingTokenHint =
          token === null && !hasEnvToken && hasSavedToken && savedServer !== "" && !sameServerOrigin(serverUrl, savedServer)
            ? `(A saved login exists for ${savedServer}, which has a different origin.)`
            : undefined;
        client = new ApiClient(serverUrl, token, {
          ...io.clientOptions,
          ...(missingTokenHint === undefined ? {} : { missingTokenHint }),
        });
      }
      return client;
    },
    flag: (name) => parsed.values[name] === true,
    opt: (name) => lastString(parsed.values[name]),
    optList: (name) => {
      const value = parsed.values[name];
      const items: readonly unknown[] = Array.isArray(value) ? (value as unknown[]) : [value];
      return items.filter((item): item is string => typeof item === "string");
    },
  };
  return ctx;
}

function reportError(err: unknown, json: boolean, io: RuntimeIO): number {
  let cliError: CliError;
  if (err instanceof CliError) {
    cliError = err;
  } else {
    const message = `Unexpected error: ${errorMessage(err)}`;
    cliError = new CliError(message, {
      exitCode: EXIT_RUNTIME,
      payload: { ok: false, error: "unexpected_error", message },
    });
    if (io.env["EVALCTL_DEBUG"] && err instanceof Error && err.stack !== undefined) {
      errOut(err.stack);
    }
  }
  if (json) {
    emitJson(errorToJson(cliError));
  } else {
    errOut(cliError.message);
  }
  return cliError.exitCode;
}

async function execute(argv: readonly string[], io: RuntimeIO): Promise<number> {
  // Until the options are parsed we only know whether JSON was asked for, so a bad command line still answers in kind.
  let json = argv.includes("--json");
  try {
    const registry = buildRegistry();
    const parsed = parseCommandLine(argv, registry);
    json = parsed.global.json;
    if (parsed.wantsVersion) {
      if (json) {
        emitJson({ version: VERSION });
      } else {
        out(`${PROGRAM} ${VERSION}`);
      }
      return EXIT_OK;
    }
    if (parsed.wantsHelp || parsed.spec === undefined) {
      out(renderHelp(parsed.path, registry));
      return EXIT_OK;
    }
    const spec = parsed.spec;
    if (spec.handler === undefined) {
      const names = (spec.subcommands ?? []).map((sub) => sub.name).join(", ");
      throw new CliError(`'${spec.name}' needs a subcommand: ${names}`, { exitCode: EXIT_VALIDATION });
    }
    checkChoices(parsed.path, parsed.values);
    const { min, max } = spec.positionals ?? { min: 0, max: 0 };
    if (parsed.positionals.length < min || parsed.positionals.length > max) {
      throw new CliError(`Usage: ${PROGRAM} ${spec.usage}`, { exitCode: EXIT_VALIDATION });
    }
    let skipRuntimeSkillSync = false;
    if (io.autoUpdate === true) {
      const commandPath = parsed.path.map((step) => step.name).join(" ");
      const updateOutcome = await runSelfUpdate(
        { commandPath, dryRun: parsed.global.dryRun },
        {
          env: io.env,
          platform: io.platform,
          argv: [process.execPath, process.argv[1] ?? "", ...argv],
          ...io.selfUpdate,
        },
      );
      if (updateOutcome.kind === "reexecuted") {
        return updateOutcome.exitCode;
      }
      if (updateOutcome.kind === "updated") {
        skipRuntimeSkillSync = true;
      }
    }
    if (io.autoSkillSync === true && !skipRuntimeSkillSync) {
      const commandPath = parsed.path.map((step) => step.name).join(" ");
      maybeAutoSyncSkills(
        { commandPath, dryRun: parsed.global.dryRun },
        {
          env: io.env,
          platform: io.platform,
          argv: [process.execPath, process.argv[1] ?? "", ...argv],
          ...io.skillSync,
        },
      );
    }
    return await spec.handler(makeContext(parsed, io));
  } catch (err) {
    return reportError(err, json, io);
  }
}

/**
 * Runs one command line and returns the exit code; it never throws and never calls `process.exit`.
 * `overrides` lets a test replace the streams, environment, working directory and the like. Runs are independent
 * of each other, so several may be in flight at once.
 */
export async function runCli(argv: readonly string[], overrides: RunOverrides = {}): Promise<number> {
  const { stdout, stderr, ...ioOverrides } = overrides;
  const io: RuntimeIO = {
    stdin: process.stdin,
    promptOutput: process.stderr,
    env: process.env,
    cwd: process.cwd(),
    platform: process.platform,
    hostname,
    nodeVersion: process.versions.node,
    ...ioOverrides,
    autoUpdate: overrides.autoUpdate ?? false,
    autoSkillSync: overrides.autoSkillSync ?? false,
  };
  return withOutputSinks({ stdout: stdout ?? process.stdout, stderr: stderr ?? process.stderr }, () => execute(argv, io));
}
