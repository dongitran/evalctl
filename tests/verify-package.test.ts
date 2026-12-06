import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_PATHS,
  ALLOWED_POSTINSTALL_SCRIPT,
  LIMITS,
  REQUIRED_PATHS,
  findManifestProblems,
  findPackProblems,
  parseArguments,
} from "../scripts/verify-package.mjs";

const GOOD_FILES = [
  "LICENSE",
  "README.md",
  "package.json",
  "bin/postinstall.mjs",
  "skills/evalctl/SKILL.md",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/cli.js",
  "dist/commands/auth.js",
  "dist/commands/auth.d.ts",
];

const pack = (files: string[] = GOOD_FILES, extra: Record<string, number> = {}): { files: Array<{ path: string }>; size: number; unpackedSize: number } => ({
  files: files.map((path) => ({ path })),
  size: 20_000,
  unpackedSize: 80_000,
  ...extra,
});

describe("findPackProblems", () => {
  it("accepts a package of the compiled files, postinstall shim, bundled skill, manifest, readme and licence", () => {
    expect(findPackProblems(pack())).toEqual([]);
  });

  it("states the limits it enforces", () => {
    expect(LIMITS).toEqual({ packedBytes: 512 * 1024, unpackedBytes: 512 * 1024 });
    expect(REQUIRED_PATHS).toEqual([
      "LICENSE",
      "README.md",
      "package.json",
      "bin/postinstall.mjs",
      "skills/evalctl/SKILL.md",
      "dist/index.js",
    ]);
  });

  it.each([
    "src/cli.ts",
    "tests/cli.test.ts",
    "scripts/check-neutrality.mjs",
    ".env",
    ".npmrc",
    ".github/workflows/ci.yml",
    "package-lock.json",
    "tsconfig.json",
    "dist/index.js.map",
    "dist/data.json",
    "dist/.hidden.js",
    "dist/../escape.js",
    "dist/sub/.hidden/x.js",
    "dist/readme.txt",
    "CONTRIBUTING.md",
    "skills/evalctl/other.md",
    "skills/other/SKILL.md",
    "bin/other.mjs",
  ])("flags %s as something that should not ship", (path) => {
    expect(findPackProblems(pack([...GOOD_FILES, path]))).toEqual([`unexpected file in the package: ${path}`]);
  });

  it("allows nested compiled output and declaration files", () => {
    for (const path of ["dist/a/b/c.js", "dist/a-b/c_d.d.ts", "dist/x.test.js"]) {
      expect(ALLOWED_PATHS.some((pattern) => pattern.test(path))).toBe(true);
    }
  });

  it("names every required file that is missing", () => {
    const problems = findPackProblems(pack(["package.json", "dist/cli.js"]));
    expect(problems).toEqual([
      "missing from the package: LICENSE",
      "missing from the package: README.md",
      "missing from the package: bin/postinstall.mjs",
      "missing from the package: skills/evalctl/SKILL.md",
      "missing from the package: dist/index.js",
    ]);
  });

  it("holds the packed and the unpacked size to their budgets, allowing exactly the budget", () => {
    expect(findPackProblems(pack(GOOD_FILES, { size: LIMITS.packedBytes, unpackedSize: LIMITS.unpackedBytes }))).toEqual([]);
    expect(findPackProblems(pack(GOOD_FILES, { size: LIMITS.packedBytes + 1 }))).toEqual([
      `the packed tarball is ${LIMITS.packedBytes + 1} bytes, over the ${LIMITS.packedBytes} byte budget`,
    ]);
    expect(findPackProblems(pack(GOOD_FILES, { unpackedSize: LIMITS.unpackedBytes + 1 }))).toEqual([
      `the unpacked package is ${LIMITS.unpackedBytes + 1} bytes, over the ${LIMITS.unpackedBytes} byte budget`,
    ]);
  });

  it("takes other limits when asked", () => {
    expect(findPackProblems(pack(), { packedBytes: 10, unpackedBytes: 10 })).toHaveLength(2);
  });

  it("reports several problems together", () => {
    const problems = findPackProblems(pack(["src/x.ts", "package.json"], { size: LIMITS.packedBytes + 5 }));
    expect(problems).toHaveLength(7);
  });
});

