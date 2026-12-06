import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  detectInstallLocation,
  findPackageManifest,
  isUpgradableKind,
  PACKAGE_NAME,
  readPackageManifest,
  UPGRADABLE_KINDS,
  type InstallKind,
  type PackageManifest,
} from "../../src/self-update/install-location.js";

const posix = process.platform !== "win32";
const FAKE_BUILT_MODULE = "/opt/evalctl-runtime/dist/self-update/install-location.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "evalctl-loc-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("install-location exports and upgradable kinds", () => {
  it("exposes PACKAGE_NAME and the upgradable install kinds", () => {
    expect(PACKAGE_NAME).toBe("evalctl");
    expect([...UPGRADABLE_KINDS].sort()).toEqual(["bun-global", "npm-global", "pnpm-global", "volta", "yarn-global"]);
    const upgradable: InstallKind[] = ["npm-global", "pnpm-global", "yarn-global", "bun-global", "volta"];
    const nonUpgradable: InstallKind[] = ["npx", "local", "unknown"];
    for (const kind of upgradable) {
      expect(isUpgradableKind(kind)).toBe(true);
    }
    for (const kind of nonUpgradable) {
      expect(isUpgradableKind(kind)).toBe(false);
    }
  });
});

describe("readPackageManifest", () => {
  it("reads a valid package.json and ignores extra fields", () => {
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.1.5", private: false }));
    expect(readPackageManifest(dir)).toEqual({ name: "evalctl", version: "0.1.5" });
  });

  it("returns undefined for missing, malformed, incomplete, or oversized package.json", () => {
    expect(readPackageManifest(dir)).toBeUndefined();

    writeFileSync(join(dir, "package.json"), "{bad json");
    expect(readPackageManifest(dir)).toBeUndefined();

    writeFileSync(join(dir, "package.json"), JSON.stringify(["evalctl", "0.1.5"]));
    expect(readPackageManifest(dir)).toBeUndefined();

    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "evalctl", version: "  " }));
    expect(readPackageManifest(dir)).toBeUndefined();

    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "", version: "0.1.5" }));
    expect(readPackageManifest(dir)).toBeUndefined();

    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "evalctl", version: 123 }));
    expect(readPackageManifest(dir)).toBeUndefined();

    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.1.5", pad: "x".repeat(70 * 1024) }));
    expect(readPackageManifest(dir)).toBeUndefined();
  });

  it("returns undefined when package.json is a directory or invalid UTF-8", () => {
    const sub = join(dir, "as-dir");
    mkdirSync(join(sub, "package.json"), { recursive: true });
    expect(readPackageManifest(sub)).toBeUndefined();

    const badUtf8 = join(dir, "bad-utf8");
    mkdirSync(badUtf8);
    writeFileSync(join(badUtf8, "package.json"), Buffer.from([0xff, 0xfe, 0x00, 0x01]));
    expect(readPackageManifest(badUtf8)).toBeUndefined();
  });

  it.skipIf(!posix)("refuses symlinked package.json", () => {
    const target = join(dir, "real.json");
    writeFileSync(target, JSON.stringify({ name: "evalctl", version: "0.1.5" }));
    const linkedDir = join(dir, "linked");
    mkdirSync(linkedDir);
    symlinkSync(target, join(linkedDir, "package.json"));
    expect(readPackageManifest(linkedDir)).toBeUndefined();
  });

  it.skipIf(!posix)("refuses a FIFO named package.json without blocking", () => {
    const fifoDir = join(dir, "fifo");
    mkdirSync(fifoDir);
    try {
      execFileSync("mkfifo", [join(fifoDir, "package.json")], { stdio: "ignore" });
    } catch {
      return;
    }
    expect(readPackageManifest(fifoDir)).toBeUndefined();
  });
});

