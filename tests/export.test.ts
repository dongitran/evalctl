import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startFakeServer, type FakeServer } from "./helpers/fake-server.js";
import { run, Sandbox, signIn } from "./helpers/run-cli.js";

let fake: FakeServer;
let sandbox: Sandbox;
beforeEach(async () => {
  fake = await startFakeServer();
  sandbox = new Sandbox();
  await signIn(fake, sandbox);
  fake.requests.length = 0;
});
afterEach(async () => {
  await fake.close();
  sandbox.cleanup();
});

it("exports exact YAML to stdout by default and supports JSON", async () => {
  const result = await run(["export"], sandbox);
  expect(result.code).toBe(0);
  expect(result.stdout).toBe("- id: beta\n  title: Beta\n  family: qa\n");
  expect(fake.lastRequest("GET", "/api/scenarios/export")?.query).toEqual({ origin: "server", status: "active" });
  const json = await run(["export", "-o", "-", "--json"], sandbox);
  expect(json.code).toBe(0);
  expect(JSON.parse(json.stdout)).toMatchObject({ count: 1, ids: ["beta"], yaml: result.stdout, scenarios: [{ id: "beta" }] });
});

it("sends origin, status and ordered unique IDs and previews or writes to -o", async () => {
  expect((await run(["archive", "beta", "--yes"], sandbox)).code).toBe(0);
  const path = join(sandbox.dir, "example", "scenarios.yaml");
  const args = ["export", "--origin", "all", "--status", "all", "--ids", "beta, alpha", "--ids", "beta", "-o", path, "--json"];
  const preview = await run([...args, "--dry-run"], sandbox);
  expect(preview.code).toBe(0);
  expect(JSON.parse(preview.stdout)).toMatchObject({ dry_run: true, count: 2, ids: ["beta", "alpha"], out: path });
  expect(existsSync(path)).toBe(false);
  expect(fake.lastRequest("GET", "/api/scenarios/export")?.query).toEqual({ origin: "all", status: "all", ids: "beta,alpha" });
  const exported = await run(args, sandbox);
  expect(exported.code).toBe(0);
  expect(JSON.parse(exported.stdout)).toEqual({ ok: true, count: 2, ids: ["beta", "alpha"], out: path });
  const yaml = readFileSync(path, "utf8");
  expect(yaml.startsWith("- id: beta")).toBe(true);
  expect(yaml).toContain("- id: alpha");
  expect((await run(["export", "--status", "active"], sandbox)).stdout).toBe("[]\n");
  expect((await run(["export", "--status", "archived", "--origin", "server"], sandbox)).stdout).toContain("- id: beta");
});

it.runIf(process.platform !== "win32")("refuses a symbolic link as the output file", async () => {
  const real = join(sandbox.dir, "alpha.yaml");
  writeFileSync(real, "id: alpha\n");
  const link = join(sandbox.dir, "example.yaml");
  symlinkSync(real, link);
  const result = await run(["export", "-o", link], sandbox);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("symbolic link");
  expect(fake.requests).toHaveLength(0);
  expect(readFileSync(real, "utf8")).toBe("id: alpha\n");
});

it.runIf(process.platform !== "win32")("exports from a working directory reached through a symbolic link, but not through one below it", async () => {
  const real = join(sandbox.dir, "real");
  mkdirSync(real);
  const workspace = join(sandbox.dir, "workspace");
  symlinkSync(real, workspace);
  const ok = await run(["export", "-o", "out.yaml"], sandbox, { cwd: workspace });
  expect(ok.code).toBe(0);
  expect(readFileSync(join(real, "out.yaml"), "utf8")).toContain("- id: beta");

  const victim = join(sandbox.dir, "victim");
  mkdirSync(victim);
  symlinkSync(victim, join(real, "below"));
  const refused = await run(["export", "-o", "below/out.yaml"], sandbox, { cwd: workspace });
  expect(refused.code).toBe(2);
  expect(refused.stderr).toContain("symbolic link");
  expect(existsSync(join(victim, "out.yaml"))).toBe(false);
});

it("refuses an output path that ends in a separator, before asking the server", async () => {
  for (const out of ["dir/", "dir\\", "./", "sub/dir/"]) {
    const result = await run(["export", "-o", out], sandbox);
    expect(result.code, out).toBe(2);
    expect(result.stderr, out).toContain("Invalid output file path");
  }
  expect(fake.requests).toHaveLength(0);
});

it("replaces an existing regular file in one step, leaving no temporary file behind", async () => {
  const path = join(sandbox.dir, "out.yaml");
  writeFileSync(path, "old\n");
  const result = await run(["export", "-o", path], sandbox);
  expect(result.code).toBe(0);
  expect(result.stdout).toBe(`Exported 1 scenario(s) to ${path}.\n`);
  expect(readFileSync(path, "utf8")).toContain("- id: beta");
  expect(readdirSync(sandbox.dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

it("prints a human summary for --dry-run -o and fails when exported YAML is missing", async () => {
  const path = join(sandbox.dir, "dry.yaml");
  const dry = await run(["export", "-o", path, "--dry-run"], sandbox);
  expect(dry.code).toBe(0);
  expect(dry.stdout).toBe(`Dry run: would export 1 scenario(s) to ${path}.\n`);
  expect(existsSync(path)).toBe(false);

  fake.state.scripted.set("GET /api/scenarios/export", { status: 200, body: { count: 1, ids: ["beta"] } });
  const missing = await run(["export"], sandbox);
  expect(missing.code).toBe(1);
  expect(missing.stderr).toContain("missing the exported YAML");
});

it("rejects empty or invalid --ids values before calling the server", async () => {
  for (const bad of ["", " , ", "Bad_ID", "meta"]) {
    const result = await run(["export", "--ids", bad], sandbox);
    expect(result.code, bad).toBe(2);
  }
  expect(fake.requests).toHaveLength(0);
});
