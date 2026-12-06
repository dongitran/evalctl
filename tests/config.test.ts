import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  configPermWarning,
  inspectConfigFile,
  isNonLoopbackHttp,
  loadConfig,
  normalizeServerUrl,
  redactUrl,
  resolveConfigPath,
  resolveServer,
  resolveToken,
  sameServerOrigin,
  saveConfig,
  serverOrigin,
  withoutTokenFields,
} from "../src/config.js";
import { CliError, EXIT_AUTH, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";

const posixOnly = process.platform === "win32" ? describe.skip : describe;

function thrown(fn: () => unknown): CliError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    return err as CliError;
  }
  throw new Error("expected the call to throw");
}

describe("normalizeServerUrl", () => {
  it.each([
    ["https://eval.example.com/", "https://eval.example.com"],
    ["  https://eval.example.com  ", "https://eval.example.com"],
    ["http://127.0.0.1:8080///", "http://127.0.0.1:8080"],
    ["https://Eval.Example.com:443", "https://eval.example.com"],
    ["http://eval.example.com:80/", "http://eval.example.com"],
    ["https://eval.example.com:8443", "https://eval.example.com:8443"],
    ["http://[::1]:9000/", "http://[::1]:9000"],
  ])("normalizes %s", (raw, expected) => {
    expect(normalizeServerUrl(raw)).toBe(expected);
  });

  it("keeps an intentional base path and drops only the trailing slash", () => {
    expect(normalizeServerUrl("https://eval.example.com/sub/")).toBe("https://eval.example.com/sub");
    expect(normalizeServerUrl("https://eval.example.com/a/b//")).toBe("https://eval.example.com/a/b");
  });

  it.each([
    ["https://qa:secret-pw@eval.example.com"],
    ["https://qa@eval.example.com"],
    ["https://@eval.example.com"],
    ["https://eval.example.com?x=1"],
    ["https://eval.example.com/?"],
    ["https://eval.example.com/path?x=1"],
    ["https://eval.example.com#frag"],
    ["https://eval.example.com/#"],
  ])("rejects userinfo, query and fragment in %s", (raw) => {
    const err = thrown(() => normalizeServerUrl(raw));
    expect(err.exitCode).toBe(EXIT_VALIDATION);
    expect(err.message).toContain("credentials, query parameters, or fragments");
    expect(err.message).not.toContain("secret-pw");
  });

  it.each(["ftp://eval.example.com", "eval.example.com", "http://", "https:///x", "http://eval.example.com:99999", "not a url", "https://eval.example.com/a\nb", "https://eval.example.com/a\tb"])(
    "rejects the invalid URL %j",
    (raw) => {
      expect(thrown(() => normalizeServerUrl(raw)).exitCode).toBe(EXIT_VALIDATION);
    },
  );

  it.each(["http://eval.example.com:0", "https://eval.example.com:0/", "http://127.0.0.1:00"])("rejects port 0 in %s", (raw) => {
    const err = thrown(() => normalizeServerUrl(raw));
    expect(err.exitCode).toBe(EXIT_VALIDATION);
    expect(err.message).toContain("between 1 and 65535");
  });

  it.each([
    ["ftp://qa:secret-pw@eval.example.com"],
    ["qa:secret-pw@eval.example.com"],
    ["https:///qa:secret-pw@eval.example.com"],
    ["not a url qa:secret-pw@host"],
  ])("never echoes credentials typed into the invalid URL %j", (raw) => {
    const err = thrown(() => normalizeServerUrl(raw));
    expect(err.exitCode).toBe(EXIT_VALIDATION);
    expect(err.message).not.toContain("secret-pw");
    expect(err.message).not.toContain("qa:");
  });

  it.each([undefined, null, "", "   "])("reports a missing server (%j) as an auth problem", (raw) => {
    const err = thrown(() => normalizeServerUrl(raw));
    expect(err.exitCode).toBe(EXIT_AUTH);
    expect(err.message).toContain("--server");
  });
});