describe("findPackageManifest", () => {
  it("walks up at most 6 parent levels and checks package name", () => {
    const manifests = new Map<string, PackageManifest>([
      ["/opt/pkg", { name: "evalctl", version: "0.1.5" }],
      ["/opt/pkg/a/b", { name: "other-pkg", version: "1.0.0" }],
    ]);
    const reader = (d: string): PackageManifest | undefined => manifests.get(d);

    expect(findPackageManifest("/opt/pkg", "evalctl", reader)).toEqual({
      directory: "/opt/pkg",
      manifest: { name: "evalctl", version: "0.1.5" },
    });
    expect(findPackageManifest("/opt/pkg/a/b/c/d/e/f", "evalctl", reader)).toEqual({
      directory: "/opt/pkg",
      manifest: { name: "evalctl", version: "0.1.5" },
    });
    // 7 parent levels up exceeds the 6-parent limit
    expect(findPackageManifest("/opt/pkg/a/b/c/d/e/f/g", "evalctl", reader)).toBeUndefined();
    expect(findPackageManifest("/nope/x", "evalctl", reader)).toBeUndefined();
  });

  it("handles Windows backslash and drive-letter paths directly", () => {
    const winPkg = "D:\\Tools\\npm\\node_modules\\evalctl";
    const reader = (d: string): PackageManifest | undefined =>
      d === winPkg ? { name: "evalctl", version: "0.1.6" } : undefined;

    expect(findPackageManifest(`${winPkg}\\dist`, "evalctl", reader)).toEqual({
      directory: winPkg,
      manifest: { name: "evalctl", version: "0.1.6" },
    });
    expect(findPackageManifest("D:\\Other\\dir", "evalctl", reader)).toBeUndefined();
  });
});

