import { chmodSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EMAIL, PASSWORD, startFakeServer, type FakeServer } from "./helpers/fake-server.js";
import { Sandbox, run, type Captured } from "./helpers/run-cli.js";

const posixOnly = process.platform === "win32" ? describe.skip : describe;
const canDenyWrites = process.platform !== "win32" && process.getuid?.() !== 0;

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
const saved = (): Record<string, unknown> => sandbox.config() ?? {};
const savedToken = (): string => String(saved()["token"]);
const bodyOf = (method: string, path: string): Record<string, unknown> =>
  (fake.lastRequest(method, path)?.body ?? {}) as Record<string, unknown>;
const logins = (): number => fake.requests.filter((request) => request.method === "POST" && request.path === "/api/tokens").length;

async function signIn(extra: string[] = [], server: FakeServer = fake): Promise<Captured> {
  return run(["login", "--server", server.url, "--email", EMAIL, "--password-stdin", ...extra], sandbox, { stdin: `${PASSWORD}\n` });
}

async function signedIn(extra: string[] = []): Promise<void> {
  const result = await signIn(extra);
  expect(result.code).toBe(0);
}

describe("login", () => {
  it("trades the password for a token and saves the token, never the password", async () => {
    const result = await signIn();
    expect(result.code).toBe(0);
    expect(result.stdout).toContain(`Logged in as ${EMAIL} (read_write) on ${fake.url}`);
    expect(result.stdout).toContain("Token: tid1 (prefix tok_exampl), expires ");
    expect(result.stdout).toContain(`Saved config: ${sandbox.configPath}`);
    if (process.platform === "win32") {
      expect(result.stderr).toContain("Windows ACLs apply");
    } else {
      expect(result.stderr).toBe("");
    }

    const config = saved();
    expect(config).toMatchObject({ server: fake.url, token_id: "tid1", email: EMAIL, scope: "read_write", label: "evalctl@testhost" });
    expect(String(config["token"])).toMatch(/^tok_example1_[0-9a-f]{24}$/);
    expect(config["password"]).toBeUndefined();
    expect(config["saved_at"]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect(typeof config["abs_expires"]).toBe("number");
    expect(JSON.stringify(config)).not.toContain(PASSWORD);
  });

  it("never prints the token or the password", async () => {
    for (const extra of [[], ["--json"]]) {
      const result = await signIn(extra);
      expect(result.code).toBe(0);
      const everything = result.stdout + result.stderr;
      expect(everything).not.toContain(savedToken());
      expect(everything).not.toContain(PASSWORD);
    }
  });

  it("answers --json with the token's details but not the token", async () => {
    const result = await signIn(["--json"]);
    const summary = parse(result.stdout);
    expect(summary).toMatchObject({ token_id: "tid1", email: EMAIL, scope: "read_write", prefix: "tok_exampl", server: fake.url, config_path: sandbox.configPath });
    expect(summary).not.toHaveProperty("token");
    expect(summary).not.toHaveProperty("password");
  });

  it("sends one plain JSON request with the exact length and nothing a browser would add", async () => {
    await signedIn();
    const request = fake.lastRequest("POST", "/api/tokens");
    expect(request?.body).toEqual({ email: EMAIL, password: PASSWORD, scope: "read_write", label: "evalctl@testhost" });
    expect(request?.headers["content-length"]).toBe(String(request?.rawBody.byteLength));
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(request?.headers["authorization"]).toBeUndefined();
    expect(request?.headers["origin"]).toBeUndefined();
    expect(request?.headers["sec-fetch-site"]).toBeUndefined();
    expect(String(request?.headers["user-agent"])).toMatch(/^evalctl\/\d/);
  });

  it("measures the body in bytes, not characters, for a non-ASCII label", async () => {
    await signedIn(["--label", "Équipe QA \u{1F600}"]);
    const request = fake.lastRequest("POST", "/api/tokens");
    expect(request?.headers["content-length"]).toBe(String(request?.rawBody.byteLength));
    expect(saved()["label"]).toBe("Équipe QA \u{1F600}");
  });

  it("passes the scope, lifetime and idle timeout through", async () => {
    await signedIn(["--scope", "read", "--ttl-hours", "2", "--idle-s", "600", "--label", "ci run"]);
    expect(bodyOf("POST", "/api/tokens")).toMatchObject({ scope: "read", ttl_s: 7200, idle_s: 600, label: "ci run" });
    expect(saved()).toMatchObject({ scope: "read", label: "ci run", idle_seconds: 600 });
    const expires = Number(saved()["abs_expires"]);
    expect(expires).toBeGreaterThan(Date.now() / 1000 + 7100);
    expect(expires).toBeLessThan(Date.now() / 1000 + 7300);

    await signedIn(["--ttl-s", "3600"]);
    expect(bodyOf("POST", "/api/tokens")["ttl_s"]).toBe(3600);
  });

  it("rounds a fractional number of hours to whole seconds", async () => {
    await signedIn(["--ttl-hours", "1.5"]);
    expect(bodyOf("POST", "/api/tokens")["ttl_s"]).toBe(5400);
  });

  it.each([
    [["--ttl-hours", "1", "--ttl-s", "3600"], "either --ttl-hours or --ttl-s"],
    [["--ttl-hours", "abc"], "--ttl-hours must be a positive finite number"],
    [["--ttl-hours", "0"], "--ttl-hours must be a positive finite number"],
    [["--ttl-hours", "Infinity"], "--ttl-hours must be a positive finite number"],
    [["--ttl-hours", " "], "--ttl-hours must be a positive finite number"],
    [["--ttl-hours", "1e308"], "--ttl-hours must be a positive number of hours that fits in whole seconds"],
    [["--ttl-hours", "9007199254740993"], "--ttl-hours must be a positive number of hours that fits in whole seconds"],
    [["--ttl-s", "99999999999999999999"], "--ttl-s must be a positive whole number"],
    [["--ttl-s", "9007199254740993"], "--ttl-s must be a positive whole number"],
    [["--idle-s", "99999999999999999999"], "--idle-s must be a positive whole number"],
    [["--ttl-s", "1.5"], "--ttl-s must be a positive whole number"],
    [["--ttl-s", "0"], "--ttl-s must be a positive whole number"],
    [["--ttl-s", "12abc"], "--ttl-s must be a positive whole number"],
    [["--idle-s=0"], "--idle-s must be a positive whole number"],
    [["--idle-s", "ten"], "--idle-s must be a positive whole number"],
  ])("rejects %j before any request is made", async (extra, message) => {
    const result = await signIn(extra);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
    expect(fake.requests).toHaveLength(0);
    expect(sandbox.config()).toBeUndefined();
  });

  it("exits 2 when the server finds the requested lifetime too short", async () => {
    const result = await signIn(["--ttl-hours", "0.5"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("HTTP 422 (invalid_token): ttl_s must be an integer between 3600 and 604800");
    expect(sandbox.config()).toBeUndefined();
  });

  it("exits 3 for a wrong password and saves nothing", async () => {
    const result = await run(["login", "--server", fake.url, "--email", EMAIL, "--password-stdin"], sandbox, { stdin: "wrong-password\n" });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("HTTP 401 (invalid_credentials): That email and password do not match.");
    expect(result.stderr).not.toContain("wrong-password");
    expect(sandbox.config()).toBeUndefined();
  });

  it("answers a wrong password with the error object under --json", async () => {
    const result = await run(["login", "--server", fake.url, "--email", EMAIL, "--password-stdin", "--json"], sandbox, { stdin: "nope\n" });
    expect(result.code).toBe(3);
    expect(result.stderr).toBe("");
    expect(parse(result.stdout)).toMatchObject({ ok: false, error: "invalid_credentials", exit_code: 3 });
    expect(result.stdout).not.toContain("nope");
  });

  it("needs --email when stdin is not a terminal", async () => {
    const result = await run(["login", "--server", fake.url, "--password-stdin"], sandbox, { stdin: `${PASSWORD}\n` });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Pass --email when stdin is not interactive.");
    expect(fake.requests).toHaveLength(0);
  });

  it("refuses an empty password, and never prompts for one without a terminal", async () => {
    const empty = await run(["login", "--server", fake.url, "--email", EMAIL, "--password-stdin"], sandbox, { stdin: "\n" });
    expect(empty.code).toBe(2);
    expect(empty.stderr).toContain("Email and password are required.");
    const noStdin = await run(["login", "--server", fake.url, "--email", EMAIL], sandbox);
    expect(noStdin.code).toBe(2);
    expect(noStdin.stderr).toContain("--password-stdin");
    expect(fake.requests).toHaveLength(0);
  });

  it("asks for the email and the password on a terminal, without echoing the password", async () => {
    const result = await run(["login", "--server", fake.url], sandbox, {
      tty: [
        { waitFor: "Email: ", send: `${EMAIL}\n` },
        { waitFor: "Password: ", send: `${PASSWORD}\r` },
      ],
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Email: ");
    expect(result.stderr).toContain("Password: ");
    expect(result.stderr).not.toContain(PASSWORD);
    expect(result.stdout).not.toContain(PASSWORD);
    expect(bodyOf("POST", "/api/tokens")).toMatchObject({ email: EMAIL, password: PASSWORD });
    expect(saved()["email"]).toBe(EMAIL);
  });

  it("asks only for the password when the email was given", async () => {
    const result = await run(["login", "--server", fake.url, "--email", EMAIL], sandbox, {
      tty: [{ waitFor: "Password: ", send: `${PASSWORD}\r` }],
    });
    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain("Email: ");
  });

  it("takes the server from EVALCTL_SERVER and normalizes a trailing slash", async () => {
    const result = await run(["login", "--email", EMAIL, "--password-stdin"], sandbox, {
      stdin: `${PASSWORD}\n`,
      env: { EVALCTL_SERVER: `${fake.url}//` },
    });
    expect(result.code).toBe(0);
    expect(saved()["server"]).toBe(fake.url);
  });

  it("refuses a server URL with credentials in it, without echoing them", async () => {
    const result = await run(["login", "--server", "https://user:secret@eval.example.com", "--email", EMAIL, "--password-stdin"], sandbox, {
      stdin: `${PASSWORD}\n`,
    });
    expect(result.code).toBe(2);
    expect(result.stderr).not.toContain("secret");
  });

  it("keeps the other settings in the config file and drops a legacy password", async () => {
    sandbox.writeConfig({ server: fake.url, note: "keep me", password: "legacy-secret" });
    await signedIn();
    const config = saved();
    expect(config["note"]).toBe("keep me");
    expect(config["password"]).toBeUndefined();
    expect(JSON.stringify(config)).not.toContain("legacy-secret");
    expect(config["token_id"]).toBe("tid1");
  });

  it("replaces an earlier login with the new token", async () => {
    await signedIn();
    const first = savedToken();
    await signedIn();
    expect(savedToken()).not.toBe(first);
    expect(saved()["token_id"]).toBe("tid2");
    expect(fake.state.tokens.size).toBe(2);
  });

  posixOnly("on POSIX", () => {
    it("writes the config as 0600 in a 0700 folder", async () => {
      await signedIn();
      expect(statSync(sandbox.configPath).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(sandbox.configPath)).mode & 0o777).toBe(0o700);
    });

    it("tightens an older config file that is open to others", async () => {
      sandbox.writeConfig({ server: fake.url }, 0o644);
      const result = await signIn();
      expect(result.code).toBe(0);
      expect(statSync(sandbox.configPath).mode & 0o777).toBe(0o600);
    });
  });

  it("mentions Windows ACLs on win32 instead of file modes", async () => {
    const result = await run(["login", "--server", fake.url, "--email", EMAIL, "--password-stdin"], sandbox, {
      stdin: `${PASSWORD}\n`,
      platform: "win32",
    });
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Note: Windows ACLs apply");
  });

  describe("--dry-run", () => {
    it("makes no request, reads no password and writes no config", async () => {
      const result = await run(["login", "--dry-run", "--server", fake.url, "--email", EMAIL, "--scope", "read"], sandbox);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain(`Dry run: would log in to ${fake.url} as ${EMAIL} with scope read.`);
      expect(result.stdout).toContain(`would save the token in ${sandbox.configPath}; nothing was sent.`);
      expect(fake.requests).toHaveLength(0);
      expect(sandbox.config()).toBeUndefined();
    });

    it("prints the plan as JSON, with the email as null when none was given", async () => {
      const result = await run(["login", "--dry-run", "--json", "--server", fake.url, "--ttl-hours", "1"], sandbox);
      expect(parse(result.stdout)).toEqual({
        ok: true,
        dry_run: true,
        action: "login",
        server: fake.url,
        email: null,
        scope: "read_write",
        label: "evalctl@testhost",
        ttl_s: 3600,
        idle_s: null,
        config_path: sandbox.configPath,
      });
    });

    it("still checks the options, and warns about plain HTTP to a remote host", async () => {
      const bad = await run(["login", "--dry-run", "--server", fake.url, "--ttl-s", "-"], sandbox);
      expect(bad.code).toBe(2);
      const warned = await run(["login", "--dry-run", "--server", "http://eval.example.com"], sandbox);
      expect(warned.code).toBe(0);
      expect(warned.stderr).toContain("Warning: logging in over unencrypted HTTP (http://eval.example.com)");
      const quiet = await run(["login", "--dry-run", "--server", fake.url], sandbox);
      expect(quiet.stderr).toBe("");
      const secure = await run(["login", "--dry-run", "--server", "https://eval.example.com"], sandbox);
      expect(secure.stderr).toBe("");
    });
  });

  describe("rate limits", () => {
    const login = (sleeps: number[]): Promise<Captured> =>
      run(["login", "--server", fake.url, "--email", EMAIL, "--password-stdin"], sandbox, {
        stdin: `${PASSWORD}\n`,
        clientOptions: {
          sleepFn: (ms) => {
            sleeps.push(ms);
            return Promise.resolve();
          },
        },
      });

    it("waits and tries again when the server says how long", async () => {
      fake.state.rateLimit = { remaining: 1, retryAfter: 2 };
      const sleeps: number[] = [];
      const result = await login(sleeps);
      expect(result.code).toBe(0);
      expect(sleeps).toEqual([2000]);
      expect(logins()).toBe(2);
    });

    it("gives up after two retries when the waits stay short", async () => {
      fake.state.rateLimit = { remaining: 10, retryAfter: 5 };
      const sleeps: number[] = [];
      const result = await login(sleeps);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("HTTP 429 (too_many_attempts)");
      expect(sleeps).toEqual([5000, 5000]);
      expect(logins()).toBe(3);
      expect(sandbox.config()).toBeUndefined();
    });

    it("fails at once, saying how long to wait, when the server asks for more than five seconds", async () => {
      fake.state.rateLimit = { remaining: 10, retryAfter: 60 };
      const sleeps: number[] = [];
      const result = await login(sleeps);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("HTTP 429 (too_many_attempts)");
      expect(result.stderr).toContain("Try again in 60 s.");
      expect(sleeps).toEqual([]);
      expect(logins()).toBe(1);
      expect(sandbox.config()).toBeUndefined();
    });

    it("does not retry a limit that gives no wait time", async () => {
      fake.state.rateLimit = { remaining: 1, retryAfter: null };
      const sleeps: number[] = [];
      const result = await login(sleeps);
      expect(result.code).toBe(1);
      expect(sleeps).toEqual([]);
      expect(logins()).toBe(1);
    });
  });

  describe("when the config cannot be saved", () => {
    const denied = canDenyWrites ? it : it.skip;

    denied("takes the new token back from the server and says what went wrong", async () => {
      const folder = dirname(sandbox.configPath);
      mkdirSync(folder, { mode: 0o500 });
      try {
        const result = await signIn();
        expect(result.code).toBe(1);
        expect(result.stderr).not.toContain("Logged in");
        expect(fake.requests.map((request) => `${request.method} ${request.path}`)).toEqual([
          "POST /api/tokens",
          "DELETE /api/tokens/current",
        ]);
        expect(fake.state.tokens.size).toBe(0);
        expect(result.stdout + result.stderr).not.toMatch(/tok_example\d_[0-9a-f]{24}/);
      } finally {
        chmodSync(folder, 0o700);
      }
    });

    denied("still reports the save error if revoking the newly minted token also fails", async () => {
      const folder = dirname(sandbox.configPath);
      mkdirSync(folder, { mode: 0o500 });
      fake.state.scripted.set("DELETE /api/tokens/current", { status: 500, body: { error: "server_error", message: "boom" } });
      try {
        const result = await signIn();
        expect(result.code).toBe(1);
        expect(result.stderr).toContain("Could not save config file");
      } finally {
        chmodSync(folder, 0o700);
      }
    });
  });

  it("exits 1 when the server login response omits a required field", async () => {
    fake.state.scripted.set("POST /api/tokens", { status: 201, body: { token: "tok_example1_abc", email: EMAIL, scope: "read_write" } });
    const result = await signIn();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain('Unexpected login response: "token_id" is missing.');
    expect(sandbox.config()).toBeUndefined();
  });
});

describe("logout", () => {
  it("revokes the token on the server and removes it from the config", async () => {
    await signedIn();
    const result = await run(["logout"], sandbox);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("Logged out; server token revoked and local config cleared.\n");
    expect(fake.state.tokens.size).toBe(0);
    const config = saved();
    for (const key of ["token", "token_id", "password"]) {
      expect(config).not.toHaveProperty(key);
    }
    expect(config["server"]).toBe(fake.url);
  });

  it("answers --json", async () => {
    await signedIn();
    const result = await run(["logout", "--json"], sandbox);
    expect(parse(result.stdout)).toEqual({ ok: true, server_revoked: true, config_cleared: true });
  });

  it("can be repeated: the second run only says there was nothing to revoke", async () => {
    await signedIn();
    await run(["logout"], sandbox);
    const requestsBefore = fake.requests.length;
    const again = await run(["logout"], sandbox);
    expect(again.code).toBe(0);
    expect(again.stdout).toBe("Logged out locally. No active token configured.\n");
    expect(fake.requests).toHaveLength(requestsBefore);
    const json = await run(["logout", "--json"], sandbox);
    expect(parse(json.stdout)).toEqual({ ok: true, server_revoked: false, config_cleared: false, note: "No active token configured." });
  });

  it("works with no config at all", async () => {
    const result = await run(["logout"], sandbox);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("Logged out locally. No active token configured.\n");
    expect(sandbox.config()).toBeUndefined();
  });

  it("still clears the config when the server no longer knows the token", async () => {
    await signedIn();
    fake.state.tokens.clear();
    const result = await run(["logout", "--json"], sandbox);
    expect(result.code).toBe(0);
    expect(parse(result.stdout)).toEqual({
      ok: true,
      server_revoked: false,
      config_cleared: true,
      note: "Token was already expired or revoked on server.",
    });
    expect(saved()).not.toHaveProperty("token");
  });

  it("leaves the saved login alone when the token comes from the environment", async () => {
    await signedIn();
    const result = await run(["logout", "--json"], sandbox, { env: { EVALCTL_TOKEN: "tok_example_unknown" } });
    expect(result.code).toBe(0);
    expect(parse(result.stdout)).toMatchObject({ ok: true, server_revoked: false, config_cleared: false });
    expect(fake.lastRequest("DELETE", "/api/tokens/current")?.headers["authorization"]).toBe("Bearer tok_example_unknown");
    expect(fake.state.tokens.size).toBe(1);
    expect(saved()).toHaveProperty("token");

    const envToken = savedToken();
    const revokedText = await run(["logout"], sandbox, { env: { EVALCTL_TOKEN: envToken } });
    expect(revokedText.code).toBe(0);
    expect(revokedText.stdout).toBe("Logged out; server token revoked (local config left intact).\n");
    expect(saved()).toHaveProperty("token", envToken);
    expect(fake.state.tokens.size).toBe(0);
  });

  it("neither sends the saved token to another server nor clears the saved login for it", async () => {
    await signedIn();
    const other = await startFakeServer();
    try {
      const result = await run(["logout", "--server", other.url, "--json"], sandbox);
      expect(result.code).toBe(0);
      expect(parse(result.stdout)).toMatchObject({ server_revoked: false, config_cleared: false, note: "No active token configured." });
      expect(other.requests).toHaveLength(0);
      expect(saved()).toHaveProperty("token");
      expect(fake.state.tokens.size).toBe(1);
    } finally {
      await other.close();
    }
  });

  it("with --dry-run changes nothing", async () => {
    await signedIn();
    const requestsBefore = fake.requests.length;
    const json = await run(["logout", "--dry-run", "--json"], sandbox);
    expect(parse(json.stdout)).toEqual({ ok: true, dry_run: true, server: fake.url, would_revoke_server: true, would_clear_config: true });
    const text = await run(["logout", "--dry-run"], sandbox);
    expect(text.stdout).toBe(`Dry run: would logout on ${fake.url} (revoke_server=true, clear_config=true).\n`);
    expect(fake.requests).toHaveLength(requestsBefore);
    expect(saved()).toHaveProperty("token");
  });
});

describe("tokens", () => {
  it("lists the account's tokens as a table", async () => {
    await signedIn(["--label", "laptop"]);
    const result = await run(["tokens", "list"], sandbox);
    expect(result.code).toBe(0);
    const [header, rule, row] = result.stdout.split("\n");
    expect(header).toMatch(/^TOKEN_ID\s+PREFIX\s+SCOPE\s+LABEL\s+LAST_USED\s+EXPIRES$/);
    expect(rule).toMatch(/^-+\s+-+/);
    expect(row).toMatch(/^tid1\s+tok_exampl\s+read_write\s+laptop\s+\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}Z\s+\d{4}-/);
    expect(result.stdout).not.toContain(savedToken());
  });

  it("lists as JSON without any token value", async () => {
    await signedIn();
    const result = await run(["tokens", "list", "--json"], sandbox);
    const body = parse(result.stdout);
    expect(body["tokens"]).toHaveLength(1);
    expect(result.stdout).not.toContain(savedToken());
    expect(result.stdout).not.toContain('"token":');
  });

  it("says so when there are no tokens, and shows a dash for a missing label", async () => {
    await signedIn();
    fake.state.scripted.set("GET /api/tokens", { status: 200, body: { tokens: [] } });
    expect((await run(["tokens", "list"], sandbox)).stdout).toBe("No active API tokens.\n");
    fake.state.scripted.set("GET /api/tokens", {
      status: 200,
      body: { tokens: [{ token_id: "t9", prefix: "tok_exampl", scope: "read", label: "", last_used: null, abs_expires: 1_767_225_600 }] },
    });
    const row = (await run(["tokens", "list"], sandbox)).stdout.split("\n")[2];
    expect(row).toMatch(/^t9\s+tok_exampl\s+read\s+-\s+-\s+2026-01-01 00:00:00Z$/);
  });

  it("needs a login", async () => {
    const result = await run(["tokens", "list", "--server", fake.url], sandbox);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("No API token configured. Run 'login' or set EVALCTL_TOKEN.");
    expect(fake.requests).toHaveLength(0);
  });

  describe("revoke", () => {
    it("revokes one token by id", async () => {
      await signedIn();
      await signedIn();
      expect(fake.state.tokens.size).toBe(2);
      const result = await run(["tokens", "revoke", "tid1"], sandbox);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("Revoked token tid1.\n");
      expect([...fake.state.tokens.values()].map((token) => token.token_id)).toEqual(["tid2"]);
    });

    it("answers --json with the server's reply", async () => {
      await signedIn();
      await signedIn();
      const result = await run(["tokens", "revoke", "tid1", "--json"], sandbox);
      expect(parse(result.stdout)).toEqual({ ok: true, deleted: "tid1" });
    });

    it.each([[""], ["   "]])("refuses an empty token id %j before any request, instead of calling the collection route", async (id) => {
      await signedIn();
      fake.requests.length = 0;
      const result = await run(["tokens", "revoke", id], sandbox);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("Pass the ID of the token to revoke");
      expect(fake.requests).toHaveLength(0);
    });

    it("never prints control characters from a token id, in a dry run", async () => {
      await signedIn();
      const result = await run(["tokens", "revoke", "tid\u001b[31m\nred", "--dry-run"], sandbox);
      expect(result.code).toBe(0);
      expect(result.stdout).not.toContain("\u001b");
      expect(result.stdout.trimEnd().split("\n")).toHaveLength(1);
    });

    it("exits 1 for a token that does not exist", async () => {
      await signedIn();
      const result = await run(["tokens", "revoke", "nope"], sandbox);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("HTTP 404 (not_found): Token not found.");
    });

    it("encodes the id in the path", async () => {
      await signedIn();
      const result = await run(["tokens", "revoke", "a/b c?x#y"], sandbox);
      expect(result.code).toBe(1);
      const request = fake.requests.find((candidate) => candidate.method === "DELETE");
      expect(request?.path).toBe("/api/tokens/a%2Fb%20c%3Fx%23y");
    });

    it("exits 3 for a read-only token", async () => {
      await signedIn(["--scope", "read"]);
      const result = await run(["tokens", "revoke", "tid1"], sandbox);
      expect(result.code).toBe(3);
      expect(result.stderr).toContain("HTTP 403 (insufficient_token_scope)");
    });

    it("with --dry-run sends nothing", async () => {
      await signedIn();
      const before = fake.requests.length;
      const text = await run(["tokens", "revoke", "tid1", "--dry-run"], sandbox);
      expect(text.stdout).toBe("Dry run: would revoke token 'tid1'.\n");
      const json = await run(["tokens", "revoke", "tid1", "--dry-run", "--json"], sandbox);
      expect(parse(json.stdout)).toEqual({ ok: true, dry_run: true, action: "revoke", token_id: "tid1" });
      expect(fake.requests).toHaveLength(before);
      expect(fake.state.tokens.size).toBe(1);
    });
  });

  describe("revoke-all", () => {
    it("revokes every token with --yes, sends an empty JSON object and forgets the saved token", async () => {
      await signedIn();
      await signedIn();
      const result = await run(["tokens", "revoke-all", "--yes"], sandbox);
      expect(result.code).toBe(0);
      expect(result.stdout).toBe("Revoked 2 token(s).\n");
      const request = fake.lastRequest("POST", "/api/tokens/revoke-all");
      expect(request?.body).toEqual({});
      expect(request?.headers["content-length"]).toBe("2");
      expect(fake.state.tokens.size).toBe(0);
      expect(saved()).not.toHaveProperty("token");
      expect(saved()["server"]).toBe(fake.url);
    });

    it("answers --json with the server's reply", async () => {
      await signedIn();
      const result = await run(["tokens", "revoke-all", "-y", "--json"], sandbox);
      expect(parse(result.stdout)).toEqual({ ok: true, revoked: 1 });
    });

    it("stops without --yes when there is no terminal to ask", async () => {
      await signedIn();
      const result = await run(["tokens", "revoke-all"], sandbox);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Confirmation requires --yes when stdin is not a terminal.");
      expect(fake.requests.some((request) => request.path === "/api/tokens/revoke-all")).toBe(false);
      expect(fake.state.tokens.size).toBe(1);
    });

    it("asks on a terminal, and only a yes revokes", async () => {
      await signedIn();
      const prompt = "Revoke ALL API tokens for this account? [y/N]: ";
      const no = await run(["tokens", "revoke-all"], sandbox, { tty: [{ waitFor: prompt, send: "n\r" }] });
      expect(no.code).toBe(1);
      expect(fake.state.tokens.size).toBe(1);
      const yes = await run(["tokens", "revoke-all"], sandbox, { tty: [{ waitFor: prompt, send: "y\r" }] });
      expect(yes.code).toBe(0);
      expect(fake.state.tokens.size).toBe(0);
    });

    it("keeps the saved login when the token came from the environment", async () => {
      await signedIn();
      const result = await run(["tokens", "revoke-all", "--yes"], sandbox, { env: { EVALCTL_TOKEN: savedToken() } });
      expect(result.code).toBe(0);
      expect(saved()).toHaveProperty("token");
    });

    it("keeps the saved login when it belongs to another server", async () => {
      await signedIn();
      const other = await startFakeServer();
      try {
        expect((await signIn([], other)).code).toBe(0);
        // The second login replaced the saved one; go back to the first server's token for a cross-server run.
        const config = saved();
        expect(config["server"]).toBe(other.url);
        const result = await run(["tokens", "revoke-all", "--yes", "--server", fake.url], sandbox, {
          env: { EVALCTL_TOKEN: [...fake.state.tokens.keys()][0] ?? "" },
        });
        expect(result.code).toBe(0);
        expect(saved()).toHaveProperty("token", config["token"]);
        expect(other.state.tokens.size).toBe(1);
      } finally {
        await other.close();
      }
    });

    it("with --dry-run asks nothing and sends nothing", async () => {
      await signedIn();
      const before = fake.requests.length;
      const text = await run(["tokens", "revoke-all", "--dry-run"], sandbox);
      expect(text.stdout).toBe("Dry run: would revoke ALL API tokens for this account.\n");
      const json = await run(["tokens", "revoke-all", "--dry-run", "--json"], sandbox);
      expect(parse(json.stdout)).toEqual({ ok: true, dry_run: true, action: "revoke-all" });
      expect(fake.requests).toHaveLength(before);
    });

    it("also clears the local saved login when revoking the currently saved token", async () => {
      await signedIn();
      const currentId = String(saved()["token_id"]);
      const result = await run(["tokens", "revoke", currentId], sandbox);
      expect(result.code).toBe(0);
      expect(saved()).not.toHaveProperty("token");
      expect(saved()).not.toHaveProperty("token_id");
    });

    it("fails fast with exit 3 on revoke-all without prompting when not logged in", async () => {
      const result = await run(["tokens", "revoke-all", "--server", fake.url], sandbox);
      expect(result.code).toBe(3);
      expect(result.stderr).toContain("No API token configured.");
    });

    it("clears local login offline with logout --local and hints --local on unreachable server", async () => {
      await signedIn();
      const gone = await startFakeServer();
      const deadUrl = gone.url;
      await gone.close();
      writeFileSync(sandbox.configPath, JSON.stringify({ ...saved(), server: deadUrl }));

      const failed = await run(["logout"], sandbox);
      expect(failed.code).toBe(1);
      expect(failed.stderr).toContain("--local");
      expect(saved()).toHaveProperty("token");

      const dry = await run(["logout", "--local", "--dry-run", "--json"], sandbox);
      expect(dry.code).toBe(0);
      expect(parse(dry.stdout)).toMatchObject({ would_revoke_server: false, would_clear_config: true });

      const local = await run(["logout", "--local", "--json"], sandbox);
      expect(local.code).toBe(0);
      expect(parse(local.stdout)).toMatchObject({ ok: true, server_revoked: false, config_cleared: true });
      expect(saved()).not.toHaveProperty("token");
    });

    it("gives an actionable hint on token_limit_reached and refuses TTY --password-stdin without --email", async () => {
      fake.state.scripted.set("POST /api/tokens", { status: 429, body: { error: "token_limit_reached", message: "Too many tokens." } });
      const capped = await run(["login", "--server", fake.url, "--email", EMAIL, "--password-stdin"], sandbox, { stdin: PASSWORD });
      expect(capped.code).toBe(1);
      expect(capped.stderr).toContain("tokens revoke");

      const ttyMismatch = await run(["login", "--server", fake.url, "--password-stdin"], sandbox, { tty: [] });
      expect(ttyMismatch.code).toBe(2);
      expect(ttyMismatch.stderr).toContain("Pass --email when using --password-stdin.");
    });

    it("marks a protocol check failure in doctor when the server advertises a newer CLI min-version", async () => {
      await signedIn();
      fake.state.scripted.set("GET /api/me", {
        status: 200,
        headers: { "x-eval-cli-min-version": "99" },
        body: { auth: true, email: EMAIL, scope: { every: true } },
      });
      const result = await run(["doctor", "--json"], sandbox);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("CLI protocol v99");
      expect(parse(result.stdout)["checks"]).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "protocol", ok: false })]),
      );
    });

    it("emits exactly one cleartext HTTP warning in doctor both with and without a token", async () => {
      const fetchFn: typeof fetch = (input) => {
        const path = new URL(String(input)).pathname;
        if (path === "/healthz") {
          return Promise.resolve(new Response(JSON.stringify({ status: "ok" }), { status: 200, headers: { "content-type": "application/json" } }));
        }
        if (path === "/api/me") {
          return Promise.resolve(
            new Response(JSON.stringify({ auth: true, email: EMAIL, scope: { every: true } }), {
              status: 200, headers: { "content-type": "application/json" },
            }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ can_edit: true, can_run: true, revision: "abcdef01" }), {
            status: 200, headers: { "content-type": "application/json" },
          }),
        );
      };
      const unauth = await run(["doctor", "--server", "http://eval.example.com"], sandbox, { clientOptions: { fetchFn } });
      expect(unauth.stderr.match(/unencrypted HTTP/g)).toHaveLength(1);
      const authed = await run(["doctor", "--server", "http://eval.example.com"], sandbox, {
        env: { EVALCTL_TOKEN: "tok_example_env" },
        clientOptions: { fetchFn },
      });
      expect(authed.code).toBe(0);
      expect(authed.stderr.match(/unencrypted HTTP/g)).toHaveLength(1);
    });

    it("exits 3 for a read-only token and keeps the saved login", async () => {
      await signedIn(["--scope", "read"]);
      const result = await run(["tokens", "revoke-all", "--yes"], sandbox);
      expect(result.code).toBe(3);
      expect(saved()).toHaveProperty("token");
      expect(fake.state.tokens.size).toBe(1);
    });
  });
});