describe("serverOrigin", () => {
  it("fills in default ports and lowercases the host", () => {
    expect(serverOrigin("https://Eval.Example.com")).toEqual(["https", "eval.example.com", 443]);
    expect(serverOrigin("http://eval.example.com")).toEqual(["http", "eval.example.com", 80]);
    expect(serverOrigin("http://127.0.0.1:8080/sub")).toEqual(["http", "127.0.0.1", 8080]);
  });

  it("returns null for anything that is not an http(s) URL", () => {
    expect(serverOrigin("ftp://eval.example.com")).toBeNull();
    expect(serverOrigin("garbage")).toBeNull();
    expect(serverOrigin("")).toBeNull();
  });

  it("compares origins exactly", () => {
    expect(sameServerOrigin("https://eval.example.com", "https://EVAL.example.com:443/base")).toBe(true);
    expect(sameServerOrigin("https://eval.example.com", "http://eval.example.com")).toBe(false);
    expect(sameServerOrigin("https://eval.example.com", "https://eval.example.com:8443")).toBe(false);
    expect(sameServerOrigin("https://eval.example.com", "https://other.example.com")).toBe(false);
    expect(sameServerOrigin("https://eval.example.com", "nonsense")).toBe(false);
  });
});

describe("isNonLoopbackHttp", () => {
  it.each([
    ["http://eval.example.com", true],
    [`http://${["203", "0", "113", "9"].join(".")}`, true],
    ["http://127.0.0.1:8080", false],
    ["http://localhost:3000", false],
    ["http://LOCALHOST", false],
    ["http://[::1]:8080", false],
    ["https://eval.example.com", false],
    ["not a url", false],
  ])("%s -> %s", (url, expected) => {
    expect(isNonLoopbackHttp(url)).toBe(expected);
  });
});

describe("resolveConfigPath", () => {
  const home = join(tmpdir(), "evalctl-fake-home");

  it("prefers --config, then EVALCTL_CONFIG, then XDG_CONFIG_HOME, then ~/.config", () => {
    expect(resolveConfigPath("/tmp/explicit.json", { env: { EVALCTL_CONFIG: "/tmp/env.json" }, home })).toBe("/tmp/explicit.json");
    expect(resolveConfigPath(undefined, { env: { EVALCTL_CONFIG: "/tmp/env.json", XDG_CONFIG_HOME: "/tmp/xdg" }, home })).toBe("/tmp/env.json");
    expect(resolveConfigPath(undefined, { env: { XDG_CONFIG_HOME: "/tmp/xdg" }, platform: "linux", home })).toBe(join("/tmp/xdg", "evalctl", "config.json"));
    expect(resolveConfigPath(undefined, { env: {}, platform: "linux", home })).toBe(join(home, ".config", "evalctl", "config.json"));
  });

  it("ignores blank environment values", () => {
    expect(resolveConfigPath("", { env: { EVALCTL_CONFIG: "  ", XDG_CONFIG_HOME: "" }, platform: "linux", home })).toBe(
      join(home, ".config", "evalctl", "config.json"),
    );
  });

  it("uses %APPDATA% on Windows and falls back to ~/.config", () => {
    expect(resolveConfigPath(undefined, { env: { APPDATA: "/tmp/appdata" }, platform: "win32", home })).toBe(join("/tmp/appdata", "evalctl", "config.json"));
    expect(resolveConfigPath(undefined, { env: {}, platform: "win32", home })).toBe(join(home, ".config", "evalctl", "config.json"));
  });

  it("expands a leading ~", () => {
    expect(resolveConfigPath(["~", "cfg.json"].join("/"), { env: {}, home })).toBe(join(home, "cfg.json"));
    expect(resolveConfigPath("~", { env: {}, home })).toBe(home);
  });
});

