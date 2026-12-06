import type { ApiClient, ApiClientOptions } from "./client.js";
import type { InputStream } from "./prompt.js";
import type { SelfUpdateRuntime } from "./self-update/run.js";
import type { SkillSyncRuntime } from "./skills/postinstall.js";
import type { JsonObject } from "./util.js";

export interface GlobalOptions {
  server: string | undefined;
  config: string | undefined;
  json: boolean;
  dryRun: boolean;
}

/** Everything a command reads from the machine it runs on; tests substitute each piece. */
export interface RuntimeIO {
  stdin: InputStream;
  /** Where prompts are written: stderr, so stdout stays clean for data. */
  promptOutput: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  platform: NodeJS.Platform;
  hostname: () => string;
  nodeVersion: string;
  clientOptions?: ApiClientOptions;
  /** Test seam: how `--wait` sleeps between polls or retries. */
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Enables pre-command automatic self-update; defaults to false unless explicitly enabled. */
  autoUpdate?: boolean;
  /** Test seam: overrides for the self-update runtime. */
  selfUpdate?: Partial<SelfUpdateRuntime>;
  /** Enables pre-command cached global skill sync; defaults to false unless explicitly enabled. */
  autoSkillSync?: boolean;
  /** Test seam: overrides for the skill sync runtime. */
  skillSync?: Partial<SkillSyncRuntime>;
}

export type OptionValue = string | boolean | readonly (string | boolean)[] | undefined;

export interface OptionSpec {
  type: "boolean" | "string";
  short?: string;
  multiple?: boolean;
  description: string;
  /** Name of the value in help, e.g. `PATH`. */
  placeholder?: string;
  /** The only values accepted, checked for every string option that declares them; `--help` lists them. */
  choices?: readonly string[];
  /** What is used when the option is left out, as `--help` shows it. */
  default?: string;
}

export interface CommandContext {
  global: GlobalOptions;
  values: Readonly<Record<string, OptionValue>>;
  positionals: readonly string[];
  io: RuntimeIO;
  configPath: string;
  /** The saved config, read on first use. Throws a `CliError` when the file cannot be used. */
  config(): JsonObject;
  /** A client for the resolved server and token, built on first use. */
  client(): ApiClient;
  flag(name: string): boolean;
  opt(name: string): string | undefined;
  optList(name: string): string[];
}

export type CommandHandler = (ctx: CommandContext) => Promise<number>;

export interface CommandSpec {
  name: string;
  summary: string;
  /** Usage after the program name, e.g. `login [--email EMAIL]`. */
  usage: string;
  options?: Readonly<Record<string, OptionSpec>>;
  /** Positional arguments after the command (and its subcommand): how few and how many. */
  positionals?: { min: number; max: number };
  /** A command with subcommands is only a namespace; each subcommand carries its own options and handler. */
  subcommands?: readonly CommandSpec[];
  handler?: CommandHandler;
}
