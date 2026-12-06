import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli, type RunOverrides } from "../src/cli.js";
import type { InputStream } from "../src/prompt.js";
import { buildInstallCommand, runInstall, type SpawnChildLike } from "../src/self-update/installer.js";
import { REEXEC_MARKER_ENV } from "../src/self-update/policy.js";
import type { ReexecRequest } from "../src/self-update/reexec.js";
import type { SelfUpdateRuntime } from "../src/self-update/run.js";
import { resolveUpdateStatePath } from "../src/self-update/state.js";
import { EMAIL, PASSWORD, startFakeServer, type FakeServer } from "./helpers/fake-server.js";
import { CaptureStream, Sandbox, signIn } from "./helpers/run-cli.js";

const posix = process.platform !== "win32";
const TEST_PATH = posix ? "/usr/bin" : "C:\\Windows\\System32";
const FAKE_BUILT_MODULE = "/opt/evalctl-runtime/dist/self-update/run.js";

class MockSpawnChild extends EventEmitter implements SpawnChildLike {
  readonly stderr = new EventEmitter() as unknown as SpawnChildLike["stderr"];
  readonly killedSignals: Array<NodeJS.Signals | undefined> = [];

  kill(signal?: NodeJS.Signals): boolean {
    this.killedSignals.push(signal);
    return true;
  }
}

interface UpdateFixture {
  readonly root: string;
  readonly prefix: string;
  readonly binPath: string;
  readonly pkgDir: string;
  readonly entryPath: string;
  readonly execPath: string;
  readonly homeDir: string;
  readonly stateDir: string;
  readonly statePath: string;
}

function createNpmGlobalFixture(root: string, version = "0.1.5"): UpdateFixture {
  const prefix = join(root, "prefix");
  const pkgDir = posix
    ? join(prefix, "lib", "node_modules", "evalctl")
    : join(prefix, "node_modules", "evalctl");
  const distDir = join(pkgDir, "dist");
  const entryPath = join(distDir, "index.js");
  const binPath = posix ? join(prefix, "bin", "evalctl") : join(prefix, "evalctl.cmd");
  const nodeDir = join(root, "node");
  const execPath = join(nodeDir, posix ? "node" : "node.exe");
  const bundledNpmCli = join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
  const homeDir = join(root, "home");
  const stateDir = join(root, "state");

  mkdirSync(distDir, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(join(nodeDir, "node_modules", "npm", "bin"), { recursive: true });
  writeFileSync(execPath, "");
  writeFileSync(bundledNpmCli, "");
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version }));
  writeFileSync(entryPath, "#!/usr/bin/env node\nconsole.log('old');\n");
  if (posix) {
    mkdirSync(join(prefix, "bin"), { recursive: true });
    symlinkSync(entryPath, binPath);
  } else {
    writeFileSync(binPath, "@echo off\r\n");
  }

  return {
    root,
    prefix,
    binPath,
    pkgDir,
    entryPath,
    execPath,
    homeDir,
    stateDir,
    statePath: resolveUpdateStatePath(stateDir),
  };
}

