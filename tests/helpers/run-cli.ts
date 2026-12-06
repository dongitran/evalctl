import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { ApiClientOptions } from "../../src/client.js";
import { runCli } from "../../src/cli.js";
import type { InputStream } from "../../src/prompt.js";
import { EMAIL, PASSWORD, type FakeServer } from "./fake-server.js";

export class CaptureStream extends Writable {
  private readonly chunks: string[] = [];

  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.chunks.push(chunk.toString());
    callback();
  }

  text(): string {
    return this.chunks.join("");
  }
}

export class Sandbox {
  readonly dir = mkdtempSync(join(tmpdir(), "evalctl-test-"));
  readonly configPath = join(this.dir, "cfg", "config.json");

  cleanup(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** The saved config as an object, or undefined when none was written. */
  config(): Record<string, unknown> | undefined {
    return existsSync(this.configPath) ? (JSON.parse(readFileSync(this.configPath, "utf8")) as Record<string, unknown>) : undefined;
  }

  writeConfig(data: unknown, mode = 0o600): void {
    // Written without the CLI's own writer on purpose: this is the plain file a person might already have.
    mkdirSync(join(this.dir, "cfg"), { recursive: true, mode: 0o700 });
    writeFileSync(this.configPath, `${JSON.stringify(data, null, 2)}\n`);
    chmodSync(this.configPath, mode);
  }
}

export interface Step {
  /** Wait until the prompt output contains this text, then answer. */
  waitFor: string;
  send: string;
}

export interface RunOptions {
  /** Text piped to stdin (a non-terminal). */
  stdin?: string;
  /** Pretend stdin is a terminal and answer prompts step by step. */
  tty?: Step[];
  env?: Record<string, string>;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  clientOptions?: ApiClientOptions;
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
  cwd?: string;
}

export interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function drive(stdin: PassThrough, stderr: CaptureStream, steps: readonly Step[]): Promise<void> {
  for (const step of steps) {
    const deadline = Date.now() + 5000;
    while (!stderr.text().includes(step.waitFor)) {
      if (Date.now() > deadline) {
        throw new Error(`prompt ${JSON.stringify(step.waitFor)} never appeared; saw ${JSON.stringify(stderr.text())}`);
      }
      await sleep(5);
    }
    stdin.write(step.send);
  }
}

/** Runs the CLI in-process with isolated streams, environment and config location. */
export async function run(argv: string[], sandbox: Sandbox, options: RunOptions = {}): Promise<Captured> {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const stdin = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown };
  if (options.tty !== undefined) {
    stdin.isTTY = true;
    stdin.setRawMode = () => stdin;
  } else {
    stdin.end(options.stdin ?? "");
  }
  const driver = options.tty === undefined ? Promise.resolve() : drive(stdin, stderr, options.tty);
  const code = await runCli(argv, {
    stdout,
    stderr,
    stdin: stdin as InputStream,
    promptOutput: stderr,
    env: { EVALCTL_CONFIG: sandbox.configPath, ...options.env },
    cwd: options.cwd ?? sandbox.dir,
    platform: options.platform ?? process.platform,
    hostname: () => "testhost",
    nodeVersion: options.nodeVersion ?? process.versions.node,
    ...(options.clientOptions === undefined ? {} : { clientOptions: options.clientOptions }),
    ...(options.sleepFn === undefined ? {} : { sleepFn: options.sleepFn }),
  });
  await driver;
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

export async function signIn(fake: FakeServer, sandbox: Sandbox): Promise<void> {
  const result = await run(["login", "--server", fake.url, "--email", EMAIL, "--password-stdin"], sandbox, { stdin: PASSWORD });
  if (result.code !== 0) {
    throw new Error(result.stderr);
  }
}