describe("whoami", () => {
  it("shows the identity and the permissions", async () => {
    await signedIn();
    const result = await run(["whoami"], sandbox);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      [
        `Email: ${EMAIL}`,
        "Scope: acme / #evals",
        "Token scope: read_write",
        "Place: acme / #evals (rev abcdef01)",
        "Permissions: can_edit=true, can_run=true",
        "Eligible twins: Example Agent, Beta Agent",
        "",
      ].join("\n"),
    );
  });

  it("shows a read-only token's permissions and formats all-places or disabled-auth identities", async () => {
    await signedIn(["--scope", "read"]);
    const readOut = (await run(["whoami"], sandbox)).stdout;
    expect(readOut).toContain("Token scope: read");
    expect(readOut).toContain("Permissions: can_edit=false, can_run=false");

    fake.state.scripted.set("GET /api/me", { status: 200, body: { auth: true, email: EMAIL, scope: { every: true } } });
    expect((await run(["whoami"], sandbox)).stdout).toContain("Scope: all places");

    fake.state.scripted.set("GET /api/me", { status: 200, body: { auth: false } });
    expect((await run(["whoami"], sandbox)).stdout).toContain("Email: (auth disabled)");

    fake.state.scripted.set("GET /api/me", { status: 200, body: {} });
    const bad = await run(["whoami"], sandbox);
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('"auth" field is missing');
  });

  it("answers --json with both replies", async () => {
    await signedIn();
    const body = parse((await run(["whoami", "--json"], sandbox)).stdout);
    expect(body["me"]).toMatchObject({ auth: true, email: EMAIL });
    expect(body["meta"]).toMatchObject({ can_edit: true, default_twin: "Example Agent" });
    expect(body).not.toHaveProperty("meta_error");
  });

  it.each([404, 503])("still answers when the authoring lookup gives %i", async (status) => {
    await signedIn();
    fake.state.metaStatus = status;
    const text = await run(["whoami"], sandbox);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain(`Email: ${EMAIL}`);
    expect(text.stdout).toContain("Authoring meta unavailable: Authoring is not available here.");
    expect(text.stdout).not.toContain("Permissions:");
    const json = parse((await run(["whoami", "--json"], sandbox)).stdout);
    expect(json["meta"]).toBeNull();
    expect(json["meta_error"]).toMatchObject({ error: "not_found" });
  });

  it("displays trusted loopback identity and handles meta errors without a message", async () => {
    await signedIn();
    fake.state.scripted.set("GET /api/me", { status: 200, body: { auth: true, email: null, scope: null } });
    fake.state.scripted.set("GET /api/scenarios/meta", { status: 503, body: {} });
    const result = await run(["whoami"], sandbox);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Email: (trusted loopback)");
    expect(result.stdout).toContain("Scope: null");
    expect(result.stdout).toContain("Authoring meta unavailable: unknown error");
  });

  it("exits 3 without a token, in JSON too", async () => {
    const text = await run(["whoami", "--server", fake.url], sandbox);
    expect(text.code).toBe(3);
    expect(text.stderr).toContain("No API token configured.");
    const json = await run(["whoami", "--server", fake.url, "--json"], sandbox);
    expect(json.code).toBe(3);
    expect(parse(json.stdout)).toMatchObject({ ok: false, error: "not_logged_in", exit_code: 3 });
    expect(fake.requests).toHaveLength(0);
  });

  it("exits 3 with the server's error object for a revoked token", async () => {
    await signedIn();
    fake.state.tokens.clear();
    const text = await run(["whoami"], sandbox);
    expect(text.code).toBe(3);
    expect(text.stderr).toContain("HTTP 401 (sign_in_required): Sign in to continue.");
    const json = await run(["whoami", "--json"], sandbox);
    // The server's own fields are kept; `message` is the full one-line diagnostic the text mode prints.
    expect(parse(json.stdout)).toEqual({
      error: "sign_in_required",
      message: "HTTP 401 (sign_in_required): Sign in to continue.",
      login: "/login",
      ok: false,
      exit_code: 3,
    });
  });

  it("sends the saved token as a Bearer header and nothing a browser would add", async () => {
    await signedIn();
    await run(["whoami"], sandbox);
    const request = fake.lastRequest("GET", "/api/me");
    expect(request?.headers["authorization"]).toBe(`Bearer ${savedToken()}`);
    expect(request?.headers["origin"]).toBeUndefined();
    expect(request?.headers["sec-fetch-site"]).toBeUndefined();
    expect(request?.headers["content-length"]).toBeUndefined();
  });
});

