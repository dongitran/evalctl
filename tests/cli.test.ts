import { writeFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GLOBAL_OPTIONS, runCli } from "../src/cli.js";
import { buildRegistry } from "../src/commands/index.js";
import { VERSION } from "../src/version.js";
import pkg from "../package.json" with { type: "json" };
import { EMAIL, PASSWORD, startFakeServer, type FakeServer } from "./helpers/fake-server.js";
import { CaptureStream, Sandbox, run } from "./helpers/run-cli.js";

let sandbox: Sandbox;
let fake: FakeServer;
beforeEach(async () => {
  sandbox = new Sandbox();
  fake = await startFakeServer();
});
afterEach(async () => {
  sandbox.cleanup();
  await fake.close();
});

const parse = (text: string): Record<string, unknown> => JSON.parse(text) as Record<string, unknown>;

async function signIn(): Promise<void> {
  const result = await run(["login", "--server", fake.url, "--email", EMAIL, "--password-stdin"], sandbox, { stdin: `${PASSWORD}\n` });
  expect(result.code).toBe(0);
}

describe("version and help", () => {
  it("keeps the version in step with package.json", () => {
    expect(VERSION).toBe(pkg.version);
  });

  it("prints the version", async () => {
    expect(await run(["--version"], sandbox)).toEqual({ code: 0, stdout: `evalctl ${VERSION}\n`, stderr: "" });
    expect(parse((await run(["--version", "--json"], sandbox)).stdout)).toEqual({ version: VERSION });
  });

  it("prints the version for -V, wherever it appears", async () => {
    expect(await run(["-V"], sandbox)).toEqual({ code: 0, stdout: `evalctl ${VERSION}\n`, stderr: "" });
    expect((await run(["whoami", "-V"], sandbox)).stdout).toBe(`evalctl ${VERSION}\n`);
    expect(parse((await run(["-V", "--json"], sandbox)).stdout)).toEqual({ version: VERSION });
  });

  it("lets --version win over a command", async () => {
    expect((await run(["login", "--version"], sandbox)).stdout).toBe(`evalctl ${VERSION}\n`);
  });

  it("prints top-level help with no arguments, listing every command", async () => {
    const result = await run([], sandbox);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`evalctl ${VERSION}`);
    expect(result.stdout).toContain("Usage: evalctl [global options] <command> [command options]");
    for (const command of buildRegistry()) {
      expect(result.stdout).toContain(command.name);
    }
    expect(result.stdout).toContain("--server URL");
    expect(result.stdout).toContain("-h, --help");
    expect((await run(["--help"], sandbox)).stdout).toBe(result.stdout);
    expect((await run(["-h"], sandbox)).stdout).toBe(result.stdout);
  });

  it("declares every command the tool is meant to offer", () => {
    expect(buildRegistry().map((command) => command.name)).toEqual([
      "login", "logout", "tokens", "whoami", "doctor", "twins",
      "list", "show", "new", "pull", "validate", "push", "fork", "history", "diff", "rollback", "archive", "restore",
      "screen", "run", "runs", "status", "export", "self-update", "skill",
    ]);
    expect(Object.keys(GLOBAL_OPTIONS).sort()).toEqual(["config", "dry-run", "help", "json", "server", "version"]);
  });

  it("prints command help with its options before or after the command", async () => {
    const after = await run(["login", "--help"], sandbox);
    expect(after.code).toBe(0);
    expect(after.stdout).toContain("Usage: evalctl [global options] login");
    expect(after.stdout).toContain("--password-stdin");
    expect(after.stdout).toContain("--ttl-hours N");
    expect(after.stdout).toContain("Global options");
    expect((await run(["-h", "login"], sandbox)).stdout).toBe(after.stdout);
  });

  it("treats 'help [command]' as '[command] --help', and lists it among the commands", async () => {
    const top = await run([], sandbox);
    expect(top.stdout).toContain("help [command]");
    expect((await run(["help"], sandbox)).stdout).toBe(top.stdout);
    expect((await run(["help", "login"], sandbox)).stdout).toBe((await run(["login", "--help"], sandbox)).stdout);
    expect((await run(["help", "tokens", "revoke"], sandbox)).stdout).toBe((await run(["tokens", "revoke", "--help"], sandbox)).stdout);
    expect((await run(["--json", "help", "tokens"], sandbox)).stdout).toBe((await run(["tokens", "--help"], sandbox)).stdout);
    expect((await run(["help"], sandbox)).code).toBe(0);
  });

  it("does not take a later word 'help' for the help command", async () => {
    const result = await run(["show", "help", "--dry-run", "--server", fake.url], sandbox);
    expect(result.stdout).not.toContain("Usage:");
    expect(result.code).not.toBe(0);
  });

  it("reports help for an unknown command as an unknown command", async () => {
    const result = await run(["help", "bogus"], sandbox);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Unknown command: bogus");
  });

  it("shows the choices and the defaults of an option in its help", async () => {
    const runHelp = (await run(["run", "--help"], sandbox)).stdout;
    expect(runHelp).toContain("one of: voice, text");
    expect(runHelp).toContain("default: 5");
    expect(runHelp).toContain("default: 7200");
    expect((await run(["runs", "--help"], sandbox)).stdout).toContain("default: 20");
    const login = (await run(["login", "--help"], sandbox)).stdout;
    expect(login).toContain("one of: read, read_write; default: read_write");
    const exportHelp = (await run(["export", "--help"], sandbox)).stdout;
    expect(exportHelp).toContain("default: server");
    expect(exportHelp).toContain("default: active");
    expect((await run(["list", "--help"], sandbox)).stdout).toContain("one of: git, server, all");
  });

  it("explains --config and the global options in every help screen", async () => {
    for (const argv of [["--help"], ["login", "--help"], ["tokens", "revoke", "--help"]]) {
      const text = (await run(argv, sandbox)).stdout;
      expect(text).toContain("--config PATH");
      expect(text).toContain("-V, --version");
      expect(text).toContain("--dry-run");
    }
  });

  it("prints namespace help listing its subcommands", async () => {
    const result = await run(["tokens", "--help"], sandbox);
    expect(result.stdout).toContain("Subcommands:");
    for (const sub of ["list", "revoke", "revoke-all"]) {
      expect(result.stdout).toContain(sub);
    }
    expect((await run(["tokens", "revoke-all", "-h"], sandbox)).stdout).toContain("-y, --yes");
  });
});

