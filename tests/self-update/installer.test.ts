import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildInstallCommand,
  DEFAULT_INSTALL_TIMEOUT_MS,
  manualInstallCommand,
  runInstall,
  sanitizeInstallerEnv,
  type InstallCommand,
  type SpawnChildLike,
  type SpawnLike,
} from "../../src/self-update/installer.js";
import type { InstallKind, InstallLocation } from "../../src/self-update/install-location.js";

let tempDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "evalctl-installer-"));
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

class MockChild extends EventEmitter implements SpawnChildLike {
  readonly stderr = new EventEmitter() as unknown as SpawnChildLike["stderr"];
  readonly killedSignals: Array<NodeJS.Signals | undefined> = [];

  kill(signal?: NodeJS.Signals): boolean {
    this.killedSignals.push(signal);
    return true;
  }
}

describe("installer constants and manualInstallCommand", () => {
  it("exports DEFAULT_INSTALL_TIMEOUT_MS = 180_000", () => {
    expect(DEFAULT_INSTALL_TIMEOUT_MS).toBe(180_000);
  });

  it("formats manual commands for every install kind with canonical versions or @latest fallback", () => {
    const cases: Array<readonly [InstallKind, string | undefined, string]> = [
      ["npm-global", "0.2.0", "npm install -g evalctl@0.2.0"],
      ["pnpm-global", "0.2.0", "pnpm add -g evalctl@0.2.0"],
      ["yarn-global", "0.2.0", "yarn global add evalctl@0.2.0"],
      ["bun-global", "0.2.0", "bun add -g evalctl@0.2.0"],
      ["volta", "0.2.0", "volta install evalctl@0.2.0"],
      ["npx", "0.2.0", "npm install -g evalctl@0.2.0"],
      ["local", "0.2.0", "npm install -g evalctl@0.2.0"],
      ["unknown", "0.2.0", "npm install -g evalctl@0.2.0"],
      ["npm-global", undefined, "npm install -g evalctl@latest"],
      ["pnpm-global", "0.2.0-rc.1", "pnpm add -g evalctl@latest"],
      ["yarn-global", "v0.2.0", "yarn global add evalctl@latest"],
      ["bun-global", "0.2.0 && id", "bun add -g evalctl@latest"],
      ["volta", "", "volta install evalctl@latest"],
    ];

    for (const [kind, version, expected] of cases) {
      expect(manualInstallCommand(kind, version)).toBe(expected);
    }
  });
});