describe("config files", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "evalctl-config-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("treats a missing or empty file as an empty config", () => {
    expect(loadConfig(join(dir, "missing.json"))).toEqual({});
    writeFileSync(join(dir, "empty.json"), "  \n");
    expect(loadConfig(join(dir, "empty.json"))).toEqual({});
  });

  it("reads a file that starts with a byte order mark", () => {
    writeFileSync(join(dir, "bom.json"), `\uFEFF{"server": "https://eval.example.com"}`);
    expect(loadConfig(join(dir, "bom.json"))).toEqual({ server: "https://eval.example.com" });
  });

  it.each([["{not json"], ["[1, 2]"], ['"text"'], ["42"], ["null"]])("rejects %s", (text) => {
    writeFileSync(join(dir, "bad.json"), text);
    const err = thrown(() => loadConfig(join(dir, "bad.json")));
    expect(err.exitCode).toBe(EXIT_RUNTIME);
    expect(err.message).toContain("bad.json");
  });

  it("refuses a directory in place of the file", () => {
    mkdirSync(join(dir, "adir"));
    expect(thrown(() => loadConfig(join(dir, "adir"))).message).toContain("not a regular file");
  });

  it("reports non-ENOENT inspection errors when a regular file sits in place of a parent folder", () => {
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "not a directory");
    const nested = join(blocker, "sub", "config.json");
    if (process.platform !== "win32") {
      expect(thrown(() => loadConfig(nested)).message).toContain("Could not read config file");
      expect(thrown(() => saveConfig(nested, { server: "https://eval.example.com" })).message).toContain("Could not save config file");
      expect(inspectConfigFile(nested)).toMatchObject({ exists: true, ok: false, problem: "unsafe" });
    }
  });

  posixOnly("on POSIX", () => {
    it("writes the file with mode 0600 inside a 0700 directory it creates", () => {
      const path = join(dir, "new", "evalctl", "config.json");
      saveConfig(path, { server: "https://eval.example.com", token: "tok_example123" });
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "new", "evalctl")).mode & 0o777).toBe(0o700);
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ server: "https://eval.example.com", token: "tok_example123" });
      expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
    });

    it("replaces an existing file atomically and leaves no temp files behind", () => {
      const path = join(dir, "config.json");
      writeFileSync(path, "{}", { mode: 0o644 });
      chmodSync(path, 0o644);
      saveConfig(path, { server: "https://eval.example.com" });
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir)).toEqual(["config.json"]);
    });

    it("refuses to write through a symbolic link and leaves the target alone", () => {
      const target = join(dir, "target.json");
      writeFileSync(target, "original");
      const link = join(dir, "link.json");
      symlinkSync(target, link);
      const err = thrown(() => saveConfig(link, { token: "tok_example123" }));
      expect(err.message).toContain("symbolic link");
      expect(readFileSync(target, "utf8")).toBe("original");
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    });

    it("refuses to read through a symbolic link", () => {
      const target = join(dir, "target.json");
      writeFileSync(target, "{}");
      const link = join(dir, "link.json");
      symlinkSync(target, link);
      expect(thrown(() => loadConfig(link)).message).toContain("symbolic link");
    });

    it("reports a permission problem as an inspection result", () => {
      const path = join(dir, "config.json");
      writeFileSync(path, "{}");
      chmodSync(path, 0o644);
      const check = inspectConfigFile(path);
      expect(check.ok).toBe(false);
      expect(check.detail).toContain("0644");
      expect(configPermWarning(path)).toContain("chmod 600");
      chmodSync(path, 0o600);
      expect(inspectConfigFile(path)).toMatchObject({ exists: true, ok: true });
      expect(configPermWarning(path)).toBeNull();
    });

    it("flags a symbolic link as unusable, and says so without suggesting chmod", () => {
      const target = join(dir, "t.json");
      writeFileSync(target, "{}");
      symlinkSync(target, join(dir, "l.json"));
      expect(inspectConfigFile(join(dir, "l.json"))).toMatchObject({ exists: true, ok: false, problem: "unsafe" });
      const warning = configPermWarning(join(dir, "l.json"));
      expect(warning).toContain("symbolic link");
      expect(warning).not.toContain("chmod");
    });

    it("tells a permission problem, which chmod fixes, from an unusable path, which it does not", () => {
      const path = join(dir, "config.json");
      writeFileSync(path, "{}");
      chmodSync(path, 0o664);
      expect(inspectConfigFile(path)).toMatchObject({ ok: false, problem: "permissions" });
      mkdirSync(join(dir, "adir.json"));
      expect(inspectConfigFile(join(dir, "adir.json"))).toMatchObject({ ok: false, problem: "unsafe" });
      expect(configPermWarning(join(dir, "adir.json"))).not.toContain("chmod");
    });

    it("refuses to use a config directory that is a symbolic link, to read, write or inspect", () => {
      const real = join(dir, "real");
      mkdirSync(real);
      writeFileSync(join(real, "config.json"), JSON.stringify({ token: "tok_example123" }));
      symlinkSync(real, join(dir, "linked"));
      const path = join(dir, "linked", "config.json");
      expect(thrown(() => loadConfig(path)).message).toContain("through a symbolic link");
      expect(thrown(() => saveConfig(path, { server: "https://eval.example.com" })).message).toContain("through a symbolic link");
      expect(readFileSync(join(real, "config.json"), "utf8")).toContain("tok_example123");
      expect(inspectConfigFile(path)).toMatchObject({ exists: true, ok: false, problem: "unsafe" });
      expect(configPermWarning(path)).toContain("symbolic link");
    });

    it("reads a config whose parent folders are reached through links, as long as its own folder is real", () => {
      const real = join(dir, "real");
      mkdirSync(join(real, "cfg"), { recursive: true });
      writeFileSync(join(real, "cfg", "config.json"), JSON.stringify({ server: "https://eval.example.com" }));
      symlinkSync(real, join(dir, "linked"));
      expect(loadConfig(join(dir, "linked", "cfg", "config.json"))).toEqual({ server: "https://eval.example.com" });
    });
  });

  it("never stores a password, however it got into the data", () => {
    const path = join(dir, "config.json");
    saveConfig(path, { server: "https://eval.example.com", password: "hunter2", nested: { password: "kept-as-is-only-at-top-level" } });
    const saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(saved).not.toHaveProperty("password");
    expect(readFileSync(path, "utf8")).not.toContain("hunter2");
  });

  it("explains the Windows ACL limitation instead of inspecting modes", () => {
    const path = join(dir, "config.json");
    writeFileSync(path, "{}");
    chmodSync(path, 0o644);
    expect(inspectConfigFile(path, "win32")).toMatchObject({ ok: true });
    expect(configPermWarning(path, "win32")).toContain("ACL");
    expect(configPermWarning(join(dir, "missing.json"), "win32")).toBeNull();
    expect(existsSync(path)).toBe(true);
  });
});