function jsonFetch(version: string, counter?: { count: number }): typeof fetch {
  return async () => {
    if (counter !== undefined) {
      counter.count += 1;
    }
    return new Response(JSON.stringify({ latest: version }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
}

function offlineFetch(message = "network unreachable", counter?: { count: number }): typeof fetch {
  return async () => {
    if (counter !== undefined) {
      counter.count += 1;
    }
    throw new Error(message);
  };
}

function makeSelfUpdateOverrides(
  fixture: UpdateFixture,
  overrides: Partial<SelfUpdateRuntime> = {},
): Partial<SelfUpdateRuntime> {
  return {
    argv: [fixture.execPath, fixture.binPath],
    execPath: fixture.execPath,
    execArgv: [],
    platform: process.platform,
    homeDirectory: fixture.homeDir,
    stateDir: fixture.stateDir,
    now: () => new Date("2026-12-06T12:00:00Z"),
    modulePath: FAKE_BUILT_MODULE,
    currentVersion: "0.1.5",
    readNpmrc: () => undefined,
    ...(posix
      ? {}
      : {
          realpath: (target: string) =>
            target === fixture.binPath ? realpathSync(fixture.entryPath) : realpathSync(target),
        }),
    ...overrides,
  };
}

async function runWithCapture(
  argv: readonly string[],
  overrides: Omit<RunOverrides, "stdout" | "stderr"> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const code = await runCli(argv, {
    stdout,
    stderr,
    ...overrides,
  });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

function createTarGz(files: ReadonlyArray<{ readonly name: string; readonly content: string; readonly mode?: number }>): Buffer {
  const blocks: Buffer[] = [];
  for (const file of files) {
    const data = Buffer.from(file.content, "utf8");
    const header = Buffer.alloc(512, 0);
    header.write(file.name, 0, 100, "utf8");
    header.write(`${(file.mode ?? 0o644).toString(8).padStart(7, "0")}\0`, 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
    header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
    header.write("        ", 148, 8, "ascii");
    header.write("0", 156, 1, "ascii");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");
    let checksum = 0;
    for (const byte of header) {
      checksum += byte;
    }
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
    blocks.push(header);
    if (data.length > 0) {
      const paddedLen = Math.ceil(data.length / 512) * 512;
      const padded = Buffer.alloc(paddedLen, 0);
      data.copy(padded);
      blocks.push(padded);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

interface TarballRelease {
  readonly manifest: Record<string, unknown>;
  readonly tgz: Buffer;
  readonly shasum: string;
  readonly integrity: string;
}

function buildReleaseArtifact(version: string, sentinelPath: string): TarballRelease {
  const postinstallScript = `node -e "require('node:fs').writeFileSync(${JSON.stringify(sentinelPath)}, 'executed')"`;
  const manifest = {
    name: "evalctl",
    version,
    bin: { evalctl: "dist/index.js" },
    scripts: { postinstall: postinstallScript },
  };
  const tgz = createTarGz([
    { name: "package/package.json", content: `${JSON.stringify(manifest, null, 2)}\n`, mode: 0o644 },
    {
      name: "package/dist/index.js",
      content: `#!/usr/bin/env node\nconsole.log("evalctl-installed-${version}");\n`,
      mode: 0o755,
    },
  ]);
  const shasum = createHash("sha1").update(tgz).digest("hex");
  const integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
  return { manifest, tgz, shasum, integrity };
}

async function startTarballRegistry(
  initialVersion: string,
  sentinelPath: string,
  options?: { readonly cacheControl?: string },
): Promise<{
  readonly url: string;
  readonly stats: { packumentHits: number };
  publish: (nextVersion: string) => void;
  close: () => Promise<void>;
}> {
  const releases = new Map<string, TarballRelease>();
  let latestVersion = initialVersion;
  const stats = { packumentHits: 0 };

  const publish = (nextVersion: string): void => {
    releases.set(nextVersion, buildReleaseArtifact(nextVersion, sentinelPath));
    latestVersion = nextVersion;
  };
  publish(initialVersion);

  let serverUrl = "";
  const server: Server = createServer((req, res) => {
    const reqUrl = req.url ?? "/";
    if (reqUrl === "/-/package/evalctl/dist-tags") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ latest: latestVersion }));
      return;
    }
    if (reqUrl === "/evalctl") {
      stats.packumentHits += 1;
      const versions: Record<string, unknown> = {};
      for (const [ver, rel] of releases) {
        versions[ver] = {
          ...rel.manifest,
          hasInstallScript: true,
          dist: {
            tarball: `${serverUrl}/evalctl/-/evalctl-${ver}.tgz`,
            shasum: rel.shasum,
            integrity: rel.integrity,
          },
        };
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        ...(options?.cacheControl === undefined ? {} : { "Cache-Control": options.cacheControl }),
      });
      res.end(
        JSON.stringify({
          name: "evalctl",
          "dist-tags": { latest: latestVersion },
          versions,
        }),
      );
      return;
    }
    const tgzMatch = /^\/evalctl\/-\/evalctl-(\d+\.\d+\.\d+)\.tgz$/.exec(reqUrl);
    const matchedRel = tgzMatch?.[1] !== undefined ? releases.get(tgzMatch[1]) : undefined;
    if (matchedRel !== undefined) {
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(matchedRel.tgz.length),
      });
      res.end(matchedRel.tgz);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  serverUrl = `http://127.0.0.1:${addr.port}`;

  return {
    url: serverUrl,
    stats,
    publish,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

let tempDir: string;
let fixture: UpdateFixture;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "evalctl-update-cmd-"));
  fixture = createNpmGlobalFixture(tempDir);
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe("self-update --check and --dry-run", () => {
  it("reports up-to-date status cleanly in plain text and --json without touching state or spawning", async () => {
    let spawnCalls = 0;
    const fetchCounter = { count: 0 };

    const plain = await runWithCapture(["self-update", "--check"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.1.5", fetchCounter),
        spawnImpl: () => {
          spawnCalls += 1;
          return new MockSpawnChild();
        },
      }),
    });

    expect(plain.code).toBe(0);
    expect(plain.stderr).toBe("");
    expect(plain.stdout).toContain("Package: evalctl");
    expect(plain.stdout).toContain("Installed: 0.1.5");
    expect(plain.stdout).toContain("Latest: 0.1.5");
    expect(plain.stdout).toContain("Policy: on");
    expect(plain.stdout).toContain("Install: npm-global");
    expect(plain.stdout).toContain("Writable: yes");
    expect(plain.stdout).toContain("Registry: https://registry.npmjs.org");
    expect(plain.stdout).toContain(`State: ${fixture.statePath}`);
    expect(plain.stdout).toContain("Result: up to date (0.1.5)");
    expect(plain.stdout).not.toContain("Manual:");
    expect(fetchCounter.count).toBe(1);
    expect(spawnCalls).toBe(0);
    expect(existsSync(fixture.statePath)).toBe(false);

    const json = await runWithCapture(["self-update", "--check", "--json"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.1.5"),
      }),
    });

    expect(json.code).toBe(0);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toEqual({
      ok: true,
      package: "evalctl",
      installed: "0.1.5",
      latest: "0.1.5",
      update_available: false,
      check_only: true,
      policy: { policy: "on", reason: "requested explicitly", explicit: true },
      install: {
        kind: "npm-global",
        package_directory: fixture.pkgDir,
        prefix: fixture.prefix,
        writable: true,
        detail: `npm global prefix ${fixture.prefix}`,
      },
      registry: "https://registry.npmjs.org",
      state_path: fixture.statePath,
      manual_command: "npm install -g evalctl@latest",
      outcome: { kind: "current", latest: "0.1.5" },
    });
  });

  it("reports available update on --check and --dry-run with single fetch and zero mutations", async () => {
    let spawnCalls = 0;
    const fetchCounter = { count: 0 };

    const checkPlain = await runWithCapture(["self-update", "--check"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.2.0", fetchCounter),
        spawnImpl: () => {
          spawnCalls += 1;
          return new MockSpawnChild();
        },
      }),
    });

    expect(checkPlain.code).toBe(0);
    expect(checkPlain.stderr).toBe("");
    expect(checkPlain.stdout).toContain("Latest: 0.2.0");
    expect(checkPlain.stdout).toContain("Result: update available (0.1.5 -> 0.2.0; check only)");
    expect(checkPlain.stdout).toContain("Manual: npm install -g evalctl@0.2.0");
    expect(fetchCounter.count).toBe(1);
    expect(spawnCalls).toBe(0);
    expect(existsSync(fixture.statePath)).toBe(false);

    const dryRunJson = await runWithCapture(["self-update", "--dry-run", "--json"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          spawnCalls += 1;
          return new MockSpawnChild();
        },
      }),
    });

    expect(dryRunJson.code).toBe(0);
    expect(dryRunJson.stderr).toBe("");
    expect(spawnCalls).toBe(0);
    expect(existsSync(fixture.statePath)).toBe(false);
    expect(JSON.parse(dryRunJson.stdout)).toMatchObject({
      ok: true,
      installed: "0.1.5",
      latest: "0.2.0",
      update_available: true,
      check_only: true,
      dry_run: true,
      manual_command: "npm install -g evalctl@0.2.0",
      outcome: { kind: "notified", latest: "0.2.0", reason: "dry run" },
    });
  });

  it("returns exit 1 on offline error and invalid registry URL, emitting valid JSON when --json is set", async () => {
    const offlinePlain = await runWithCapture(["self-update", "--check"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: offlineFetch("connection timed out"),
      }),
    });

    expect(offlinePlain.code).toBe(1);
    expect(offlinePlain.stdout).toContain("Latest: unavailable (connection timed out)");
    expect(offlinePlain.stdout).toContain("Result: failed (connection timed out)");
    expect(offlinePlain.stdout).toContain("Manual: npm install -g evalctl@latest");

    const offlineJson = await runWithCapture(["self-update", "--check", "--json"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: offlineFetch("connection timed out"),
      }),
    });

    expect(offlineJson.code).toBe(1);
    expect(offlineJson.stderr).toBe("");
    expect(JSON.parse(offlineJson.stdout)).toMatchObject({
      ok: false,
      latest: null,
      update_available: false,
      check_error: "connection timed out",
      outcome: { kind: "failed", latest: "", reason: "connection timed out" },
    });

    const fetchCounter = { count: 0 };
    const badRegistryPlain = await runWithCapture(["self-update", "--check"], {
      env: { PATH: TEST_PATH, EVALCTL_NPM_REGISTRY: "http://mirror.example.org" },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.2.0", fetchCounter),
      }),
    });
    expect(badRegistryPlain.code).toBe(1);
    expect(badRegistryPlain.stdout).toContain("Registry: https://registry.npmjs.org (error:");
    expect(badRegistryPlain.stdout).toContain("Result: failed (");
    expect(badRegistryPlain.stdout).toContain("Manual: npm install -g evalctl@latest");

    const badRegistryJson = await runWithCapture(["self-update", "--check", "--json"], {
      env: { PATH: TEST_PATH, EVALCTL_NPM_REGISTRY: "http://mirror.example.org" },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.2.0", fetchCounter),
      }),
    });

    expect(badRegistryJson.code).toBe(1);
    expect(badRegistryJson.stderr).toBe("");
    expect(fetchCounter.count).toBe(0);
    const parsedBadReg = JSON.parse(badRegistryJson.stdout) as Record<string, unknown>;
    expect(parsedBadReg["ok"]).toBe(false);
    expect(typeof parsedBadReg["registry_error"]).toBe("string");
    expect(parsedBadReg["check_error"]).toBe(parsedBadReg["registry_error"]);
    expect(parsedBadReg["outcome"]).toMatchObject({ kind: "failed", latest: "" });
  });

  it("handles local checkout cleanly in --check and plain self-update", async () => {
    const localCheck = await runWithCapture(["self-update", "--check", "--json"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        modulePath: "/opt/repo/src/self-update/run.ts",
        fetchImpl: jsonFetch("0.2.0"),
      }),
    });

    expect(localCheck.code).toBe(0);
    expect(localCheck.stderr).toBe("");
    expect(JSON.parse(localCheck.stdout)).toMatchObject({
      ok: true,
      update_available: true,
      check_only: true,
      policy: { policy: "off", reason: "running from source checkout", explicit: false },
      install: { kind: "local", package_directory: null, prefix: null, writable: false },
      outcome: { kind: "notified", latest: "0.2.0", reason: "check only" },
    });

    let spawnCalls = 0;
    const localUpdate = await runWithCapture(["self-update"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        modulePath: "/opt/repo/src/self-update/run.ts",
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          spawnCalls += 1;
          return new MockSpawnChild();
        },
      }),
    });

    expect(localUpdate.code).toBe(0);
    expect(spawnCalls).toBe(0);
    expect(localUpdate.stdout).toContain("Install: local (running from source checkout)");
    expect(localUpdate.stdout).toContain("Result: skipped (running from source checkout)");
    expect(localUpdate.stdout).toContain("Manual: npm install -g evalctl@0.2.0");
  });

  it("supports help and rejects unexpected arguments on self-update", async () => {
    const help = await runWithCapture(["self-update", "--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Usage: evalctl [global options] self-update [--check]");
    expect(help.stdout).toContain("--check");

    const extraPositional = await runWithCapture(["self-update", "extra"]);
    expect(extraPositional.code).toBe(2);
    expect(extraPositional.stderr).toContain("Usage: evalctl self-update [--check]");
  });

  it("returns exit 1 on HTTP 500 or invalid JSON from registry", async () => {
    const httpErr = await runWithCapture(["self-update", "--check", "--json"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: async () => new Response("server error", { status: 500 }),
      }),
    });
    expect(httpErr.code).toBe(1);
    expect(httpErr.stderr).toBe("");
    expect(JSON.parse(httpErr.stdout)).toMatchObject({
      ok: false,
      check_error: "registry returned HTTP 500",
      outcome: { kind: "failed", latest: "", reason: "registry returned HTTP 500" },
    });

    const invalidVersion = await runWithCapture(["self-update", "--check", "--json"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: async () => new Response(JSON.stringify({ latest: "0.2.0-beta.1" }), { status: 200 }),
      }),
    });
    expect(invalidVersion.code).toBe(1);
    expect(JSON.parse(invalidVersion.stdout)).toMatchObject({
      ok: false,
      outcome: { kind: "failed", latest: "" },
    });
  });

  it("skips cleanly for npx/unknown installs, degrades unsupported managers to notified, and ignores EVALCTL_AUTO_UPDATE=off", async () => {
    const npxRes = await runWithCapture(["self-update", "--json"], {
      env: { PATH: "/usr/bin" },
      platform: "linux",
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        platform: "linux",
        argv: [process.execPath, "/var/tmp/_npx/abc/node_modules/.bin/evalctl"],
        realpath: () => "/var/tmp/_npx/abc/node_modules/evalctl/dist/index.js",
        readManifest: () => ({ name: "evalctl", version: "0.1.5" }),
        fetchImpl: jsonFetch("0.2.0"),
      }),
    });
    expect(npxRes.code).toBe(0);
    expect(JSON.parse(npxRes.stdout)).toMatchObject({
      ok: true,
      install: { kind: "npx" },
      outcome: { kind: "skipped", reason: "ephemeral runner cache" },
    });

    const unknownRes = await runWithCapture(["self-update", "--json"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        argv: [fixture.execPath, ""],
        fetchImpl: jsonFetch("0.2.0"),
      }),
    });
    expect(unknownRes.code).toBe(0);
    expect(JSON.parse(unknownRes.stdout)).toMatchObject({
      ok: true,
      install: { kind: "unknown" },
      outcome: { kind: "skipped", reason: "binary path is unavailable" },
    });

    const voltaCustomReg = await runWithCapture(["self-update", "--json"], {
      env: { PATH: "/usr/bin", EVALCTL_NPM_REGISTRY: "https://mirror.example.org" },
      platform: "linux",
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        platform: "linux",
        argv: [process.execPath, "/opt/home/.volta/tools/image/packages/evalctl/bin/evalctl"],
        realpath: () => "/opt/home/.volta/tools/image/packages/evalctl/lib/node_modules/evalctl/dist/index.js",
        readManifest: (dir) =>
          dir === "/opt/home/.volta/tools/image/packages/evalctl/lib/node_modules/evalctl"
            ? { name: "evalctl", version: "0.1.5" }
            : undefined,
        isWritable: () => true,
        fetchImpl: jsonFetch("0.2.0"),
      }),
    });
    expect(voltaCustomReg.code).toBe(0);
    expect(voltaCustomReg.stderr).toBe("");
    expect(JSON.parse(voltaCustomReg.stdout)).toMatchObject({
      ok: true,
      install: { kind: "volta" },
      outcome: { kind: "notified", latest: "0.2.0" },
    });

    const manualOverridesOff = await runWithCapture(["self-update", "--json"], {
      env: { PATH: TEST_PATH, EVALCTL_AUTO_UPDATE: "off" },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.2.0" }));
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
      }),
    });
    expect(manualOverridesOff.code).toBe(0);
    expect(JSON.parse(manualOverridesOff.stdout)).toMatchObject({
      ok: true,
      outcome: { kind: "updated", from: "0.1.5", to: "0.2.0" },
    });
  });
});