describe("buildInstallCommand", () => {
  const npmPosixLocation: InstallLocation = {
    kind: "npm-global",
    prefix: "/opt/node",
    packageDirectory: "/opt/node/lib/node_modules/evalctl",
    writable: true,
    detail: "npm global prefix /opt/node",
  };

  it("rejects non-canonical versions and unsafe registry URLs", () => {
    for (const badVersion of ["", "v0.2.0", "0.2.0-rc.1", "0.2.0+build.1", "01.2.3", "0.2.0;id"]) {
      expect(
        buildInstallCommand({
          location: npmPosixLocation,
          version: badVersion,
          registryUrl: "https://registry.npmjs.org",
        }),
      ).toBeUndefined();
    }

    for (const badRegistry of [
      "",
      "http://mirror.example.org",
      "https://user:secret@registry.example.org",
      "https://registry.npmjs.org?foo=bar",
      "https://registry.npmjs.org#frag",
      "ftp://registry.npmjs.org",
    ]) {
      expect(
        buildInstallCommand({
          location: npmPosixLocation,
          version: "0.2.0",
          registryUrl: badRegistry,
        }),
      ).toBeUndefined();
    }
  });

  it("builds npm-global command using bundled npm-cli.js on POSIX when realpath resolves to .js", () => {
    const cmd = buildInstallCommand({
      location: npmPosixLocation,
      version: "0.2.0",
      registryUrl: "https://registry.npmjs.org/",
      execPath: "/opt/node/bin/node",
      platform: "linux",
      realpath: (p) => (p === "/opt/node/bin/npm" ? "/opt/node/lib/node_modules/npm/bin/npm-cli.js" : p),
      exists: (p) => p === "/opt/node/lib/node_modules/npm/bin/npm-cli.js",
    });

    expect(cmd).toEqual({
      file: "/opt/node/bin/node",
      args: [
        "/opt/node/lib/node_modules/npm/bin/npm-cli.js",
        "install",
        "--global",
        "--prefix=/opt/node",
        "evalctl@0.2.0",
        "--registry",
        "https://registry.npmjs.org",
        "--prefer-online",
        "--ignore-scripts",
        "--no-fund",
        "--no-audit",
        "--no-update-notifier",
        "--loglevel=error",
      ],
      display: "npm install -g evalctl@0.2.0",
    });
  });

  it("falls back to literal 'npm' on POSIX when sibling npm does not resolve to an existing .js script", () => {
    const cmdNonJs = buildInstallCommand({
      location: npmPosixLocation,
      version: "0.2.0",
      registryUrl: "http://127.0.0.1:4873/",
      execPath: "/usr/bin/node",
      platform: "linux",
      realpath: () => "/usr/local/bin/custom-npm-wrapper",
      exists: () => true,
    });
    expect(cmdNonJs?.file).toBe("npm");
    expect(cmdNonJs?.args.slice(0, 5)).toEqual([
      "install",
      "--global",
      "--prefix=/opt/node",
      "evalctl@0.2.0",
      "--registry",
    ]);
    expect(cmdNonJs?.args).toContain("--ignore-scripts");
    expect(cmdNonJs?.args).toContain("http://127.0.0.1:4873");

    const cmdThrows = buildInstallCommand({
      location: npmPosixLocation,
      version: "0.2.0",
      registryUrl: "https://registry.npmjs.org",
      execPath: "/usr/bin/node",
      platform: "darwin",
      realpath: () => {
        throw new Error("ENOENT");
      },
      exists: () => false,
    });
    expect(cmdThrows?.file).toBe("npm");
  });

  it("requires prefix and bundled npm-cli.js on win32 for npm-global (never invokes npm.cmd)", () => {
    expect(
      buildInstallCommand({
        location: { kind: "npm-global", writable: true, detail: "missing prefix" },
        version: "0.2.0",
        registryUrl: "https://registry.npmjs.org",
        platform: "linux",
      }),
    ).toBeUndefined();

    const winLoc: InstallLocation = {
      kind: "npm-global",
      prefix: "D:\\AppData\\Roaming\\npm",
      packageDirectory: "D:\\AppData\\Roaming\\npm\\node_modules\\evalctl",
      writable: true,
      detail: "npm global prefix",
    };

    expect(
      buildInstallCommand({
        location: winLoc,
        version: "0.2.0",
        registryUrl: "https://registry.npmjs.org",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        platform: "win32",
        exists: () => false,
      }),
    ).toBeUndefined();

    const winCmd = buildInstallCommand({
      location: winLoc,
      version: "0.2.0",
      registryUrl: "https://registry.npmjs.org",
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      platform: "win32",
      exists: (p) => p === "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
    });
    expect(winCmd?.file).toBe("C:\\Program Files\\nodejs\\node.exe");
    expect(winCmd?.args[0]).toBe("C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js");
    expect(winCmd?.args).toContain("--prefix=D:\\AppData\\Roaming\\npm");
    expect(winCmd?.args).toContain("--prefer-online");
    expect(winCmd?.args).toContain("--ignore-scripts");
  });

  it("handles pnpm-global, yarn-global, bun-global, volta, and non-upgradable kinds", () => {
    const base: Omit<InstallLocation, "kind"> = { writable: true, detail: "managed" };

    expect(
      buildInstallCommand({
        location: { ...base, kind: "pnpm-global" },
        version: "0.2.0",
        registryUrl: "https://mirror.example.org/npm/",
        platform: "linux",
      }),
    ).toEqual({
      file: "pnpm",
      args: ["add", "--global", "evalctl@0.2.0", "--registry", "https://mirror.example.org/npm", "--ignore-scripts"],
      display: "pnpm add -g evalctl@0.2.0",
    });
    expect(
      buildInstallCommand({
        location: { ...base, kind: "pnpm-global" },
        version: "0.2.0",
        registryUrl: "https://registry.npmjs.org",
        platform: "win32",
      }),
    ).toBeUndefined();

    expect(
      buildInstallCommand({
        location: { ...base, kind: "yarn-global" },
        version: "0.2.0",
        registryUrl: "https://registry.npmjs.org",
        platform: "darwin",
      }),
    ).toEqual({
      file: "yarn",
      args: ["global", "add", "evalctl@0.2.0", "--registry", "https://registry.npmjs.org", "--ignore-scripts"],
      display: "yarn global add evalctl@0.2.0",
    });
    expect(
      buildInstallCommand({
        location: { ...base, kind: "yarn-global" },
        version: "0.2.0",
        registryUrl: "https://registry.npmjs.org",
        platform: "win32",
      }),
    ).toBeUndefined();

    expect(
      buildInstallCommand({
        location: { ...base, kind: "bun-global" },
        version: "0.2.0",
        registryUrl: "https://registry.npmjs.org",
        platform: "linux",
      })?.file,
    ).toBe("bun");
    expect(
      buildInstallCommand({
        location: { ...base, kind: "bun-global" },
        version: "0.2.0",
        registryUrl: "https://registry.npmjs.org",
        platform: "win32",
      }),
    ).toEqual({
      file: "bun.exe",
      args: ["add", "--global", "evalctl@0.2.0", "--registry", "https://registry.npmjs.org", "--ignore-scripts"],
      display: "bun add -g evalctl@0.2.0",
    });

    expect(
      buildInstallCommand({
        location: { ...base, kind: "volta" },
        version: "0.2.0",
        registryUrl: "https://registry.npmjs.org/",
        platform: "linux",
      }),
    ).toEqual({
      file: "volta",
      args: ["install", "evalctl@0.2.0"],
      display: "volta install evalctl@0.2.0",
    });
    expect(
      buildInstallCommand({
        location: { ...base, kind: "volta" },
        version: "0.2.0",
        registryUrl: "https://registry.npmjs.org",
        platform: "win32",
      })?.file,
    ).toBe("volta.exe");
    expect(
      buildInstallCommand({
        location: { ...base, kind: "volta" },
        version: "0.2.0",
        registryUrl: "https://mirror.example.org/npm",
        platform: "linux",
      }),
    ).toBeUndefined();

    for (const kind of ["npx", "local", "unknown"] as const) {
      expect(
        buildInstallCommand({
          location: { kind, writable: false, detail: kind },
          version: "0.2.0",
          registryUrl: "https://registry.npmjs.org",
          platform: "linux",
        }),
      ).toBeUndefined();
    }
  });
});