describe("token isolation", () => {
  it("never sends a saved token to a server other than the one it was issued by", async () => {
    await signedIn();
    const other = await startFakeServer();
    try {
      for (const command of [["whoami"], ["tokens", "list"], ["twins"], ["doctor"]]) {
        await run([...command, "--server", other.url], sandbox);
      }
      expect(other.requests.every((request) => request.headers["authorization"] === undefined)).toBe(true);
      expect(JSON.stringify(other.requests.map((request) => request.headers))).not.toContain(savedToken());
    } finally {
      await other.close();
    }
  });

  it("also treats a different port, scheme or host on the same machine as another server", async () => {
    await signedIn();
    const sameHostOtherPort = await startFakeServer();
    try {
      const result = await run(["whoami", "--server", sameHostOtherPort.url], sandbox);
      expect(result.code).toBe(3);
      expect(sameHostOtherPort.requests).toHaveLength(0);
    } finally {
      await sameHostOtherPort.close();
    }
  });

  it("sends EVALCTL_TOKEN wherever the person points it", async () => {
    const other = await startFakeServer();
    try {
      const result = await run(["whoami", "--server", other.url], sandbox, { env: { EVALCTL_TOKEN: "tok_example_env" } });
      expect(result.code).toBe(3);
      expect(other.lastRequest("GET", "/api/me")?.headers["authorization"]).toBe("Bearer tok_example_env");
    } finally {
      await other.close();
    }
  });

  it("uses the saved token for the same server written differently", async () => {
    await signedIn();
    const spelled = `${fake.url.toUpperCase()}/`;
    expect(spelled).not.toBe(fake.url);
    const result = await run(["whoami", "--server", spelled, "--json"], sandbox);
    expect(result.code).toBe(0);
    expect(fake.lastRequest("GET", "/api/me")?.headers["authorization"]).toBe(`Bearer ${savedToken()}`);
  });
});