describe("token resolution", () => {
  const cfg = { server: "https://eval.example.com", token: "tok_example123" };

  it("uses the saved token for the same origin, whatever the base path or default port", () => {
    expect(resolveToken(cfg, "https://eval.example.com", {})).toBe("tok_example123");
    expect(resolveToken(cfg, "https://EVAL.example.com:443/base", {})).toBe("tok_example123");
  });

  it("never sends the saved token to another origin", () => {
    expect(resolveToken(cfg, "https://other.example.com", {})).toBeNull();
    expect(resolveToken(cfg, "http://eval.example.com", {})).toBeNull();
    expect(resolveToken(cfg, "https://eval.example.com:8443", {})).toBeNull();
  });

  it("lets EVALCTL_TOKEN win, for any valid server", () => {
    expect(resolveToken(cfg, "https://eval.example.com", { EVALCTL_TOKEN: "  tok_fromenv  " })).toBe("tok_fromenv");
    expect(resolveToken(cfg, "https://other.example.com", { EVALCTL_TOKEN: "tok_fromenv" })).toBe("tok_fromenv");
    expect(resolveToken({}, "https://eval.example.com", { EVALCTL_TOKEN: "tok_fromenv" })).toBe("tok_fromenv");
  });

  it("ignores a blank EVALCTL_TOKEN", () => {
    expect(resolveToken(cfg, "https://eval.example.com", { EVALCTL_TOKEN: "   " })).toBe("tok_example123");
  });

  it("returns null without a saved server, a saved token or a usable server URL", () => {
    expect(resolveToken({ token: "tok_example123" }, "https://eval.example.com", {})).toBeNull();
    expect(resolveToken({ server: "https://eval.example.com" }, "https://eval.example.com", {})).toBeNull();
    expect(resolveToken(cfg, "not a url", { EVALCTL_TOKEN: "tok_fromenv" })).toBeNull();
    expect(resolveToken({ server: "https://eval.example.com", token: 42 }, "https://eval.example.com", {})).toBeNull();
  });
});