describe("argument errors", () => {
  it("rejects an unknown command with exit 2", async () => {
    const result = await run(["bogus"], sandbox);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Unknown command: bogus");
    expect(result.stdout).toBe("");
  });

  it("answers argument errors in JSON when --json is anywhere on the line", async () => {
    for (const argv of [["bogus", "--json"], ["--json", "bogus"], ["whoami", "--nonsense", "--json"]]) {
      const result = await run(argv, sandbox);
      expect(result.code).toBe(2);
      expect(result.stderr).toBe("");
      expect(parse(result.stdout)).toMatchObject({ ok: false, error: "cli_error", exit_code: 2 });
    }
  });

  it("rejects unknown options, with a short message", async () => {
    const result = await run(["whoami", "--nonsense"], sandbox);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Unknown option '--nonsense'");
    expect(result.stderr.split("\n").filter(Boolean)).toHaveLength(1);
  });

  it("tells a person who mistyped an option where to find the list, naming the command in use", async () => {
    expect((await run(["whoami", "--nonsense"], sandbox)).stderr).toContain("Run 'evalctl whoami --help' to list its options.");
    expect((await run(["tokens", "revoke", "--nonsense"], sandbox)).stderr).toContain("Run 'evalctl tokens revoke --help' to list its options.");
    expect((await run(["--nonsense"], sandbox)).stderr).toContain("Run 'evalctl --help' to list its options.");
  });

  it("accepts the option of a subcommand before its name", async () => {
    const path = `${sandbox.dir}/capture.txt`;
    writeFileSync(path, "Some capture\n");
    const result = await run(["screen", "--name", "beta-screen.txt", "upload", path, "--dry-run"], sandbox);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("beta-screen.txt");
  });

  it("rejects an option that needs a value but has none", async () => {
    expect((await run(["login", "--email"], sandbox)).code).toBe(2);
    expect((await run(["whoami", "--server"], sandbox)).code).toBe(2);
  });

  it("rejects a value outside an option's choices", async () => {
    const result = await run(["login", "--scope", "admin", "--dry-run", "--server", fake.url], sandbox);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("--scope must be one of: read, read_write (got 'admin')");
    expect(fake.requests).toHaveLength(0);
    expect((await run(["list", "--origin", "bogus", "--server", fake.url], sandbox)).code).toBe(2);
    expect((await run(["runs", "--status", "weird"], sandbox)).stderr).toContain("--status must be one of");
  });

  it("checks how many positional arguments a command takes", async () => {
    expect((await run(["whoami", "extra"], sandbox)).stderr).toContain("Usage: evalctl whoami");
    expect((await run(["tokens", "revoke"], sandbox)).stderr).toContain("Usage: evalctl tokens revoke <token-id>");
    expect((await run(["tokens", "revoke", "a", "b"], sandbox)).code).toBe(2);
    expect((await run(["rollback", "alpha"], sandbox)).code).toBe(2);
  });

  it("needs a subcommand for a namespace, and knows the valid ones", async () => {
    const bare = await run(["tokens"], sandbox);
    expect(bare.code).toBe(2);
    expect(bare.stderr).toContain("'tokens' needs a subcommand: list, revoke, revoke-all");
    const wrong = await run(["tokens", "bogus"], sandbox);
    expect(wrong.code).toBe(2);
    expect(wrong.stderr).toContain("Unknown tokens subcommand: bogus");
    expect((await run(["screen"], sandbox)).stderr).toContain("list, show, upload, delete");
  });

  it("rejects an option that belongs to another subcommand", async () => {
    expect((await run(["tokens", "list", "--yes"], sandbox)).code).toBe(2);
    expect((await run(["tokens", "revoke-all", "--yes", "--dry-run", "--server", fake.url], sandbox)).code).toBe(0);
  });

  it("stops scanning for a command name after --", async () => {
    const result = await run(["--", "whoami"], sandbox);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage: evalctl [global options] <command>");
  });
});

