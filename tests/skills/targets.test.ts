import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix as posixPath, win32 as win32Path } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  discoverSkillTargets,
  parseAbsoluteEnvPath,
  readEnvCaseAware,
} from "../../src/skills/targets.js";

function makeFsStubs(
  platform: NodeJS.Platform,
  dirs: readonly string[],
  files: readonly string[] = [],
): {
  readonly isDirectory: (p: string) => boolean;
  readonly exists: (p: string) => boolean;
  readonly probed: string[];
} {
  const pathApi = platform === "win32" ? win32Path : posixPath;
  const norm = (p: string): string => {
    const resolved = pathApi.resolve(p);
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const dirSet = new Set(dirs.map(norm));
  const fileSet = new Set(files.map(norm));
  const probed: string[] = [];

  return {
    probed,
    isDirectory: (p: string) => {
      probed.push(p);
      return dirSet.has(norm(p));
    },
    exists: (p: string) => {
      probed.push(p);
      const key = norm(p);
      return dirSet.has(key) || fileSet.has(key);
    },
  };
}

describe("readEnvCaseAware", () => {
  it("matches exact keys on POSIX and ignores different casing", () => {
    const env: NodeJS.ProcessEnv = { codex_home: "/srv/lower", CODEX_HOME: "/srv/exact" };
    expect(readEnvCaseAware(env, "CODEX_HOME", "linux")).toBe("/srv/exact");
    expect(readEnvCaseAware({ codex_home: "/srv/lower" }, "CODEX_HOME", "linux")).toBeUndefined();
    expect(readEnvCaseAware({ codex_home: "/srv/lower" }, "CODEX_HOME", "darwin")).toBeUndefined();
  });

  it("falls back to case-insensitive matching on win32", () => {
    expect(readEnvCaseAware({ codex_home: "D:\\Custom" }, "CODEX_HOME", "win32")).toBe("D:\\Custom");
    expect(readEnvCaseAware({ appdata: "D:\\Roaming" }, "APPDATA", "win32")).toBe("D:\\Roaming");
    expect(readEnvCaseAware({ CODEX_HOME: "D:\\Exact", codex_home: "D:\\Lower" }, "CODEX_HOME", "win32")).toBe(
      "D:\\Exact",
    );
  });

  it("ignores inherited Object.prototype properties", () => {
    expect(readEnvCaseAware({}, "toString", "linux")).toBeUndefined();
    expect(readEnvCaseAware({}, "toString", "win32")).toBeUndefined();
    expect(readEnvCaseAware({}, "constructor", "linux")).toBeUndefined();
    expect(readEnvCaseAware({}, "__proto__", "linux")).toBeUndefined();
  });
});

describe("parseAbsoluteEnvPath", () => {
  it("treats undefined and empty or whitespace-only values as unset", () => {
    expect(parseAbsoluteEnvPath(undefined, "linux")).toEqual({ kind: "unset" });
    expect(parseAbsoluteEnvPath("", "linux")).toEqual({ kind: "unset" });
    expect(parseAbsoluteEnvPath("   \t  ", "linux")).toEqual({ kind: "unset" });
    expect(parseAbsoluteEnvPath("   ", "win32")).toEqual({ kind: "unset" });
  });

  it("normalizes valid POSIX and Windows absolute paths and strips trailing slashes", () => {
    expect(parseAbsoluteEnvPath("/srv/custom/", "linux")).toEqual({ kind: "valid", path: "/srv/custom" });
    expect(parseAbsoluteEnvPath("/", "darwin")).toEqual({ kind: "valid", path: "/" });
    expect(parseAbsoluteEnvPath("D:\\Tools\\cfg\\", "win32")).toEqual({ kind: "valid", path: "D:\\Tools\\cfg" });
    expect(parseAbsoluteEnvPath("D:/Tools/cfg/", "win32")).toEqual({ kind: "valid", path: "D:\\Tools\\cfg" });
    expect(parseAbsoluteEnvPath("D:\\", "win32")).toEqual({ kind: "valid", path: "D:\\" });
    expect(parseAbsoluteEnvPath("\\\\fileserver\\share\\cfg\\", "win32")).toEqual({
      kind: "valid",
      path: "\\\\fileserver\\share\\cfg",
    });
  });

  it("rejects relative paths, traversal segments, NUL bytes, and ASCII control characters", () => {
    expect(parseAbsoluteEnvPath("relative/dir", "linux")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("./dir", "darwin")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("D:relative", "win32")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("/drive-less", "win32")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("D:\\win-on-posix", "linux")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("/srv/a/../b", "linux")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("D:\\a\\..\\b", "win32")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("..", "linux")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("/srv/dir\0evil", "linux")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("\0", "linux")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("/srv/dir\n", "linux")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("/srv/dir\x1b[31m", "linux")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("/srv/dir\x7f", "linux")).toEqual({ kind: "invalid" });
  });

  it("rejects incomplete UNC paths and Win32 device or extended-length namespaces", () => {
    expect(parseAbsoluteEnvPath("\\\\server", "win32")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("\\\\server\\", "win32")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("\\\\.\\pipe\\foo", "win32")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("\\\\?\\C:\\foo", "win32")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("//./pipe/foo", "win32")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("//?/C:/foo", "win32")).toEqual({ kind: "invalid" });
    expect(parseAbsoluteEnvPath("\\\\?\\UNC\\server\\share", "win32")).toEqual({ kind: "invalid" });
  });
});

describe("discoverSkillTargets cross-OS matrix", () => {
  const cases: readonly { readonly platform: NodeJS.Platform; readonly home: string }[] = [
    { platform: "linux", home: "/srv/profile" },
    { platform: "darwin", home: "/opt/profile" },
    { platform: "win32", home: "D:\\Profiles\\tester" },
  ];

  for (const { platform, home } of cases) {
    const pathApi = platform === "win32" ? win32Path : posixPath;

    it(`emits zero candidates for an empty home on ${platform}`, () => {
      const fsStubs = makeFsStubs(platform, []);
      expect(
        discoverSkillTargets({
          homeDirectory: home,
          env: {},
          platform,
          isDirectory: fsStubs.isDirectory,
          exists: fsStubs.exists,
        }),
      ).toEqual([]);
    });

    it(`detects all Tier 1 and Tier 2 roots in deterministic order when present on ${platform}`, () => {
      const allDirs = [
        pathApi.join(home, ".agents"),
        pathApi.join(home, ".claude"),
        pathApi.join(home, ".gemini"),
        pathApi.join(home, ".gemini", "config"),
        pathApi.join(home, ".gemini", "antigravity-cli"),
        pathApi.join(home, ".gemini", "antigravity-cli", "skills"),
        pathApi.join(home, ".gemini", "antigravity"),
        pathApi.join(home, ".gemini", "antigravity", "global_skills"),
        pathApi.join(home, ".codex"),
        pathApi.join(home, ".cursor"),
        pathApi.join(home, ".grok"),
        pathApi.join(home, ".codeium", "windsurf"),
        pathApi.join(home, ".config", "opencode"),
        pathApi.join(home, ".copilot"),
        pathApi.join(home, ".cline"),
        pathApi.join(home, ".roo"),
        pathApi.join(home, ".config", "agents"),
        pathApi.join(home, ".config", "goose"),
        pathApi.join(home, ".continue"),
        pathApi.join(home, ".kiro"),
        pathApi.join(home, ".kilocode"),
        pathApi.join(home, ".augment"),
        pathApi.join(home, ".factory"),
        pathApi.join(home, ".qwen"),
        pathApi.join(home, ".trae"),
      ];
      const allFiles = [pathApi.join(home, ".gemini", "settings.json")];
      const fsStubs = makeFsStubs(platform, allDirs, allFiles);

      const results = discoverSkillTargets({
        homeDirectory: home,
        env: {},
        platform,
        isDirectory: fsStubs.isDirectory,
        exists: fsStubs.exists,
      });

      expect(results.map((item) => item.agent)).toEqual([
        "agents",
        "claude-code",
        "antigravity-config",
        "antigravity-cli",
        "antigravity-ide",
        "antigravity-ide-legacy",
        "gemini-cli",
        "codex",
        "cursor",
        "grok",
        "windsurf",
        "opencode",
        "copilot",
        "cline",
        "roo",
        "amp",
        "goose",
        "continue",
        "kiro",
        "kilocode",
        "augment",
        "factory",
        "qwen",
        "trae",
      ]);

      const legacy = results.find((item) => item.agent === "antigravity-ide-legacy");
      expect(legacy).toEqual({
        agent: "antigravity-ide-legacy",
        detectRoot: pathApi.join(home, ".gemini", "antigravity", "global_skills"),
        skillsDir: pathApi.join(home, ".gemini", "antigravity", "global_skills"),
        fromEnv: false,
      });

      for (const item of results) {
        expect(item.fromEnv).toBe(false);
        if (item.agent !== "antigravity-ide-legacy") {
          expect(item.skillsDir).toBe(pathApi.join(item.detectRoot, "skills"));
        }
      }
    });
  }

  it("returns empty list when homeDirectory is invalid", () => {
    const fsStubs = makeFsStubs("linux", ["/srv/profile/.agents"]);
    expect(
      discoverSkillTargets({
        homeDirectory: "",
        env: {},
        platform: "linux",
        isDirectory: fsStubs.isDirectory,
        exists: fsStubs.exists,
      }),
    ).toEqual([]);
    expect(
      discoverSkillTargets({
        homeDirectory: "relative/home",
        env: {},
        platform: "linux",
        isDirectory: fsStubs.isDirectory,
        exists: fsStubs.exists,
      }),
    ).toEqual([]);
  });
});

describe("discoverSkillTargets environment overrides", () => {
  it("honors explicit absolute env overrides on POSIX and marks fromEnv: true", () => {
    const home = "/srv/profile";
    const dirs = [
      "/opt/alt-claude",
      "/opt/alt-gemini/.gemini",
      "/opt/alt-codex",
      "/opt/alt-cursor",
      "/opt/alt-grok",
      "/opt/alt-opencode",
      "/opt/alt-copilot",
      "/opt/alt-xdg/agents",
      "/opt/alt-xdg/goose",
    ];
    const fsStubs = makeFsStubs("linux", dirs);

    const results = discoverSkillTargets({
      homeDirectory: home,
      env: {
        CLAUDE_CONFIG_DIR: "/opt/alt-claude/",
        GEMINI_CLI_HOME: "/opt/alt-gemini/",
        CODEX_HOME: "/opt/alt-codex",
        CURSOR_CONFIG_DIR: "/opt/alt-cursor",
        GROK_HOME: "/opt/alt-grok",
        OPENCODE_CONFIG_DIR: "/opt/alt-opencode",
        COPILOT_HOME: "/opt/alt-copilot",
        XDG_CONFIG_HOME: "/opt/alt-xdg",
      },
      platform: "linux",
      isDirectory: fsStubs.isDirectory,
      exists: fsStubs.exists,
    });

    expect(results).toEqual([
      { agent: "claude-code", detectRoot: "/opt/alt-claude", skillsDir: "/opt/alt-claude/skills", fromEnv: true },
      {
        agent: "gemini-cli",
        detectRoot: "/opt/alt-gemini/.gemini",
        skillsDir: "/opt/alt-gemini/.gemini/skills",
        fromEnv: true,
        envRoot: "/opt/alt-gemini",
      },
      { agent: "codex", detectRoot: "/opt/alt-codex", skillsDir: "/opt/alt-codex/skills", fromEnv: true },
      { agent: "cursor", detectRoot: "/opt/alt-cursor", skillsDir: "/opt/alt-cursor/skills", fromEnv: true },
      { agent: "grok", detectRoot: "/opt/alt-grok", skillsDir: "/opt/alt-grok/skills", fromEnv: true },
      { agent: "opencode", detectRoot: "/opt/alt-opencode", skillsDir: "/opt/alt-opencode/skills", fromEnv: true },
      { agent: "copilot", detectRoot: "/opt/alt-copilot", skillsDir: "/opt/alt-copilot/skills", fromEnv: true },
      {
        agent: "amp",
        detectRoot: "/opt/alt-xdg/agents",
        skillsDir: "/opt/alt-xdg/agents/skills",
        fromEnv: true,
        envRoot: "/opt/alt-xdg",
      },
      {
        agent: "goose",
        detectRoot: "/opt/alt-xdg/goose",
        skillsDir: "/opt/alt-xdg/goose/skills",
        fromEnv: true,
        envRoot: "/opt/alt-xdg",
      },
    ]);
  });

  it("populates envRoot for XDG_CONFIG_HOME-backed opencode, amp, and goose without setting it on default home roots", () => {
    const home = "/srv/profile";
    const fsStubs = makeFsStubs("linux", [
      "/opt/alt-xdg/opencode",
      "/opt/alt-xdg/agents",
      "/opt/alt-xdg/goose",
      "/srv/profile/.agents",
    ]);

    const results = discoverSkillTargets({
      homeDirectory: home,
      env: { XDG_CONFIG_HOME: "/opt/alt-xdg/" },
      platform: "linux",
      isDirectory: fsStubs.isDirectory,
      exists: fsStubs.exists,
    });

    expect(results).toEqual([
      { agent: "agents", detectRoot: "/srv/profile/.agents", skillsDir: "/srv/profile/.agents/skills", fromEnv: false },
      {
        agent: "opencode",
        detectRoot: "/opt/alt-xdg/opencode",
        skillsDir: "/opt/alt-xdg/opencode/skills",
        fromEnv: true,
        envRoot: "/opt/alt-xdg",
      },
      {
        agent: "amp",
        detectRoot: "/opt/alt-xdg/agents",
        skillsDir: "/opt/alt-xdg/agents/skills",
        fromEnv: true,
        envRoot: "/opt/alt-xdg",
      },
      {
        agent: "goose",
        detectRoot: "/opt/alt-xdg/goose",
        skillsDir: "/opt/alt-xdg/goose/skills",
        fromEnv: true,
        envRoot: "/opt/alt-xdg",
      },
    ]);
  });

  it("supports case-insensitive env lookups on win32 including appdata and codex_home", () => {
    const home = "D:\\Profiles\\tester";
    const dirs = [
      "D:\\Custom\\codex",
      "D:\\Roaming\\opencode",
      "D:\\Profiles\\tester\\.config\\opencode",
    ];
    const fsStubs = makeFsStubs("win32", dirs);

    const results = discoverSkillTargets({
      homeDirectory: home,
      env: {
        codex_home: "D:\\Custom\\codex\\",
        appdata: "D:\\Roaming\\",
      },
      platform: "win32",
      isDirectory: fsStubs.isDirectory,
      exists: fsStubs.exists,
    });

    expect(results).toEqual([
      { agent: "codex", detectRoot: "D:\\Custom\\codex", skillsDir: "D:\\Custom\\codex\\skills", fromEnv: true },
      {
        agent: "opencode",
        detectRoot: "D:\\Profiles\\tester\\.config\\opencode",
        skillsDir: "D:\\Profiles\\tester\\.config\\opencode\\skills",
        fromEnv: false,
      },
      {
        agent: "opencode",
        detectRoot: "D:\\Roaming\\opencode",
        skillsDir: "D:\\Roaming\\opencode\\skills",
        fromEnv: true,
        envRoot: "D:\\Roaming",
      },
    ]);
  });

  it("deduplicates opencode on win32 when XDG_CONFIG_HOME and APPDATA resolve to the same root", () => {
    const home = "D:\\Profiles\\tester";
    const fsStubs = makeFsStubs("win32", ["D:\\SharedCfg\\opencode"]);
    const results = discoverSkillTargets({
      homeDirectory: home,
      env: {
        XDG_CONFIG_HOME: "D:\\SharedCfg",
        APPDATA: "d:\\sharedcfg\\",
      },
      platform: "win32",
      isDirectory: fsStubs.isDirectory,
      exists: fsStubs.exists,
    });

    expect(results).toEqual([
      {
        agent: "opencode",
        detectRoot: "D:\\SharedCfg\\opencode",
        skillsDir: "D:\\SharedCfg\\opencode\\skills",
        fromEnv: true,
        envRoot: "D:\\SharedCfg",
      },
    ]);
  });

  it("falls back to default home roots when env overrides are empty or whitespace", () => {
    const home = "/srv/profile";
    const fsStubs = makeFsStubs("linux", [
      "/srv/profile/.claude",
      "/srv/profile/.codex",
      "/srv/profile/.config/opencode",
    ]);

    const results = discoverSkillTargets({
      homeDirectory: home,
      env: {
        CLAUDE_CONFIG_DIR: "",
        CODEX_HOME: "   ",
        OPENCODE_CONFIG_DIR: "\t",
        XDG_CONFIG_HOME: "  ",
      },
      platform: "linux",
      isDirectory: fsStubs.isDirectory,
      exists: fsStubs.exists,
    });

    expect(results).toEqual([
      { agent: "claude-code", detectRoot: "/srv/profile/.claude", skillsDir: "/srv/profile/.claude/skills", fromEnv: false },
      { agent: "codex", detectRoot: "/srv/profile/.codex", skillsDir: "/srv/profile/.codex/skills", fromEnv: false },
      {
        agent: "opencode",
        detectRoot: "/srv/profile/.config/opencode",
        skillsDir: "/srv/profile/.config/opencode/skills",
        fromEnv: false,
      },
    ]);
  });

  it("skips targets safely when env override is malformed without falling back to default home roots", () => {
    const home = "/srv/profile";
    const fsStubs = makeFsStubs(
      "linux",
      [
        "/srv/profile/.claude",
        "/srv/profile/.gemini",
        "/srv/profile/.codex",
        "/srv/profile/.cursor",
        "/srv/profile/.grok",
        "/srv/profile/.config/opencode",
        "/srv/profile/.config/agents",
        "/srv/profile/.config/goose",
        "/srv/profile/.copilot",
        "/srv/profile/.cline",
      ],
      ["/srv/profile/.gemini/settings.json"],
    );

    const results = discoverSkillTargets({
      homeDirectory: home,
      env: {
        CLAUDE_CONFIG_DIR: "relative/claude",
        GEMINI_CLI_HOME: "/srv/../escape",
        CODEX_HOME: "/srv/codex\0bad",
        CURSOR_CONFIG_DIR: "/srv/cursor\n",
        GROK_HOME: "../grok",
        OPENCODE_CONFIG_DIR: "relative/opencode",
        COPILOT_HOME: "/srv/copilot\x1b",
        XDG_CONFIG_HOME: "relative/xdg",
      },
      platform: "linux",
      isDirectory: fsStubs.isDirectory,
      exists: fsStubs.exists,
    });

    expect(results).toEqual([
      { agent: "cline", detectRoot: "/srv/profile/.cline", skillsDir: "/srv/profile/.cline/skills", fromEnv: false },
    ]);
  });

  it("still detects APPDATA opencode on win32 when XDG_CONFIG_HOME is invalid", () => {
    const home = "D:\\Profiles\\tester";
    const fsStubs = makeFsStubs("win32", [
      "D:\\Profiles\\tester\\.config\\agents",
      "D:\\Profiles\\tester\\.config\\goose",
      "D:\\Roaming\\opencode",
    ]);

    const results = discoverSkillTargets({
      homeDirectory: home,
      env: {
        XDG_CONFIG_HOME: "relative\\xdg",
        APPDATA: "D:\\Roaming",
      },
      platform: "win32",
      isDirectory: fsStubs.isDirectory,
      exists: fsStubs.exists,
    });

    expect(results).toEqual([
      {
        agent: "opencode",
        detectRoot: "D:\\Roaming\\opencode",
        skillsDir: "D:\\Roaming\\opencode\\skills",
        fromEnv: true,
        envRoot: "D:\\Roaming",
      },
    ]);
  });

  it("does not emit env-overridden targets when the override directory does not exist", () => {
    const home = "/srv/profile";
    const fsStubs = makeFsStubs("linux", ["/srv/profile/.codex"]);
    const results = discoverSkillTargets({
      homeDirectory: home,
      env: { CODEX_HOME: "/opt/missing-codex" },
      platform: "linux",
      isDirectory: fsStubs.isDirectory,
      exists: fsStubs.exists,
    });
    expect(results).toEqual([]);
  });
});

describe("discoverSkillTargets .gemini, windsurf, and WSL disambiguation", () => {
  const home = "/srv/profile";

  it("emits only antigravity-config when .gemini/config and .gemini/antigravity-cli exist without cli skills or gemini-cli markers", () => {
    const fsStubs = makeFsStubs("linux", [
      "/srv/profile/.gemini",
      "/srv/profile/.gemini/config",
      "/srv/profile/.gemini/antigravity-cli",
    ]);

    const results = discoverSkillTargets({
      homeDirectory: home,
      env: {},
      platform: "linux",
      isDirectory: fsStubs.isDirectory,
      exists: fsStubs.exists,
    });

    expect(results).toEqual([
      {
        agent: "antigravity-config",
        detectRoot: "/srv/profile/.gemini/config",
        skillsDir: "/srv/profile/.gemini/config/skills",
        fromEnv: false,
      },
    ]);
  });

  it("emits both antigravity-config and antigravity-cli when .gemini/antigravity-cli/skills already exists", () => {
    const fsStubs = makeFsStubs("linux", [
      "/srv/profile/.gemini",
      "/srv/profile/.gemini/config",
      "/srv/profile/.gemini/antigravity-cli",
      "/srv/profile/.gemini/antigravity-cli/skills",
    ]);

    const results = discoverSkillTargets({
      homeDirectory: home,
      env: {},
      platform: "linux",
      isDirectory: fsStubs.isDirectory,
      exists: fsStubs.exists,
    });

    expect(results.map((item) => item.agent)).toEqual(["antigravity-config", "antigravity-cli"]);
  });

  it("emits antigravity-cli alone when .gemini/config does not exist", () => {
    const fsStubs = makeFsStubs("linux", [
      "/srv/profile/.gemini",
      "/srv/profile/.gemini/antigravity-cli",
    ]);

    const results = discoverSkillTargets({
      homeDirectory: home,
      env: {},
      platform: "linux",
      isDirectory: fsStubs.isDirectory,
      exists: fsStubs.exists,
    });

    expect(results).toEqual([
      {
        agent: "antigravity-cli",
        detectRoot: "/srv/profile/.gemini/antigravity-cli",
        skillsDir: "/srv/profile/.gemini/antigravity-cli/skills",
        fromEnv: false,
      },
    ]);
  });

  it("emits antigravity-ide without legacy when global_skills is absent, and both when present", () => {
    const withoutLegacy = makeFsStubs("linux", [
      "/srv/profile/.gemini",
      "/srv/profile/.gemini/antigravity",
    ]);
    expect(
      discoverSkillTargets({
        homeDirectory: home,
        env: {},
        platform: "linux",
        isDirectory: withoutLegacy.isDirectory,
        exists: withoutLegacy.exists,
      }).map((item) => item.agent),
    ).toEqual(["antigravity-ide"]);

    const withLegacy = makeFsStubs("linux", [
      "/srv/profile/.gemini",
      "/srv/profile/.gemini/antigravity",
      "/srv/profile/.gemini/antigravity/global_skills",
    ]);
    expect(
      discoverSkillTargets({
        homeDirectory: home,
        env: {},
        platform: "linux",
        isDirectory: withLegacy.isDirectory,
        exists: withLegacy.exists,
      }),
    ).toEqual([
      {
        agent: "antigravity-ide",
        detectRoot: "/srv/profile/.gemini/antigravity",
        skillsDir: "/srv/profile/.gemini/antigravity/skills",
        fromEnv: false,
      },
      {
        agent: "antigravity-ide-legacy",
        detectRoot: "/srv/profile/.gemini/antigravity/global_skills",
        skillsDir: "/srv/profile/.gemini/antigravity/global_skills",
        fromEnv: false,
      },
    ]);
  });

  it("requires settings.json or skills/ for default gemini-cli detection and excludes bare .gemini", () => {
    const bare = makeFsStubs("linux", ["/srv/profile/.gemini"]);
    expect(
      discoverSkillTargets({
        homeDirectory: home,
        env: {},
        platform: "linux",
        isDirectory: bare.isDirectory,
        exists: bare.exists,
      }),
    ).toEqual([]);

    const withSettings = makeFsStubs("linux", ["/srv/profile/.gemini"], ["/srv/profile/.gemini/settings.json"]);
    expect(
      discoverSkillTargets({
        homeDirectory: home,
        env: {},
        platform: "linux",
        isDirectory: withSettings.isDirectory,
        exists: withSettings.exists,
      }),
    ).toEqual([
      {
        agent: "gemini-cli",
        detectRoot: "/srv/profile/.gemini",
        skillsDir: "/srv/profile/.gemini/skills",
        fromEnv: false,
      },
    ]);

    const withSkills = makeFsStubs("linux", ["/srv/profile/.gemini", "/srv/profile/.gemini/skills"]);
    expect(
      discoverSkillTargets({
        homeDirectory: home,
        env: {},
        platform: "linux",
        isDirectory: withSkills.isDirectory,
        exists: withSkills.exists,
      }),
    ).toEqual([
      {
        agent: "gemini-cli",
        detectRoot: "/srv/profile/.gemini",
        skillsDir: "/srv/profile/.gemini/skills",
        fromEnv: false,
      },
    ]);
  });

  it("requires .codeium/windsurf and does not trigger on bare .codeium", () => {
    const bare = makeFsStubs("linux", ["/srv/profile/.codeium"]);
    expect(
      discoverSkillTargets({
        homeDirectory: home,
        env: {},
        platform: "linux",
        isDirectory: bare.isDirectory,
        exists: bare.exists,
      }),
    ).toEqual([]);

    const full = makeFsStubs("linux", ["/srv/profile/.codeium", "/srv/profile/.codeium/windsurf"]);
    expect(
      discoverSkillTargets({
        homeDirectory: home,
        env: {},
        platform: "linux",
        isDirectory: full.isDirectory,
        exists: full.exists,
      }),
    ).toEqual([
      {
        agent: "windsurf",
        detectRoot: "/srv/profile/.codeium/windsurf",
        skillsDir: "/srv/profile/.codeium/windsurf/skills",
        fromEnv: false,
      },
    ]);
  });

  it("never probes /mnt drives under WSL even when WSL environment variables are set", () => {
    const fsStubs = makeFsStubs("linux", ["/srv/profile/.agents"]);
    const results = discoverSkillTargets({
      homeDirectory: home,
      env: {
        WSL_DISTRO_NAME: "Ubuntu",
        WSL_INTEROP: "/run/WSL/1_interop",
        APPDATA: "D:\\Roaming",
      },
      platform: "linux",
      isDirectory: fsStubs.isDirectory,
      exists: fsStubs.exists,
    });

    expect(results.map((item) => item.agent)).toEqual(["agents"]);
    expect(fsStubs.probed.length).toBeGreaterThan(0);
    for (const probedPath of fsStubs.probed) {
      expect(probedPath.startsWith("/mnt/")).toBe(false);
      expect(probedPath.startsWith("/srv/profile/")).toBe(true);
    }
  });
});

describe("discoverSkillTargets default filesystem predicates", () => {
  const createdDirs: string[] = [];

  afterEach(() => {
    while (createdDirs.length > 0) {
      const dir = createdDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("inspects real directories and marker files on the host filesystem", () => {
    const tempHome = mkdtempSync(join(tmpdir(), "evalctl-targets-fs-"));
    createdDirs.push(tempHome);

    mkdirSync(join(tempHome, ".agents"), { recursive: true });
    mkdirSync(join(tempHome, ".gemini"), { recursive: true });
    // Regular file at .cline must NOT be treated as a directory
    writeFileSync(join(tempHome, ".cline"), "not a dir\n", "utf8");

    // Without settings.json or .gemini/skills, gemini-cli is excluded (defaultExists returns false).
    expect(
      discoverSkillTargets({
        homeDirectory: tempHome,
        env: {},
        platform: process.platform,
      }).map((item) => item.agent),
    ).toEqual(["agents"]);

    writeFileSync(join(tempHome, ".gemini", "settings.json"), "{}\n", "utf8");
    expect(
      discoverSkillTargets({
        homeDirectory: tempHome,
        env: {},
        platform: process.platform,
      }).map((item) => item.agent),
    ).toEqual(["agents", "gemini-cli"]);
  });
});