describe("self-update install execution", () => {
  it("installs newer release with a single fetch and exits 0 (and keeps --json stdout clean)", async () => {
    const fetchCounter = { count: 0 };
    const plain = await runWithCapture(["self-update"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.2.0", fetchCounter),
        spawnImpl: () => {
          writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.2.0" }));
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
      }),
    });

    expect(plain.code).toBe(0);
    expect(fetchCounter.count).toBe(1);
    expect(plain.stderr).toContain("evalctl: updating 0.1.5 -> 0.2.0 ...");
    expect(plain.stdout).toContain("Result: updated 0.1.5 -> 0.2.0");
    expect(plain.stdout).not.toContain("Manual:");

    // Reset manifest back to 0.1.5 and verify --json emits zero stderr noise.
    writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.1.5" }));
    const fetchJsonCounter = { count: 0 };
    const jsonRes = await runWithCapture(["self-update", "--json"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.2.0", fetchJsonCounter),
        spawnImpl: () => {
          writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.2.0" }));
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
      }),
    });

    expect(jsonRes.code).toBe(0);
    expect(fetchJsonCounter.count).toBe(1);
    expect(jsonRes.stderr).toBe("");
    expect(JSON.parse(jsonRes.stdout)).toMatchObject({
      ok: true,
      installed: "0.1.5",
      latest: "0.2.0",
      update_available: true,
      check_only: false,
      outcome: { kind: "updated", from: "0.1.5", to: "0.2.0" },
    });
  });

  it("exits 1 when installer fails, while keeping --json clean on stdout and empty on stderr", async () => {
    const plainFail = await runWithCapture(["self-update"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          const child = new MockSpawnChild();
          queueMicrotask(() => {
            (child.stderr as unknown as EventEmitter).emit("data", "EACCES: permission denied\n");
            child.emit("close", 1, null);
          });
          return child;
        },
      }),
    });

    expect(plainFail.code).toBe(1);
    expect(plainFail.stderr).toContain("evalctl: update to 0.2.0 failed (EACCES: permission denied)");
    expect(plainFail.stdout).toContain("Result: failed updating to 0.2.0 (EACCES: permission denied)");
    expect(plainFail.stdout).toContain("Manual: npm install -g evalctl@0.2.0");

    const jsonFail = await runWithCapture(["self-update", "--json"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          const child = new MockSpawnChild();
          queueMicrotask(() => {
            (child.stderr as unknown as EventEmitter).emit("data", "EACCES: permission denied\n");
            child.emit("close", 1, null);
          });
          return child;
        },
      }),
    });

    expect(jsonFail.code).toBe(1);
    expect(jsonFail.stderr).toBe("");
    expect(JSON.parse(jsonFail.stdout)).toMatchObject({
      ok: false,
      outcome: { kind: "failed", latest: "0.2.0", reason: "EACCES: permission denied" },
    });
  });

  it("notifies and exits 0 when install prefix is read-only", async () => {
    let spawnCalls = 0;

    const plainRo = await runWithCapture(["self-update"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        isWritable: () => false,
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          spawnCalls += 1;
          return new MockSpawnChild();
        },
      }),
    });

    expect(plainRo.code).toBe(0);
    expect(spawnCalls).toBe(0);
    expect(plainRo.stdout).toContain("Writable: no");
    expect(plainRo.stdout).toContain("Policy: notify (install directory is not writable by this user)");
    expect(plainRo.stdout).toContain("Result: update available (0.1.5 -> 0.2.0; install directory is not writable by this user)");
    expect(plainRo.stdout).toContain("Manual: npm install -g evalctl@0.2.0");
    expect(existsSync(fixture.statePath)).toBe(false);

    const jsonRo = await runWithCapture(["self-update", "--json"], {
      env: { PATH: TEST_PATH },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        isWritable: () => false,
        fetchImpl: jsonFetch("0.2.0"),
      }),
    });

    expect(jsonRo.code).toBe(0);
    expect(jsonRo.stderr).toBe("");
    expect(JSON.parse(jsonRo.stdout)).toMatchObject({
      ok: true,
      install: { kind: "npm-global", writable: false },
      policy: { policy: "notify", reason: "install directory is not writable by this user" },
      outcome: { kind: "notified", latest: "0.2.0", reason: "install directory is not writable by this user" },
    });
  });
});