describe("global options", () => {
  it("accepts them before or after the command", async () => {
    await signIn();
    const config = ["--config", sandbox.configPath];
    const variants = [
      ["--json", "whoami"],
      ["whoami", "--json"],
      ["--json", ...config, "--server", fake.url, "whoami"],
      ["whoami", "--server", fake.url, ...config, "--json"],
      [`--server=${fake.url}`, "--json", "whoami"],
    ];
    const results = await Promise.all(variants.map((argv) => run(argv, sandbox)));
    for (const result of results) {
      expect(result.code).toBe(0);
      expect(parse(result.stdout)).toMatchObject({ me: { email: EMAIL } });
    }
    expect(new Set(results.map((result) => result.stdout)).size).toBe(1);
  });

  it("accepts them after a subcommand too", async () => {
    await signIn();
    const result = await run(["tokens", "list", "--json"], sandbox);
    expect(result.code).toBe(0);
    expect(parse(result.stdout)).toHaveProperty("tokens");
    const dry = await run(["--dry-run", "tokens", "revoke", "tid1"], sandbox);
    expect(dry.stdout).toContain("Dry run: would revoke token 'tid1'");
  });

  it("reads the server from EVALCTL_SERVER and lets --server override it", async () => {
    await signIn();
    const other = await startFakeServer();
    try {
      const viaEnv = await run(["whoami", "--json"], sandbox, { env: { EVALCTL_SERVER: other.url, EVALCTL_TOKEN: "tok_example_other" } });
      expect(viaEnv.code).toBe(3);
      expect(other.requests.length).toBeGreaterThan(0);
      const viaFlag = await run(["whoami", "--json", "--server", fake.url], sandbox, { env: { EVALCTL_SERVER: other.url } });
      expect(viaFlag.code).toBe(0);
    } finally {
      await other.close();
    }
  });
});