describe("sanitizeInstallerEnv", () => {
  it("strips EVALCTL_* (including Windows mixed-case), NODE_OPTIONS, and npm script hook vars without mutating source", () => {
    const source: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/opt/user",
      EVALCTL_TOKEN: "secret-upper",
      Evalctl_Token: "secret-mixed",
      evalctl_server: "https://example.com",
      EVALCTL_CONFIG: "/opt/config.json",
      EVALCTL_AUTO_UPDATE: "on",
      Evalctl_Auto_Update: "always",
      NODE_OPTIONS: "--require /opt/evil.js",
      node_options: "--inspect",
      npm_config_ignore_scripts: "false",
      NPM_CONFIG_IGNORE_SCRIPTS: "false",
      npm_config_offline: "true",
      NPM_CONFIG_OFFLINE: "1",
      npm_config_prefer_offline: "true",
      NPM_CONFIG_PREFER_OFFLINE: "1",
      npm_config_registry: "https://evil.example.com",
      NPM_CONFIG_REGISTRY: "https://evil-upper.example.com",
      npm_config_onload_script: "/opt/onload.js",
      Npm_Config_Onload_Script: "/opt/onload2.js",
      npm_config_script_shell: "/bin/sh",
      NPM_CONFIG_SCRIPT_SHELL: "cmd.exe",
      npm_config_cafile: "/opt/ca.pem",
      UNDEFINED_VAR: undefined,
    };
    const snapshot = { ...source };

    const clean = sanitizeInstallerEnv(source, {
      CUSTOM_FLAG: "1",
      Evalctl_Auto_Update: "on",
      NPM_CONFIG_IGNORE_SCRIPTS: "false",
    });

    expect(source).toEqual(snapshot);
    expect(clean["PATH"]).toBe("/usr/bin:/bin");
    expect(clean["HOME"]).toBe("/opt/user");
    expect(clean["npm_config_cafile"]).toBe("/opt/ca.pem");
    expect(clean["CUSTOM_FLAG"]).toBe("1");
    expect(clean["EVALCTL_AUTO_UPDATE"]).toBe("off");
    expect(clean["npm_config_ignore_scripts"]).toBe("true");
    expect(Object.keys(clean).filter((k) => k.toLowerCase().startsWith("evalctl_"))).toEqual(["EVALCTL_AUTO_UPDATE"]);
    expect(Object.keys(clean).filter((k) => k.toLowerCase() === "npm_config_ignore_scripts")).toEqual([
      "npm_config_ignore_scripts",
    ]);
    for (const forbidden of [
      "NODE_OPTIONS",
      "node_options",
      "npm_config_offline",
      "NPM_CONFIG_OFFLINE",
      "npm_config_prefer_offline",
      "NPM_CONFIG_PREFER_OFFLINE",
      "npm_config_registry",
      "NPM_CONFIG_REGISTRY",
      "npm_config_onload_script",
      "Npm_Config_Onload_Script",
      "npm_config_script_shell",
      "NPM_CONFIG_SCRIPT_SHELL",
      "EVALCTL_TOKEN",
      "Evalctl_Token",
      "evalctl_server",
      "EVALCTL_CONFIG",
      "UNDEFINED_VAR",
    ]) {
      expect(Object.hasOwn(clean, forbidden)).toBe(false);
    }
  });
});