describe("pre-command auto-update hook in runCli", () => {
  let fake: FakeServer;
  let sandbox: Sandbox;

  beforeEach(async () => {
    sandbox = new Sandbox();
    fake = await startFakeServer();
    await signIn(fake, sandbox);
  });

  afterEach(async () => {
    sandbox.cleanup();
    await fake.close();
  });

  it("defaults autoUpdate to false when not opted in", async () => {
    const fetchCounter = { count: 0 };
    const res = await runWithCapture(["doctor", "--json"], {
      env: { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath },
      platform: process.platform,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.2.0", fetchCounter),
      }),
    });

    expect(res.code).toBe(0);
    expect(fetchCounter.count).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ ok: true });
  });

  it("updates, re-executes with marker env, and returns reexec exitCode without running spec.handler twice", async () => {
    const requestsBefore = fake.requests.length;
    let capturedReexec: ReexecRequest | undefined;

    const res = await runWithCapture(["whoami", "--json"], {
      env: { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath },
      platform: process.platform,
      autoUpdate: true,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        argv: [fixture.execPath, fixture.binPath, "whoami", "--json"],
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.2.0" }));
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
        reexecImpl: async (request) => {
          capturedReexec = request;
          return { exitCode: 42 };
        },
      }),
    });

    expect(res.code).toBe(42);
    expect(res.stdout).toBe("");
    expect(res.stderr).toContain("evalctl: updating 0.1.5 -> 0.2.0 ...");
    expect(res.stderr).toContain("evalctl: updated to 0.2.0; re-running the command");
    expect(fake.requests.length).toBe(requestsBefore);
    expect(capturedReexec).toBeDefined();
    expect(capturedReexec?.entryPath).toBe(realpathSync(fixture.entryPath));
    expect(capturedReexec?.args).toEqual(["whoami", "--json"]);
    expect(capturedReexec?.env[REEXEC_MARKER_ENV]).toBe("1");

    // Also verify src/cli.ts default argv assembly ([process.execPath, process.argv[1] ?? "", ...argv]) when selfUpdate.argv is omitted.
    writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.1.5" }));
    let defaultArgvReexec: ReexecRequest | undefined;
    const processBin = process.argv[1] ?? "";
    const defaultArgvRes = await runWithCapture(["runs", "--limit", "5"], {
      env: { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath, EVALCTL_UPDATE_INTERVAL_MINUTES: "0" },
      platform: process.platform,
      autoUpdate: true,
      selfUpdate: {
        execPath: fixture.execPath,
        execArgv: [],
        platform: process.platform,
        homeDirectory: fixture.homeDir,
        stateDir: fixture.stateDir,
        now: () => new Date("2026-12-06T12:00:00Z"),
        modulePath: FAKE_BUILT_MODULE,
        currentVersion: "0.1.5",
        readNpmrc: () => undefined,
        realpath: (p) => (p === processBin ? realpathSync(fixture.entryPath) : realpathSync(p)),
        exists: (p) => p === fixture.binPath || existsSync(p),
        isWritable: () => true,
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.2.0" }));
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
        reexecImpl: async (request) => {
          defaultArgvReexec = request;
          return { exitCode: 3 };
        },
      },
    });
    expect(defaultArgvRes.code).toBe(3);
    expect(defaultArgvReexec?.args).toEqual(["runs", "--limit", "5"]);
    expect(fake.requests.length).toBe(requestsBefore);
  });

  it("skips pre-command auto-update on excluded flags, commands, and environment opt-outs", async () => {
    const fetchCounter = { count: 0 };
    let spawnCalls = 0;

    const commonOverrides = {
      platform: process.platform,
      autoUpdate: true,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.2.0", fetchCounter),
        spawnImpl: () => {
          spawnCalls += 1;
          return new MockSpawnChild();
        },
      }),
    };

    const cases: Array<readonly [string[], Record<string, string>]> = [
      [["--version"], { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath }],
      [["--help"], { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath }],
      [["help", "doctor"], { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath }],
      [["whoami", "--dry-run"], { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath }],
      [["login", "--dry-run", "--server", fake.url], { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath }],
      [["whoami"], { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath, CI: "1" }],
      [["whoami"], { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath, GITHUB_ACTIONS: "true" }],
      [["whoami"], { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath, NO_UPDATE_NOTIFIER: "1" }],
      [["whoami"], { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath, EVALCTL_AUTO_UPDATE: "off" }],
      [["whoami"], { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath, [REEXEC_MARKER_ENV]: "1" }],
      [["logout", "--local"], { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath }],
    ];

    for (const [argv, env] of cases) {
      const res = await runWithCapture(argv, { ...commonOverrides, env });
      expect(res.code, argv.join(" ")).toBe(0);
    }

    // Re-authenticate so tokens revoke / revoke-all run against live tokens and assert exit 0.
    await signIn(fake, sandbox);
    const revokeRes = await runWithCapture(["tokens", "revoke", "tid1"], {
      ...commonOverrides,
      env: { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath },
    });
    expect(revokeRes.code).toBe(0);

    const revokeAllRes = await runWithCapture(["tokens", "revoke-all", "--yes"], {
      ...commonOverrides,
      env: { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath },
    });
    expect(revokeAllRes.code).toBe(0);

    const stdin = new PassThrough();
    stdin.end(`${PASSWORD}\n`);
    const loginRes = await runWithCapture(["login", "--server", fake.url, "--email", EMAIL, "--password-stdin"], {
      ...commonOverrides,
      stdin: stdin as InputStream,
      env: { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath },
    });
    expect(loginRes.code).toBe(0);

    expect(fetchCounter.count).toBe(0);
    expect(spawnCalls).toBe(0);

    // self-update itself must skip the pre-command hook so only the command's own single fetch runs.
    const selfUpdateRes = await runWithCapture(["self-update", "--check", "--json"], {
      ...commonOverrides,
      env: { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath },
    });
    expect(selfUpdateRes.code).toBe(0);
    expect(fetchCounter.count).toBe(1);
    expect(spawnCalls).toBe(0);
  });

  it("keeps doctor --json stdout pure JSON while routing auto-update notices to stderr", async () => {
    const readOnlyDoctor = await runWithCapture(["doctor", "--json"], {
      env: { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath },
      platform: process.platform,
      autoUpdate: true,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        isWritable: () => false,
        fetchImpl: jsonFetch("0.2.0"),
      }),
    });

    expect(readOnlyDoctor.code).toBe(0);
    expect(readOnlyDoctor.stderr).toContain("evalctl: update available: 0.1.5 -> 0.2.0");
    expect(() => JSON.parse(readOnlyDoctor.stdout) as unknown).not.toThrow();
    expect(JSON.parse(readOnlyDoctor.stdout)).toMatchObject({ ok: true });

    // Also verify fallback-to-current execution after successful install + reexec error keeps stdout pure JSON.
    const reexecFallbackDoctor = await runWithCapture(["doctor", "--json"], {
      env: { PATH: TEST_PATH, EVALCTL_CONFIG: sandbox.configPath, EVALCTL_UPDATE_INTERVAL_MINUTES: "0" },
      platform: process.platform,
      autoUpdate: true,
      selfUpdate: makeSelfUpdateOverrides(fixture, {
        fetchImpl: jsonFetch("0.2.0"),
        spawnImpl: () => {
          writeFileSync(join(fixture.pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.2.0" }));
          const child = new MockSpawnChild();
          queueMicrotask(() => child.emit("close", 0, null));
          return child;
        },
        reexecImpl: async () => {
          throw new Error("spawn EACCES");
        },
      }),
    });

    expect(reexecFallbackDoctor.code).toBe(0);
    expect(reexecFallbackDoctor.stderr).toContain("evalctl: updating 0.1.5 -> 0.2.0 ...");
    expect(reexecFallbackDoctor.stderr).toContain("re-exec failed");
    expect(() => JSON.parse(reexecFallbackDoctor.stdout) as unknown).not.toThrow();
    expect(JSON.parse(reexecFallbackDoctor.stdout)).toMatchObject({ ok: true });
  });
});