describe("resolveServer", () => {
  it("prefers the flag, then EVALCTL_SERVER, then the saved server", () => {
    const cfg = { server: "https://saved.example.com" };
    expect(resolveServer("https://flag.example.com/", cfg, { EVALCTL_SERVER: "https://env.example.com" })).toBe("https://flag.example.com");
    expect(resolveServer(undefined, cfg, { EVALCTL_SERVER: "https://env.example.com" })).toBe("https://env.example.com");
    expect(resolveServer(undefined, cfg, {})).toBe("https://saved.example.com");
  });

  it("fails as an auth problem when nothing names a server", () => {
    expect(thrown(() => resolveServer(undefined, {}, {})).exitCode).toBe(EXIT_AUTH);
  });
});

describe("withoutTokenFields", () => {
  it("drops one login's keys and reports whether any were there", () => {
    const { config, removed } = withoutTokenFields({
      server: "https://eval.example.com",
      email: "qa@example.com",
      token: "tok_example123",
      token_id: "tid1",
      scope: "read",
      abs_expires: 1,
      idle_seconds: 2,
    });
    expect(config).toEqual({ server: "https://eval.example.com", email: "qa@example.com" });
    expect(removed).toBe(true);
    expect(withoutTokenFields({ server: "https://eval.example.com" }).removed).toBe(false);
  });
});

describe("redactUrl", () => {
  it("preserves scheme/slashes while redacting credentials and ignoring @ inside query or fragment", () => {
    expect(redactUrl("https://user:pw@example.com")).toBe("https://***@example.com");
    expect(redactUrl("http://user:pw@127.0.0.1:8080/path?next=a@b#c@d")).toBe(
      "http://***@127.0.0.1:8080/path?next=a@b#c@d",
    );
    expect(redactUrl("user:pw@example.com")).toBe("***@example.com");
    expect(redactUrl("https:///user:pw@example.com")).toBe("https:///***@example.com");
    expect(redactUrl("///user:pw@example.com")).toBe("///***@example.com");
    expect(redactUrl("https://example.com/path?a=user@b#frag@c")).toBe("https://example.com/path?a=user@b#frag@c");
    expect(redactUrl("failed at https://alice:secret@example.com/a@example.org retry")).toBe(
      "failed at https://***@example.org retry",
    );
  });

  it("runs in linear time on long slash-heavy inputs (ReDoS regression)", () => {
    const start = performance.now();
    expect(redactUrl(`${"/".repeat(4000)}x`)).toBe(`${"/".repeat(4000)}x`);
    expect(redactUrl(`${"/".repeat(4000)}user:secret@example.com`)).toBe(`${"/".repeat(4000)}***@example.com`);
    expect(redactUrl(`${"a/".repeat(20_000)}user:secret@example.com`)).toBe("***@example.com");
    expect(performance.now() - start).toBeLessThan(250);
  });
});
