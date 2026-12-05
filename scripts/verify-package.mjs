#!/usr/bin/env node
/**
 * Release check for the npm package: builds it, packs it, and proves the tarball is what it should be before
 * anyone installs it.
 *
 *  - only package.json, README.md, LICENSE and compiled dist/ files are in the tarball;
 *  - the packed package.json has no runtime dependencies and no install-time scripts;
 *  - the tarball and its unpacked size stay under budget;
 *  - installing the tarball into an empty project (scripts disabled) pulls in nothing but the package itself,
 *    and its `evalctl` binary answers --version and --help.
 *
 * The SHA-512 of the tarball is printed so a published artifact can be compared against it. The tarball and the
 * scratch project live in a temporary directory that is always removed.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const ALLOWED_PATHS = [/^(?:LICENSE|README\.md|package\.json)$/, /^dist\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*(?:\.d\.ts|\.js)$/];
export const REQUIRED_PATHS = ["LICENSE", "README.md", "package.json", "dist/index.js"];
export const LIMITS = { packedBytes: 512 * 1024, unpackedBytes: 512 * 1024 };

const SMOKE_TIMEOUT_MS = 30_000;
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall"];
const isWindows = process.platform === "win32";

/** Problems with an `npm pack --json` entry: stray or missing files and blown size budgets. */
export function findPackProblems(pack, limits = LIMITS) {
  const problems = [];
  const present = new Set(pack.files.map((file) => file.path));
  for (const file of present) {
    if (!ALLOWED_PATHS.some((pattern) => pattern.test(file))) {
      problems.push(`unexpected file in the package: ${file}`);
    }
  }
  for (const file of REQUIRED_PATHS) {
    if (!present.has(file)) {
      problems.push(`missing from the package: ${file}`);
    }
  }
  if (pack.size > limits.packedBytes) {
    problems.push(`the packed tarball is ${pack.size} bytes, over the ${limits.packedBytes} byte budget`);
  }
  if (pack.unpackedSize > limits.unpackedBytes) {
    problems.push(`the unpacked package is ${pack.unpackedSize} bytes, over the ${limits.unpackedBytes} byte budget`);
  }
  return problems;
}

/** Problems with the manifest that ships inside the tarball. */
export function findManifestProblems(manifest) {
  const problems = [];
  if (manifest.dependencies !== undefined && Object.keys(manifest.dependencies).length > 0) {
    problems.push(`the package declares runtime dependencies: ${Object.keys(manifest.dependencies).join(", ")}`);
  }
  for (const name of INSTALL_SCRIPTS) {
    if (manifest.scripts?.[name] !== undefined) {
      problems.push(`the package runs a ${name} script on install`);
    }
  }
  if (manifest.bin?.evalctl !== "dist/index.js") {
    problems.push(`bin.evalctl must be dist/index.js, found ${JSON.stringify(manifest.bin?.evalctl)}`);
  }
  return problems;
}

/** `npm` runs through its `.cmd` shim on Windows, which needs a shell: quote what the shell would otherwise split or run. */
function npm(args, options = {}) {
  const quoted = isWindows ? args.map((arg) => (/[\s&()^|<>]/.test(arg) ? `"${arg}"` : arg)) : args;
  return execFileSync(isWindows ? "npm.cmd" : "npm", quoted, { encoding: "utf8", shell: isWindows, ...options });
}

function smokeEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !name.startsWith("EVALCTL_") && name !== "NODE_OPTIONS") {
      env[name] = value;
    }
  }
  return env;
}

function smokeTest(tarballPath, projectDir, version) {
  const problems = [];
  mkdirSync(projectDir);
  writeFileSync(join(projectDir, "package.json"), JSON.stringify({ name: "verify-package-scratch", private: true }));
  try {
    npm(["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-package-lock", tarballPath], { cwd: projectDir, stdio: "ignore" });
  } catch (error) {
    return [`installing the tarball failed: ${error instanceof Error ? error.message : String(error)}`];
  }

  const installed = readdirSync(join(projectDir, "node_modules")).filter((name) => !name.startsWith("."));
  if (installed.length !== 1 || installed[0] !== "evalctl") {
    problems.push(`installing the tarball pulled in more than the package itself: ${installed.join(", ")}`);
  }

  const bin = join(projectDir, "node_modules", ".bin", isWindows ? "evalctl.cmd" : "evalctl");
  const env = smokeEnv();
  const run = (args) => execFileSync(bin, args, { cwd: projectDir, env, encoding: "utf8", timeout: SMOKE_TIMEOUT_MS, shell: isWindows });
  try {
    const out = run(["--version"]);
    if (!out.includes(version)) {
      problems.push(`--version printed ${JSON.stringify(out.trim())}, which does not contain ${version}`);
    }
  } catch (error) {
    problems.push(`running evalctl --version failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    const out = run(["--help"]);
    if (!out.includes("Usage: evalctl") || !out.includes("login")) {
      problems.push("evalctl --help did not print the expected usage text");
    }
  } catch (error) {
    problems.push(`running evalctl --help failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  return problems;
}

function main() {
  const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
  const scratch = mkdtempSync(join(tmpdir(), "verify-package-"));
  try {
    npm(["run", "build"], { cwd: root, stdio: ["ignore", "inherit", "inherit"] });

    const [pack] = JSON.parse(npm(["pack", "--json", "--ignore-scripts", "--pack-destination", scratch], { cwd: root, stdio: ["ignore", "pipe", "inherit"] }));
    const tarballPath = join(scratch, pack.filename);
    const problems = findPackProblems(pack);

    const bytes = readFileSync(tarballPath);
    const sha512 = createHash("sha512").update(bytes);
    const sha512Hex = createHash("sha512").update(bytes).digest("hex");
    const integrity = `sha512-${sha512.digest("base64")}`;
    if (pack.integrity && pack.integrity !== integrity) {
      problems.push(`tarball integrity mismatch: npm reported ${pack.integrity}, computed ${integrity}`);
    }

    const unpacked = join(scratch, "unpacked");
    mkdirSync(unpacked);
    execFileSync("tar", ["-xzf", tarballPath, "-C", unpacked], { stdio: "ignore" });
    problems.push(...findManifestProblems(JSON.parse(readFileSync(join(unpacked, "package", "package.json"), "utf8"))));
    if (!isWindows && (statSync(join(unpacked, "package", "dist", "index.js")).mode & 0o111) === 0) {
      problems.push("dist/index.js is not executable in the tarball");
    }

    if (problems.length === 0) {
      problems.push(...smokeTest(tarballPath, join(scratch, "project"), pack.version));
    }
    if (problems.length > 0) {
      for (const problem of problems) {
        console.error(`verify-package: ${problem}`);
      }
      return 1;
    }
    console.log(
      `verify-package: ${pack.name}@${pack.version} ok (${pack.entryCount} files, ${pack.size} bytes packed, ${pack.unpackedSize} unpacked)`,
    );
    console.log(`verify-package: ${integrity}`);
    console.log(`verify-package: sha512 ${sha512Hex}`);
    return 0;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`verify-package: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    process.exitCode = 1;
  }
}