describe("real npm --ignore-scripts supply-chain test", () => {
  it("installs a local tarball via real npm into a temp prefix without executing postinstall and updates the runnable bin", async () => {
    const sentinelPath = join(tempDir, "postinstall-sentinel.txt");
    const npmCacheDir = join(tempDir, "npm-cache");
    const installPrefix = join(tempDir, "real-prefix");
    mkdirSync(npmCacheDir, { recursive: true });
    mkdirSync(installPrefix, { recursive: true });
    mkdirSync(fixture.stateDir, { recursive: true });

    let pkgDir: string;
    let binEntry: string;
    if (posix) {
      pkgDir = join(installPrefix, "lib", "node_modules", "evalctl");
      binEntry = join(installPrefix, "bin", "evalctl");
      mkdirSync(join(installPrefix, "bin"), { recursive: true });
    } else {
      pkgDir = join(installPrefix, "node_modules", "evalctl");
      binEntry = join(installPrefix, "evalctl.cmd");
    }
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.1.5" }));
    writeFileSync(join(pkgDir, "dist", "index.js"), "#!/usr/bin/env node\nconsole.log('old');\n");
    if (posix) {
      chmodSync(join(pkgDir, "dist", "index.js"), 0o755);
      symlinkSync(join(pkgDir, "dist", "index.js"), binEntry);
    }

    const command = buildInstallCommand({
      location: {
        kind: "npm-global",
        prefix: installPrefix,
        packageDirectory: pkgDir,
        writable: true,
        detail: `npm global prefix ${installPrefix}`,
      },
      version: "0.2.0",
      registryUrl: "http://127.0.0.1:1", // replaced once registry starts
    });
    if (command === undefined) {
      // On Windows without bundled npm-cli.js next to node.exe, skip gracefully rather than failing.
      return;
    }

    const registry = await startTarballRegistry("0.2.0", sentinelPath);
    try {
      const realCmd = buildInstallCommand({
        location: {
          kind: "npm-global",
          prefix: installPrefix,
          packageDirectory: pkgDir,
          writable: true,
          detail: `npm global prefix ${installPrefix}`,
        },
        version: "0.2.0",
        registryUrl: registry.url,
      });
      expect(realCmd).toBeDefined();
      if (realCmd === undefined) {
        return;
      }

      const result = await runInstall(realCmd, {
        cwd: fixture.stateDir,
        env: {
          ...process.env,
          HOME: fixture.homeDir,
          USERPROFILE: fixture.homeDir,
          npm_config_cache: npmCacheDir,
        },
        timeoutMs: 30_000,
      });

      expect(result).toEqual({ ok: true });
      expect(existsSync(sentinelPath)).toBe(false);

      const installedManifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { version: string };
      expect(installedManifest.version).toBe("0.2.0");
      expect(existsSync(binEntry)).toBe(true);

      if (posix) {
        expect(lstatSync(binEntry).isSymbolicLink()).toBe(true);
        const output = execFileSync(binEntry, [], { encoding: "utf8" }).trim();
        expect(output).toBe("evalctl-installed-0.2.0");
      } else {
        const comSpec = process.env["ComSpec"] ?? "cmd.exe";
        const output = execFileSync(comSpec, ["/d", "/c", binEntry], { encoding: "utf8" }).trim();
        expect(output).toBe("evalctl-installed-0.2.0");
      }
    } finally {
      await registry.close();
    }
  }, 30_000);

  it("upgrades 0.1.6 -> 0.1.7 immediately against the same npm_config_cache even with Cache-Control: max-age=300", async () => {
    const sentinelPath = join(tempDir, "postinstall-sentinel-cache.txt");
    const npmCacheDir = join(tempDir, "npm-cache-prefer-online");
    const installPrefix = join(tempDir, "cache-prefix");
    mkdirSync(npmCacheDir, { recursive: true });
    mkdirSync(installPrefix, { recursive: true });
    mkdirSync(fixture.stateDir, { recursive: true });

    const pkgDir = posix
      ? join(installPrefix, "lib", "node_modules", "evalctl")
      : join(installPrefix, "node_modules", "evalctl");
    const binEntry = posix ? join(installPrefix, "bin", "evalctl") : join(installPrefix, "evalctl.cmd");
    if (posix) {
      mkdirSync(join(installPrefix, "bin"), { recursive: true });
    }
    mkdirSync(join(pkgDir, "dist"), { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.1.5" }));
    writeFileSync(join(pkgDir, "dist", "index.js"), "#!/usr/bin/env node\nconsole.log('old');\n");
    if (posix) {
      chmodSync(join(pkgDir, "dist", "index.js"), 0o755);
      symlinkSync(join(pkgDir, "dist", "index.js"), binEntry);
    }

    const probeCmd = buildInstallCommand({
      location: {
        kind: "npm-global",
        prefix: installPrefix,
        packageDirectory: pkgDir,
        writable: true,
        detail: `npm global prefix ${installPrefix}`,
      },
      version: "0.1.6",
      registryUrl: "http://127.0.0.1:1",
    });
    if (probeCmd === undefined) {
      return;
    }

    const registry = await startTarballRegistry("0.1.6", sentinelPath, {
      cacheControl: "public, max-age=300",
    });
    try {
      const location = {
        kind: "npm-global" as const,
        prefix: installPrefix,
        packageDirectory: pkgDir,
        writable: true,
        detail: `npm global prefix ${installPrefix}`,
      };
      const cmd016 = buildInstallCommand({ location, version: "0.1.6", registryUrl: registry.url });
      expect(cmd016).toBeDefined();
      if (cmd016 === undefined) {
        return;
      }

      const installEnv: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: fixture.homeDir,
        USERPROFILE: fixture.homeDir,
        npm_config_cache: npmCacheDir,
        npm_config_offline: "true",
        npm_config_prefer_offline: "true",
        npm_config_registry: "http://127.0.0.1:9",
      };

      const res016 = await runInstall(cmd016, {
        cwd: fixture.stateDir,
        env: installEnv,
        timeoutMs: 30_000,
      });
      expect(res016).toEqual({ ok: true });
      const hitsAfter016 = registry.stats.packumentHits;
      expect(hitsAfter016).toBeGreaterThanOrEqual(1);

      // Publish 0.1.7 seconds later while 0.1.6 packument is still fresh in _cacache (max-age=300).
      registry.publish("0.1.7");
      const cmd017 = buildInstallCommand({ location, version: "0.1.7", registryUrl: registry.url });
      expect(cmd017).toBeDefined();
      expect(cmd017?.args).toContain("--prefer-online");
      if (cmd017 === undefined) {
        return;
      }

      const res017 = await runInstall(cmd017, {
        cwd: fixture.stateDir,
        env: installEnv,
        timeoutMs: 30_000,
      });
      expect(res017).toEqual({ ok: true });
      expect(registry.stats.packumentHits).toBeGreaterThan(hitsAfter016);
      expect(existsSync(sentinelPath)).toBe(false);

      const installedManifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { version: string };
      expect(installedManifest.version).toBe("0.1.7");

      if (posix) {
        const output = execFileSync(binEntry, [], { encoding: "utf8" }).trim();
        expect(output).toBe("evalctl-installed-0.1.7");
      } else {
        const comSpec = process.env["ComSpec"] ?? "cmd.exe";
        const output = execFileSync(comSpec, ["/d", "/c", binEntry], { encoding: "utf8" }).trim();
        expect(output).toBe("evalctl-installed-0.1.7");
      }
    } finally {
      await registry.close();
    }
  }, 60_000);
});