describe("detectInstallLocation", () => {
  it("always classifies running from source checkout as local when modulePath is omitted or ends in .ts", () => {
    expect(detectInstallLocation({ binPath: "/usr/local/bin/evalctl" })).toEqual({
      kind: "local",
      writable: false,
      detail: "running from source checkout",
    });

    expect(
      detectInstallLocation({
        binPath: "D:\\AppData\\Roaming\\npm\\evalctl.cmd",
        platform: "win32",
        modulePath: "D:\\repo\\src\\self-update\\install-location.ts",
      }),
    ).toEqual({
      kind: "local",
      writable: false,
      detail: "running from source checkout",
    });

    expect(
      detectInstallLocation({
        binPath: "/usr/local/bin/evalctl",
        modulePath: "/srv/repo/src/self-update/install-location.js",
      }),
    ).toEqual({
      kind: "local",
      writable: false,
      detail: "running from source checkout",
    });
  });

  it("returns unknown when binPath is empty, realpath throws, or manifest is missing", () => {
    expect(detectInstallLocation({ binPath: "   ", modulePath: FAKE_BUILT_MODULE })).toEqual({
      kind: "unknown",
      writable: false,
      detail: "binary path is unavailable",
    });

    const brokenRealpath = detectInstallLocation({
      binPath: "/missing/bin/evalctl",
      modulePath: FAKE_BUILT_MODULE,
      realpath: () => {
        throw new Error("ENOENT");
      },
    });
    expect(brokenRealpath.kind).toBe("unknown");
    expect(brokenRealpath.writable).toBe(false);

    const noManifest = detectInstallLocation({
      binPath: "/usr/local/bin/evalctl",
      modulePath: FAKE_BUILT_MODULE,
      realpath: () => "/usr/local/lib/node_modules/evalctl/dist/index.js",
      readManifest: () => undefined,
    });
    expect(noManifest.kind).toBe("unknown");
    expect(noManifest.writable).toBe(false);
  });

  it.each([
    ["npm _npx cache", "/tmp/npm-cache/_npx/abc123/node_modules/evalctl/dist/index.js"],
    ["npx nested inside volta", "/opt/dev/.volta/tools/image/packages/npm/_npx/abc123/node_modules/evalctl/dist/index.js"],
    ["yarn dlx", "/tmp/xfs-42/dlx-abc123/node_modules/evalctl/dist/index.js"],
    ["pnpm dlx", "/opt/share/pnpm/dlx/hash99/1/node_modules/evalctl/dist/index.js"],
    ["pnpm cache dlx", "/opt/state/.cache/pnpm/dlx/hash99/1/node_modules/evalctl/dist/index.js"],
    ["bunx", "/tmp/bunx-1000-evalctl/node_modules/evalctl/dist/index.js"],
  ])("classifies ephemeral runner %s as npx (non-writable)", (_label, binResolved) => {
    const pkgDir = binResolved.replace("/dist/index.js", "");
    const res = detectInstallLocation({
      binPath: binResolved,
      platform: "linux",
      modulePath: FAKE_BUILT_MODULE,
      realpath: (p) => p,
      readManifest: (d) => (d === pkgDir ? { name: "evalctl", version: "0.1.5" } : undefined),
      isWritable: () => true,
    });
    expect(res.kind).toBe("npx");
    expect(res.writable).toBe(false);
    expect(res.packageDirectory).toBe(pkgDir);
  });

  it("classifies volta, bun-global, yarn-global, and pnpm-global on POSIX and win32", () => {
    const cases: Array<{
      name: string;
      platform: NodeJS.Platform;
      resolved: string;
      pkgDir: string;
      expected: InstallKind;
      env?: NodeJS.ProcessEnv;
    }> = [
      {
        name: "volta POSIX",
        platform: "linux",
        resolved: "/opt/dev/.volta/tools/image/packages/evalctl/lib/node_modules/evalctl/dist/index.js",
        pkgDir: "/opt/dev/.volta/tools/image/packages/evalctl/lib/node_modules/evalctl",
        expected: "volta",
      },
      {
        name: "volta win32 case-insensitive",
        platform: "win32",
        resolved: "D:\\AppData\\Local\\Volta\\tools\\image\\packages\\evalctl\\node_modules\\evalctl\\dist\\index.js",
        pkgDir: "D:\\AppData\\Local\\Volta\\tools\\image\\packages\\evalctl\\node_modules\\evalctl",
        expected: "volta",
      },
      {
        name: "bun-global POSIX",
        platform: "darwin",
        resolved: "/opt/dev/.bun/install/global/node_modules/evalctl/dist/index.js",
        pkgDir: "/opt/dev/.bun/install/global/node_modules/evalctl",
        expected: "bun-global",
      },
      {
        name: "yarn-global .config",
        platform: "linux",
        resolved: "/opt/dev/.config/yarn/global/node_modules/evalctl/dist/index.js",
        pkgDir: "/opt/dev/.config/yarn/global/node_modules/evalctl",
        expected: "yarn-global",
      },
      {
        name: "yarn-global /yarn/global/node_modules/",
        platform: "linux",
        resolved: "/usr/local/share/yarn/global/node_modules/evalctl/dist/index.js",
        pkgDir: "/usr/local/share/yarn/global/node_modules/evalctl",
        expected: "yarn-global",
      },
      {
        name: "yarn-global win32",
        platform: "win32",
        resolved: "D:\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\evalctl\\dist\\index.js",
        pkgDir: "D:\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\evalctl",
        expected: "yarn-global",
      },
      {
        name: "pnpm-global default",
        platform: "linux",
        resolved: "/opt/dev/.local/share/pnpm/global/5/node_modules/evalctl/dist/index.js",
        pkgDir: "/opt/dev/.local/share/pnpm/global/5/node_modules/evalctl",
        expected: "pnpm-global",
      },
      {
        name: "pnpm-global custom PNPM_HOME with trailing slashes",
        platform: "linux",
        resolved: "/srv/custom-pnpm/global/5/node_modules/evalctl/dist/index.js",
        pkgDir: "/srv/custom-pnpm/global/5/node_modules/evalctl",
        expected: "pnpm-global",
        env: { PNPM_HOME: "/srv/custom-pnpm///" },
      },
      {
        name: "pnpm-global win32 PNPM_HOME",
        platform: "win32",
        resolved: "D:\\Tools\\PnpmHome\\global\\5\\node_modules\\evalctl\\dist\\index.js",
        pkgDir: "D:\\Tools\\PnpmHome\\global\\5\\node_modules\\evalctl",
        expected: "pnpm-global",
        env: { PNPM_HOME: "d:\\tools\\pnpmhome\\\\" },
      },
      {
        name: "pnpm-global win32 lowercase pnpm_home",
        platform: "win32",
        resolved: "D:\\Tools\\PnpmHome\\global\\5\\node_modules\\evalctl\\dist\\index.js",
        pkgDir: "D:\\Tools\\PnpmHome\\global\\5\\node_modules\\evalctl",
        expected: "pnpm-global",
        env: { pnpm_home: "d:\\tools\\pnpmhome\\\\" },
      },
    ];

    for (const c of cases) {
      const checked: string[] = [];
      const res = detectInstallLocation({
        binPath: c.resolved,
        platform: c.platform,
        env: c.env ?? {},
        modulePath: FAKE_BUILT_MODULE,
        realpath: (p) => p,
        readManifest: (d) => (d === c.pkgDir ? { name: "evalctl", version: "0.1.5" } : undefined),
        isWritable: (p) => {
          checked.push(p);
          return true;
        },
      });
      expect(res.kind, c.name).toBe(c.expected);
      expect(res.prefix, c.name).toBeUndefined();
      expect(res.packageDirectory, c.name).toBe(c.pkgDir);
      expect(res.writable, c.name).toBe(true);
      expect(checked.length, c.name).toBe(2);
    }
  });

  it("classifies dev checkout and npm link as local", () => {
    const res = detectInstallLocation({
      binPath: "/usr/local/bin/evalctl",
      platform: "linux",
      env: { PNPM_HOME: "/" },
      modulePath: FAKE_BUILT_MODULE,
      realpath: () => "/srv/repos/evalctl/dist/index.js",
      readManifest: (d) => (d === "/srv/repos/evalctl" ? { name: "evalctl", version: "0.1.5" } : undefined),
      isWritable: () => true,
    });
    expect(res.kind).toBe("local");
    expect(res.writable).toBe(false);
    expect(res.packageDirectory).toBe("/srv/repos/evalctl");
  });

  it("classifies POSIX npm-global and checks writability of packageDir, node_modules, and prefix/bin", () => {
    const pkgDir = "/usr/local/lib/node_modules/evalctl";
    const baseOpts = {
      binPath: "/usr/local/bin/evalctl",
      platform: "linux" as const,
      env: {},
      modulePath: FAKE_BUILT_MODULE,
      realpath: () => `${pkgDir}/dist/index.js`,
      readManifest: (d: string) => (d === pkgDir ? { name: "evalctl", version: "0.1.5" } : undefined),
      exists: (p: string) => p === "/usr/local/bin/evalctl",
    };

    const ok = detectInstallLocation({ ...baseOpts, isWritable: () => true });
    expect(ok).toMatchObject({ kind: "npm-global", packageDirectory: pkgDir, prefix: "/usr/local", writable: true });

    for (const denied of [pkgDir, "/usr/local/lib/node_modules", "/usr/local/bin"]) {
      const ro = detectInstallLocation({ ...baseOpts, isWritable: (p) => p !== denied });
      expect(ro.kind).toBe("npm-global");
      expect(ro.writable).toBe(false);
    }

    // Missing bin/evalctl -> local
    const missingBin = detectInstallLocation({ ...baseOpts, exists: () => false, isWritable: () => true });
    expect(missingBin.kind).toBe("local");
    expect(missingBin.writable).toBe(false);

    // Local project with package.json inside a folder named lib -> local
    const smokeLocal = detectInstallLocation({
      ...baseOpts,
      exists: (p) => p === "/usr/local/bin/evalctl" || p === "/usr/local/lib/package.json",
      isWritable: () => true,
    });
    expect(smokeLocal.kind).toBe("local");
    expect(smokeLocal.writable).toBe(false);

    // Nested under node_modules/sub/evalctl (dirname is not node_modules) -> local
    const nonDirectNm = detectInstallLocation({
      binPath: "/usr/local/bin/evalctl",
      platform: "linux",
      env: {},
      modulePath: FAKE_BUILT_MODULE,
      realpath: () => "/usr/local/lib/node_modules/wrapper/evalctl/dist/index.js",
      readManifest: (d) => (d === "/usr/local/lib/node_modules/wrapper/evalctl" ? { name: "evalctl", version: "0.1.5" } : undefined),
      exists: () => true,
      isWritable: () => true,
    });
    expect(nonDirectNm.kind).toBe("local");
  });

  it("classifies win32 npm-global via npm dir or evalctl.cmd, and rejects local projects", () => {
    const npmPkg = "D:\\AppData\\Roaming\\npm\\node_modules\\evalctl";
    const npmRes = detectInstallLocation({
      binPath: "D:\\AppData\\Roaming\\npm\\evalctl.cmd",
      platform: "win32",
      env: {},
      modulePath: FAKE_BUILT_MODULE,
      realpath: () => `${npmPkg}\\dist\\index.js`,
      readManifest: (d) => (d === npmPkg ? { name: "evalctl", version: "0.1.5" } : undefined),
      exists: () => false,
      isWritable: (p) => p === npmPkg || p === "D:\\AppData\\Roaming\\npm\\node_modules" || p === "D:\\AppData\\Roaming\\npm",
    });
    expect(npmRes).toMatchObject({
      kind: "npm-global",
      packageDirectory: npmPkg,
      prefix: "D:\\AppData\\Roaming\\npm",
      writable: true,
    });

    // Custom Windows npm prefix with evalctl.cmd
    const customPkg = "D:\\Tools\\NodePrefix\\node_modules\\evalctl";
    const customRes = detectInstallLocation({
      binPath: "D:\\Tools\\NodePrefix\\evalctl.cmd",
      platform: "win32",
      env: {},
      modulePath: FAKE_BUILT_MODULE,
      realpath: () => `${customPkg}\\dist\\index.js`,
      readManifest: (d) => (d === customPkg ? { name: "evalctl", version: "0.1.5" } : undefined),
      exists: (p) => p === "D:\\Tools\\NodePrefix\\evalctl.cmd",
      isWritable: (p) => p !== "D:\\Tools\\NodePrefix",
    });
    expect(customRes).toMatchObject({
      kind: "npm-global",
      packageDirectory: customPkg,
      prefix: "D:\\Tools\\NodePrefix",
      writable: false,
    });

    // Windows local project with package.json or without evalctl.cmd
    const localWin = detectInstallLocation({
      binPath: "D:\\Work\\app\\node_modules\\evalctl\\dist\\index.js",
      platform: "win32",
      env: {},
      modulePath: FAKE_BUILT_MODULE,
      realpath: (p) => p,
      readManifest: (d) => (d === "D:\\Work\\app\\node_modules\\evalctl" ? { name: "evalctl", version: "0.1.5" } : undefined),
      exists: (p) => p === "D:\\Work\\app\\package.json",
      isWritable: () => true,
    });
    expect(localWin.kind).toBe("local");
    expect(localWin.writable).toBe(false);

    const noCmdWin = detectInstallLocation({
      binPath: "D:\\Work\\app\\node_modules\\evalctl\\dist\\index.js",
      platform: "win32",
      env: {},
      modulePath: FAKE_BUILT_MODULE,
      realpath: (p) => p,
      readManifest: (d) => (d === "D:\\Work\\app\\node_modules\\evalctl" ? { name: "evalctl", version: "0.1.5" } : undefined),
      exists: () => false,
      isWritable: () => true,
    });
    expect(noCmdWin.kind).toBe("local");
  });

  it.skipIf(!posix)("uses default filesystem callbacks on a real POSIX directory layout", () => {
    const prefix = join(dir, "prefix");
    const pkgDir = join(prefix, "lib", "node_modules", "evalctl");
    const distDir = join(pkgDir, "dist");
    const binDir = join(prefix, "bin");
    mkdirSync(distDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "evalctl", version: "0.1.5" }));
    const entry = join(distDir, "index.js");
    writeFileSync(entry, "#!/usr/bin/env node\n");
    const binLink = join(binDir, "evalctl");
    symlinkSync(entry, binLink);

    const writableLoc = detectInstallLocation({
      binPath: binLink,
      modulePath: FAKE_BUILT_MODULE,
      env: {},
    });
    expect(writableLoc).toMatchObject({
      kind: "npm-global",
      packageDirectory: pkgDir,
      prefix,
      writable: true,
    });

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      chmodSync(binDir, 0o555);
      try {
        const readOnlyLoc = detectInstallLocation({
          binPath: binLink,
          modulePath: FAKE_BUILT_MODULE,
          env: {},
        });
        expect(readOnlyLoc.kind).toBe("npm-global");
        expect(readOnlyLoc.writable).toBe(false);
      } finally {
        chmodSync(binDir, 0o755);
      }
    }
  });
});