describe("doctor", () => {
  const names = (stdout: string): string[] => (parse(stdout)["checks"] as Array<{ name: string }>).map((check) => check.name);

  it("passes every check for a signed-in setup", async () => {
    await signedIn();
    const result = await run(["doctor"], sandbox);
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines.map((line) => line.split(":")[0])).toEqual(["[PASS] node", "[PASS] config_perms", "[PASS] healthz", "[PASS] auth", "[PASS] meta"]);
    expect(result.stdout).toContain("[PASS] healthz: status=ok");
    expect(result.stdout).toContain(`[PASS] auth: email=${EMAIL}`);
    expect(result.stdout).toContain("[PASS] meta: can_edit=true, can_run=true, rev=abcdef01");
  });

  it("answers --json with the same checks", async () => {
    await signedIn();
    const result = await run(["doctor", "--json"], sandbox);
    expect(result.code).toBe(0);
    expect(parse(result.stdout)["ok"]).toBe(true);
    expect(names(result.stdout)).toEqual(["node", "config_perms", "healthz", "auth", "meta"]);
  });

  it("exits 3 when no one has signed in, after still checking the server", async () => {
    const result = await run(["doctor", "--server", fake.url], sandbox);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("[PASS] healthz: status=ok");
    expect(result.stdout).toContain("[FAIL] auth: No token configured");
    expect(result.stdout).toContain("[PASS] config_perms: No config file at");
    expect(fake.requests.map((request) => request.path)).toEqual(["/healthz"]);
  });

  it("exits 3 when no server is configured at all", async () => {
    const result = await run(["doctor"], sandbox);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("[FAIL] server_url: Not configured");
    const json = await run(["doctor", "--json"], sandbox);
    expect(json.code).toBe(3);
    expect(parse(json.stdout)["ok"]).toBe(false);
  });

  it("exits 3 for a token the server no longer accepts, and skips the meta check", async () => {
    await signedIn();
    fake.state.tokens.clear();
    const result = await run(["doctor"], sandbox);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("[FAIL] auth: HTTP 401 (sign_in_required)");
    expect(result.stdout).not.toContain("meta");
  });

  it("exits 1 when the server cannot be reached", async () => {
    const gone = await startFakeServer();
    const url = gone.url;
    await gone.close();
    const result = await run(["doctor", "--server", url], sandbox, { env: { EVALCTL_TOKEN: "tok_example_env" } });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("[FAIL] healthz: Request to ");
    expect(result.stdout).toContain("[FAIL] auth: Request to ");
  });

  it("reports an invalid server address as a failed check with exit 2, and never echoes credentials typed into it", async () => {
    for (const server of ["ftp://eval.example.com", "https://qa:secret-pw@eval.example.com", "http://eval.example.com:0", "not a url"]) {
      const result = await run(["doctor", "--server", server], sandbox);
      expect(result.code).toBe(2);
      expect(result.stdout).toContain("[FAIL] server_url:");
      expect(result.stdout).not.toContain("secret-pw");
      expect(result.stderr).toBe("");
      const json = await run(["doctor", "--json", "--server", server], sandbox);
      expect(json.code).toBe(2);
      expect(parse(json.stdout)["ok"]).toBe(false);
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("does not call a server healthy unless it says status ok", async () => {
    await signedIn();
    fake.state.scripted.set("GET /healthz", { status: 200, body: { status: "starting" } });
    const result = await run(["doctor"], sandbox);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("[FAIL] healthz: status=starting");
    expect(result.stdout).toContain("[PASS] auth:");
    fake.state.scripted.set("GET /healthz", { status: 200, body: {} });
    expect((await run(["doctor"], sandbox)).code).toBe(1);
  });

  it("prints nothing a server or a token could use to steer the terminal", async () => {
    await signedIn();
    fake.state.scripted.set("GET /healthz", { status: 200, body: { status: "ok\u001b[2J\nPASS fake: forged" } });
    const result = await run(["doctor"], sandbox);
    expect(result.stdout).not.toContain("\u001b");
    expect(result.stdout.trimEnd().split("\n").filter((line) => line.startsWith("[PASS] fake"))).toEqual([]);
    expect(result.stdout.trimEnd().split("\n")).toHaveLength(5);
  });

  it("exits 1 when the authoring lookup fails", async () => {
    await signedIn();
    fake.state.metaStatus = 503;
    const result = await run(["doctor"], sandbox);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("[PASS] auth:");
    expect(result.stdout).toContain("[FAIL] meta: HTTP 503");
  });

  it("handles trusted loopback auth and preserves an earlier failure when meta also fails", async () => {
    await signedIn();
    fake.state.scripted.set("GET /api/me", { status: 200, body: { auth: true, email: null } });
    fake.state.metaStatus = 503;
    const result = await run(["doctor", "--json"], sandbox, { nodeVersion: "20.11.0" });
    expect(result.code).toBe(1);
    const body = parse(result.stdout);
    expect(body["ok"]).toBe(false);
    expect(body["checks"]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "node", ok: false }),
        expect.objectContaining({ name: "auth", ok: true, detail: "email=(trusted loopback)" }),
        expect.objectContaining({ name: "meta", ok: false }),
      ]),
    );
  });

  it("exits 1 for an old Node, and says which one is needed", async () => {
    await signedIn();
    const result = await run(["doctor"], sandbox, { nodeVersion: "20.11.0" });
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("[FAIL] node: 20.11.0 (evalctl needs Node 22 or newer)");
    expect(result.stdout).toContain("[PASS] auth:");
  });

  it("accepts the Node version the tests run on", async () => {
    await signedIn();
    expect((await run(["doctor"], sandbox)).stdout).toContain(`[PASS] node: ${process.versions.node}`);
  });

  it("explains that Windows uses ACLs instead of file modes", async () => {
    await signedIn();
    const result = await run(["doctor"], sandbox, { platform: "win32" });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("[PASS] config_perms: Windows ACLs apply");
  });

  posixOnly("on POSIX", () => {
    it("exits 1 for a config file that others can read, though everything else passes", async () => {
      await signedIn();
      chmodSync(sandbox.configPath, 0o644);
      const result = await run(["doctor"], sandbox);
      expect(result.code).toBe(1);
      expect(result.stdout).toContain("[FAIL] config_perms: 0644");
      expect(result.stdout).toContain("[PASS] auth:");
      expect(result.stdout).toContain("[PASS] meta:");
    });

    it("refuses a config folder that is a symbolic link, without reading what is behind it", async () => {
      const real = join(sandbox.dir, "real-cfg");
      mkdirSync(real);
      writeFileSync(join(real, "config.json"), JSON.stringify({ server: fake.url, token: "tok_example_linked" }));
      symlinkSync(real, join(sandbox.dir, "cfg"));
      const result = await run(["doctor", "--server", fake.url], sandbox);
      expect(result.code).toBe(3);
      expect(result.stdout).toContain("[FAIL] config_perms:");
      expect(result.stdout).toContain("symbolic link");
      expect(result.stdout).toContain("[FAIL] config:");
      expect(fake.requests.every((request) => request.headers["authorization"] === undefined)).toBe(true);
    });

    it("reports a symbolic link as the config file instead of following it", async () => {
      const target = join(sandbox.dir, "elsewhere.json");
      writeFileSync(target, JSON.stringify({ server: fake.url, token: "tok_example_linked" }));
      mkdirSync(dirname(sandbox.configPath), { recursive: true });
      symlinkSync(target, sandbox.configPath);
      const result = await run(["doctor", "--server", fake.url], sandbox);
      // Nothing was read from the link, so there is no token: the last word is "not signed in" (3).
      expect(result.code).toBe(3);
      expect(result.stdout).toContain("[FAIL] config_perms:");
      expect(result.stdout).toContain("symbolic link");
      expect(result.stdout).toContain("[FAIL] config:");
      expect(result.stdout).toContain("[FAIL] auth: No token configured");
      expect(fake.requests.every((request) => request.headers["authorization"] === undefined)).toBe(true);
    });
  });
});