describe("command registration", () => {
  it("provides help and a handler for all 30 executable commands", async () => {
    const commands = buildRegistry().flatMap((command) =>
      command.subcommands === undefined ? [{ path: [command.name], command }] :
        command.subcommands.map((child) => ({ path: [command.name, child.name], command: child })));
    expect(commands).toHaveLength(30);
    for (const { path, command } of commands) {
      expect(command.handler).toBeTypeOf("function");
      const help = await run(["--server", fake.url, ...path, "--config", sandbox.configPath, "-h"], sandbox);
      expect(help.code).toBe(0);
      expect(help.stdout).toContain(`Usage: evalctl [global options] ${path.join(" ")}`);
      expect(help.stdout).toContain("--dry-run");
      expect(help.stdout).toContain("--json");
      expect(help.stdout).toContain("--version");
      expect(help.stderr).toBe("");
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("show their options in help", async () => {
    const result = await run(["push", "--help"], sandbox);
    for (const option of ["--create", "--ack CODE", "--if-match ETAG", "--summary TEXT"]) {
      expect(result.stdout).toContain(option);
    }
    expect((await run(["run", "--help"], sandbox)).stdout).toContain("--poll-interval SECONDS");
    expect((await run(["export", "--help"], sandbox)).stdout).toContain("-o, --out PATH");
    for (const command of ["validate", "push", "fork", "rollback", "restore"]) {
      const help = await run([command, "--help"], sandbox);
      expect(help.stdout).toContain("Accept a validation warning by the code validate prints for it (repeatable or comma-separated)");
    }
    expect((await run(["new", "--help"], sandbox)).stdout).toContain("the first template the server offers");
  });

  it("accepts version and config flags among namespace and subcommand arguments", async () => {
    const result = await run(["screen", "--config", sandbox.configPath, "upload", "--version", "--json"], sandbox);
    expect(result.code).toBe(0);
    expect(parse(result.stdout)).toEqual({ version: VERSION });
    expect(fake.requests).toHaveLength(0);
  });
});

describe("runCli", () => {
  it("reports unexpected failures as exit 1, as JSON when asked", async () => {
    const boom = (): string => {
      throw new Error("kaput");
    };
    const stderr = new CaptureStream();
    const stdout = new CaptureStream();
    const code = await runCli(["login", "--dry-run", "--server", fake.url], { stdout, stderr, hostname: boom, env: { EVALCTL_CONFIG: sandbox.configPath } });
    expect(code).toBe(1);
    expect(stderr.text()).toBe("Unexpected error: kaput\n");

    const jsonOut = new CaptureStream();
    await runCli(["login", "--dry-run", "--json", "--server", fake.url], { stdout: jsonOut, stderr: new CaptureStream(), hostname: boom, env: { EVALCTL_CONFIG: sandbox.configPath } });
    expect(parse(jsonOut.text())).toMatchObject({ ok: false, error: "unexpected_error", message: "Unexpected error: kaput", exit_code: 1 });
  });

  it("prints a stack trace only when EVALCTL_DEBUG is set", async () => {
    const boom = (): string => {
      throw new Error("kaput");
    };
    const quiet = new CaptureStream();
    await runCli(["login", "--dry-run", "--server", fake.url], { stdout: new CaptureStream(), stderr: quiet, hostname: boom, env: { EVALCTL_CONFIG: sandbox.configPath } });
    expect(quiet.text()).not.toContain("at ");
    const loud = new CaptureStream();
    await runCli(["login", "--dry-run", "--server", fake.url], {
      stdout: new CaptureStream(),
      stderr: loud,
      hostname: boom,
      env: { EVALCTL_CONFIG: sandbox.configPath, EVALCTL_DEBUG: "1" },
    });
    expect(loud.text()).toContain("kaput");
    expect(loud.text()).toMatch(/\n\s+at /);
  });

  it("keeps simultaneous runs apart", async () => {
    const [version, help, failure] = await Promise.all([run(["--version"], sandbox), run(["--help"], sandbox), run(["bogus"], sandbox)]);
    expect(version.stdout).toBe(`evalctl ${VERSION}\n`);
    expect(help.stdout).toContain("Usage: evalctl");
    expect(help.stdout).not.toContain("Unknown command");
    expect(failure.stderr).toContain("Unknown command: bogus");
    expect(failure.stdout).toBe("");
  });
});