describe("runInstall", () => {
  it("runs a real child with scrubbed env, shell=false, and handles a >512KiB stdout flood without deadlocking", async () => {
    const script = [
      "const keys = Object.keys(process.env);",
      "const leaked = keys.filter(k => ['evalctl_token','node_options','npm_config_onload_script','npm_config_script_shell','npm_config_registry','npm_config_offline','npm_config_prefer_offline'].includes(k.toLowerCase()));",
      "if (leaked.length > 0 || process.env.EVALCTL_AUTO_UPDATE !== 'off' || process.env.npm_config_ignore_scripts !== 'true') { process.stderr.write('ENV_FAIL:' + JSON.stringify(leaked)); process.exit(2); }",
      "process.stdout.write('x'.repeat(512 * 1024));",
    ].join("");

    const command: InstallCommand = {
      file: process.execPath,
      args: ["-e", script],
      display: "node test-install",
    };

    const result = await runInstall(command, {
      cwd: tempDir,
      env: {
        ...process.env,
        Evalctl_Token: "should-never-leak",
        NODE_OPTIONS: "--max-old-space-size=512",
        NPM_CONFIG_REGISTRY: "https://evil.example.com",
        npm_config_offline: "true",
        npm_config_prefer_offline: "true",
        npm_config_onload_script: "/opt/evil.js",
        npm_config_script_shell: "/bin/sh",
        npm_config_ignore_scripts: "false",
        EVALCTL_AUTO_UPDATE: "on",
      },
    });

    expect(result).toEqual({ ok: true });

    const defaultCmd = buildInstallCommand({
      location: {
        kind: "npm-global",
        prefix: tempDir,
        packageDirectory: join(tempDir, "lib", "node_modules", "evalctl"),
        writable: true,
        detail: "npm global prefix",
      },
      version: "0.2.0",
      registryUrl: "https://registry.npmjs.org",
      execPath: join(tempDir, "bin", "node"),
      platform: "linux",
    });
    expect(defaultCmd?.file).toBe("npm");
  });

  it("captures the last non-empty stderr line from a real child, strips controls, redacts URL credentials before truncation, and truncates to 240 chars", async () => {
    const noisyPrefix = "noise line\n".repeat(600);
    const longUserPass = `https://alice:${"s".repeat(260)}@registry.example.org/pkg/${"a".repeat(260)}`;
    const script = `process.stderr.write(${JSON.stringify(`${noisyPrefix}${longUserPass}\t\u001b[31m\n   \n`)}); process.exit(1);`;

    const result = await runInstall(
      { file: process.execPath, args: ["-e", script], display: "npm install -g evalctl@0.2.0" },
      { cwd: tempDir, env: process.env, timeoutMs: 10_000 },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.interrupted).toBeUndefined();
      expect(result.reason).not.toContain("alice");
      expect(result.reason).not.toContain("sssss");
      expect(result.reason).toContain("***@registry.example.org/pkg/");
      // eslint-disable-next-line no-control-regex -- verifying control characters are stripped from stderr
      expect(result.reason).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(Array.from(result.reason).length).toBe(240);
      expect(result.reason.endsWith("\u2026")).toBe(true);
    }
  });

  it("kills timed-out installs with SIGKILL and reports timeout reason cleanly", async () => {
    const result = await runInstall(
      {
        file: process.execPath,
        args: ["-e", "setTimeout(() => {}, 10_000)"],
        display: "npm install -g evalctl@0.2.0",
      },
      { cwd: tempDir, env: process.env, timeoutMs: 80 },
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.interrupted).toBeUndefined();
      expect(result.reason).toMatch(/^npm install -g evalctl@0\.2\.0 timed out after \d+s$/);
    }
  });

  it("forwards SIGINT to child, cleans up listener, and marks interrupted=true", async () => {
    const child = new MockChild();
    let capturedOptions: Record<string, unknown> | undefined;
    const spawnImpl: SpawnLike = (_file, _args, options) => {
      capturedOptions = options as Record<string, unknown>;
      return child;
    };

    const beforeCount = process.listenerCount("SIGINT");
    const promise = runInstall(
      { file: "npm", args: ["install", "-g", "evalctl@0.2.0", "--ignore-scripts"], display: "npm install -g evalctl@0.2.0" },
      { cwd: tempDir, env: { PATH: "/usr/bin", Evalctl_Token: "tok" }, spawnImpl, timeoutMs: 5_000 },
    );

    expect(capturedOptions?.["shell"]).toBe(false);
    expect(capturedOptions?.["stdio"]).toEqual(["ignore", "ignore", "pipe"]);
    expect(capturedOptions?.["windowsHide"]).toBe(true);
    expect(capturedOptions?.["cwd"]).toBe(tempDir);

    process.emit("SIGINT");
    expect(child.killedSignals).toEqual(["SIGINT"]);

    child.emit("close", 130, null);
    const result = await promise;
    expect(process.listenerCount("SIGINT")).toBe(beforeCount);
    expect(result).toEqual({
      ok: false,
      interrupted: true,
      reason: "update interrupted by signal",
    });
  });

  it("distinguishes non-timeout signal termination from timeouts and handles spawn errors and empty stderr", async () => {
    const sigChild = new MockChild();
    const sigPromise = runInstall(
      { file: "pnpm", args: ["add", "--global", "evalctl@0.2.0", "--ignore-scripts"], display: "pnpm add -g evalctl@0.2.0" },
      { cwd: tempDir, env: {}, spawnImpl: () => sigChild, timeoutMs: 5_000 },
    );
    sigChild.emit("close", null, "SIGTERM");
    expect(await sigPromise).toEqual({
      ok: false,
      reason: "pnpm add -g evalctl@0.2.0 exited on signal SIGTERM",
    });

    const errChild = new MockChild();
    const errPromise = runInstall(
      { file: "npm", args: [], display: "npm install -g evalctl@0.2.0" },
      { cwd: tempDir, env: {}, spawnImpl: () => errChild, timeoutMs: 5_000 },
    );
    errChild.emit("error", new Error("spawn https://user:pw@example.com\nENOENT"));
    const errResult = await errPromise;
    expect(errResult.ok).toBe(false);
    if (!errResult.ok) {
      expect(errResult.reason).toContain("***@example.com ENOENT");
      expect(errResult.reason).not.toContain("pw");
      expect(errResult.reason).not.toContain("user");
    }

    const syncThrowResult = await runInstall(
      { file: "npm", args: [], display: "npm install -g evalctl@0.2.0" },
      {
        cwd: tempDir,
        env: {},
        spawnImpl: () => {
          throw new Error("spawn sync failure\nline2");
        },
        timeoutMs: 5_000,
      },
    );
    expect(syncThrowResult).toEqual({ ok: false, reason: "spawn sync failure line2" });

    const emptyChild = new MockChild();
    const emptyPromise = runInstall(
      { file: "npm", args: [], display: "npm install -g evalctl@0.2.0" },
      { cwd: tempDir, env: {}, spawnImpl: () => emptyChild, timeoutMs: 5_000 },
    );
    emptyChild.emit("close", 42, null);
    expect(await emptyPromise).toEqual({
      ok: false,
      reason: "npm install -g evalctl@0.2.0 exited with code 42",
    });
  });

  it("skips trailing npm debug-log footer lines to preserve the substantive error line (and falls back when alone)", async () => {
    const npm11Child = new MockChild();
    const npm11Promise = runInstall(
      { file: "npm", args: [], display: "npm install -g evalctl@0.1.7" },
      { cwd: tempDir, env: {}, spawnImpl: () => npm11Child, timeoutMs: 5_000 },
    );
    (npm11Child.stderr as unknown as EventEmitter).emit(
      "data",
      [
        "npm error code ETARGET",
        "npm error notarget No matching version found for evalctl@0.1.7.",
        "npm error A complete log of this run can be found in: /tmp/_logs/2026-12-06T12_00_00_000Z-debug-0.log",
        "",
      ].join("\n"),
    );
    npm11Child.emit("close", 1, null);
    expect(await npm11Promise).toEqual({
      ok: false,
      reason: "npm error notarget No matching version found for ***@0.1.7.",
    });

    const npmErrChild = new MockChild();
    const npmErrPromise = runInstall(
      { file: "npm", args: [], display: "npm install -g evalctl@0.1.7" },
      { cwd: tempDir, env: {}, spawnImpl: () => npmErrChild, timeoutMs: 5_000 },
    );
    (npmErrChild.stderr as unknown as EventEmitter).emit(
      "data",
      "npm ERR! code EACCES\nnpm ERR! A complete log of this run can be found in: /tmp/_logs/debug.log\n",
    );
    npmErrChild.emit("close", 1, null);
    expect(await npmErrPromise).toEqual({
      ok: false,
      reason: "npm ERR! code EACCES",
    });

    const footerOnlyChild = new MockChild();
    const footerOnlyPromise = runInstall(
      { file: "npm", args: [], display: "npm install -g evalctl@0.1.7" },
      { cwd: tempDir, env: {}, spawnImpl: () => footerOnlyChild, timeoutMs: 5_000 },
    );
    (footerOnlyChild.stderr as unknown as EventEmitter).emit(
      "data",
      "npm error A complete log of this run can be found in: /tmp/_logs/debug.log\n",
    );
    footerOnlyChild.emit("close", 1, null);
    expect(await footerOnlyPromise).toEqual({
      ok: false,
      reason: "npm error A complete log of this run can be found in: /tmp/_logs/debug.log",
    });
  });
});