describe("twins", () => {
  it("lists the twins, marking the default, with families, lanes and voices", async () => {
    await signedIn();
    const result = await run(["twins"], sandbox);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe(
      [
        "- Example Agent (default)",
        "- Beta Agent",
        "Families: qa, screen",
        "Text families: qa",
        "Lanes: voice, text",
        "Voices: Alpha, Beta",
        "",
      ].join("\n"),
    );
  });

  it("answers --json", async () => {
    await signedIn();
    expect(parse((await run(["twins", "--json"], sandbox)).stdout)).toEqual({
      eligible_twins: ["Example Agent", "Beta Agent"],
      default_twin: "Example Agent",
      families: ["qa", "screen"],
      text_families: ["qa"],
      lanes: ["voice", "text"],
      example_voices: ["Alpha", "Beta"],
    });
  });

  it("copes with a server that leaves lists out or fills them with other types", async () => {
    await signedIn();
    fake.state.scripted.set("GET /api/scenarios/meta", {
      status: 200,
      body: { eligible_twins: ["Solo", 7, null], families: "qa", lanes: { a: 1 } },
    });
    const json = parse((await run(["twins", "--json"], sandbox)).stdout);
    expect(json).toEqual({
      eligible_twins: ["Solo"],
      default_twin: null,
      families: [],
      text_families: [],
      lanes: [],
      voices: [],
    });
    const text = await run(["twins"], sandbox);
    expect(text.code).toBe(0);
    expect(text.stdout).toContain("- Solo\n");
  });

  it("preserves a server-specific voice field in JSON", async () => {
    await signedIn();
    fake.state.scripted.set("GET /api/scenarios/meta", { status: 200, body: { example_voices: ["Alpha"] } });
    expect(parse((await run(["twins", "--json"], sandbox)).stdout)).toMatchObject({ example_voices: ["Alpha"] });
  });

  it("reads a plain voices field directly when present", async () => {
    await signedIn();
    fake.state.scripted.set("GET /api/scenarios/meta", { status: 200, body: { voices: ["Soprano", "Tenor"], example_voices: ["Other"] } });
    const json = parse((await run(["twins", "--json"], sandbox)).stdout);
    expect(json["voices"]).toEqual(["Soprano", "Tenor"]);
    expect(json).not.toHaveProperty("example_voices");
  });

  it("exits 3 without a login", async () => {
    expect((await run(["twins", "--server", fake.url], sandbox)).code).toBe(3);
  });
});