describe("findManifestProblems", () => {
  const manifest = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    name: "evalctl",
    bin: { evalctl: "dist/index.js" },
    scripts: { build: "tsc", prepack: "npm run build" },
    ...extra,
  });

  it("accepts a manifest with no runtime dependencies and no install scripts", () => {
    expect(findManifestProblems(manifest())).toEqual([]);
    expect(findManifestProblems(manifest({ dependencies: {}, devDependencies: { typescript: "~5.9.0" } }))).toEqual([]);
  });

  it("flags runtime dependencies by name", () => {
    expect(findManifestProblems(manifest({ dependencies: { left: "1.0.0", right: "2.0.0" } }))).toEqual([
      "the package declares runtime dependencies: left, right",
    ]);
  });

  it.each(["preinstall", "install"])("flags a %s script", (name) => {
    expect(findManifestProblems(manifest({ scripts: { [name]: "node x.js" } }))).toEqual([`the package runs a ${name} script on install`]);
  });

  it("allows the exact bundled postinstall script and flags any other postinstall script", () => {
    expect(findManifestProblems(manifest({ scripts: { postinstall: ALLOWED_POSTINSTALL_SCRIPT } }))).toEqual([]);
    expect(findManifestProblems(manifest({ scripts: { postinstall: "node x.js" } }))).toEqual([
      'the package runs an unexpected postinstall script: "node x.js"',
    ]);
    expect(findManifestProblems(manifest({ scripts: { postinstall: "node bin/postinstall.mjs && evil" } }))).toEqual([
      'the package runs an unexpected postinstall script: "node bin/postinstall.mjs && evil"',
    ]);
    expect(findManifestProblems(manifest({ scripts: { postinstall: "node bin/postinstall.mjs " } }))).toEqual([
      'the package runs an unexpected postinstall script: "node bin/postinstall.mjs "',
    ]);
    expect(findManifestProblems(manifest({ scripts: { postinstall: "" } }))).toEqual([
      'the package runs an unexpected postinstall script: ""',
    ]);
  });

  it("allows scripts that run only when building or publishing", () => {
    expect(findManifestProblems(manifest({ scripts: { prepare: "x", prepack: "x", prepublishOnly: "x", test: "x" } }))).toEqual([]);
  });

  it("insists that bin.evalctl is the compiled entry point", () => {
    expect(findManifestProblems(manifest({ bin: { evalctl: "src/index.ts" } }))).toEqual(['bin.evalctl must be dist/index.js, found "src/index.ts"']);
    expect(findManifestProblems(manifest({ bin: undefined }))).toEqual(["bin.evalctl must be dist/index.js, found undefined"]);
    expect(findManifestProblems(manifest({ bin: "dist/index.js" }))).toHaveLength(1);
  });
});

describe("this package's own manifest", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as Record<string, unknown>;

  it("passes the manifest rules", () => {
    expect(findManifestProblems(manifest)).toEqual([]);
  });

  it("has no runtime dependencies at all", () => {
    expect(manifest).not.toHaveProperty("dependencies");
    expect(manifest).not.toHaveProperty("optionalDependencies");
    expect(manifest).not.toHaveProperty("peerDependencies");
    expect(manifest).not.toHaveProperty("bundledDependencies");
  });

  it("ships only the compiled output, postinstall shim, bundled skill, readme and licence", () => {
    expect(manifest["files"]).toEqual(["dist", "bin/postinstall.mjs", "skills/evalctl/SKILL.md", "README.md", "LICENSE"]);
    expect(manifest["type"]).toBe("module");
    expect(manifest["engines"]).toEqual({ node: ">=22" });
  });

  it("builds before it is packed, exposes the allowlisted postinstall hook, and runs the checks before publishing", () => {
    const scripts = manifest["scripts"] as Record<string, string>;
    expect(scripts["postinstall"]).toBe(ALLOWED_POSTINSTALL_SCRIPT);
    expect(scripts["prepack"]).toBe("npm run build");
    for (const step of ["typecheck", "lint", "neutrality", "test:ci"]) {
      expect(scripts["prepublishOnly"]).toContain(`npm run ${step}`);
    }
    expect(scripts["verify:package"]).toBe("node scripts/verify-package.mjs");
  });
});

describe("parseArguments", () => {
  it("defaults to full mode with no arguments", () => {
    expect(parseArguments([])).toEqual({ mode: "full" });
  });

  it("parses --out-dir and --smoke with resolved paths", () => {
    expect(parseArguments(["--out-dir", "dist-pack"])).toEqual({ mode: "pack", outDir: resolve("dist-pack") });
    expect(parseArguments(["--smoke", "evalctl-0.1.1.tgz"])).toEqual({ mode: "smoke", tarball: resolve("evalctl-0.1.1.tgz") });
  });

  it("rejects missing values, unknown flags, and combined modes", () => {
    expect(() => parseArguments(["--out-dir"])).toThrow("--out-dir needs a directory");
    expect(() => parseArguments(["--smoke", "--out-dir"])).toThrow("--smoke needs a tarball");
    expect(() => parseArguments(["--unknown"])).toThrow("unknown argument: --unknown");
    expect(() => parseArguments(["--out-dir", "a", "--smoke", "b.tgz"])).toThrow("use either --out-dir or --smoke, not both");
  });
});
