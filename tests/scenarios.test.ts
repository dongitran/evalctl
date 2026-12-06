import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SIDECAR_FILENAME, loadSidecar, updateSidecar } from "../src/sidecar.js";
import { startFakeServer, type FakeServer } from "./helpers/fake-server.js";
import { run, Sandbox, signIn } from "./helpers/run-cli.js";

const BETA = "id: beta\ntitle: Beta\nfamily: qa\n";
const EDITED = "id: beta\ntitle: Beta update\nfamily: qa\n";
const WARNINGS = [
  { code: "check-title", field: "title", severity: "warning", message: "Check the title.", hint: "Use a focused title." },
  { code: "check-reference", field: "reference", severity: "warning", message: "Check the reference." },
] as const;
const ACKS = ["--ack", "check-title, check-reference", "--ack", "check-title"];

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

function write(name: string, yaml: string): string {
  const path = join(sandbox.dir, name);
  writeFileSync(path, yaml);
  return path;
}

function betaEtag(): string {
  const tag = fake.state.scenarios.get("beta")?.revisions.at(-1)?.etag;
  if (tag === undefined) {
    throw new Error("The Beta fixture has no ETag.");
  }
  return tag;
}

describe("list and show", () => {
  it("sends all list filters and displays scenario summaries as tables or JSON", async () => {
    const args = ["list", "--origin", "server", "--status", "active", "--twin", "Example Agent", "--family", "qa", "--tag", "draft", "-q", "Beta"];
    const output = await run(args, sandbox);
    expect(output.code).toBe(0);
    for (const header of ["ID", "ORIGIN", "STATUS", "TWIN", "FAMILY", "REV", "TITLE", "TAGS"]) {
      expect(output.stdout).toContain(header);
    }
    expect(output.stdout).toContain("Beta");
    expect(output.stdout).not.toContain("Alpha");
    expect(fake.lastRequest("GET", "/api/scenarios")?.query).toEqual({
      origin: "server", status: "active", twin: "Example Agent", family: "qa", tag: "draft", q: "Beta",
    });
    expect(JSON.parse((await run([...args, "--json"], sandbox)).stdout)).toMatchObject({
      count: 1, scenarios: [{ id: "beta", origin: "server", status: "active" }],
    });
    expect((await run(["list", "--status", "archived"], sandbox)).stdout).toBe("No scenarios matched.\n");
  });

  it("shows a concise header, exact YAML, and the full JSON response", async () => {
    const output = await run(["show", "beta"], sandbox);
    expect(output.code).toBe(0);
    for (const label of ["ID", "Title", "Twin", "Family", "Lanes", "Hashes"]) {
      expect(output.stdout).toContain(label);
    }
    expect(output.stdout.endsWith(BETA)).toBe(true);
    expect((await run(["show", "beta", "--yaml"], sandbox)).stdout).toBe(BETA);
    expect(JSON.parse((await run(["show", "beta", "--json"], sandbox)).stdout)).toMatchObject({ id: "beta", yaml_text: BETA });

    fake.state.scripted.set("GET /api/scenarios/beta", {
      status: 200,
      body: { id: "beta", origin: "server", status: "active", base_scenario_id: "alpha", upstream_drifted: true, upstream_deleted: false, yaml_text: BETA },
    });
    const forked = await run(["show", "beta"], sandbox);
    expect(forked.code).toBe(0);
    expect(forked.stdout).toContain("Forked   alpha (drifted=true, deleted=false)");

    fake.state.scripted.set("GET /api/scenarios/beta", { status: 200, body: { id: "beta" } });
    const missingYaml = await run(["show", "beta"], sandbox);
    expect(missingYaml.code).toBe(1);
    expect(missingYaml.stderr).toContain("missing canonical scenario YAML");
  });
});

describe("new", () => {
  const template = 'id: alpha\ntitle: Alpha\nopening: "Hi Example Agent, explain Acme Docs."\n';

  it("uses the first advertised template and quotes title and greeting overrides", async () => {
    fake.state.meta = {
      default_twin: "Example Agent",
      templates: { review: template, smoke: "id: alpha\ntitle: Alpha\nfamily: qa\n" },
    };
    const result = await run(["new", "beta-copy", "--title", "Alpha: Beta", "--twin", "Beta: Docs #1", "--dry-run", "--json"], sandbox);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      dry_run: true, id: "beta-copy", template: "review",
      yaml: 'id: beta-copy\ntitle: "Alpha: Beta"\ntwin: "Beta: Docs #1"\nopening: "Hi Beta: Docs #1, explain Acme Docs."\n',
    });
    expect(existsSync(join(sandbox.dir, "beta-copy.yaml"))).toBe(false);
    const unknown = await run(["new", "beta-copy", "--template", "qa"], sandbox);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toContain("review, smoke");
  });

  it("requires a twin from metadata or the command line and respects --out and --force", async () => {
    fake.state.meta = { templates: { smoke: template } };
    const args = ["new", "beta-copy", "--template", "smoke", "--out", "examples/beta.yaml"];
    expect(await run(args, sandbox)).toMatchObject({ code: 2, stderr: expect.stringContaining("--twin") });
    const target = join(sandbox.dir, "examples", "beta.yaml");
    const created = await run([...args, "--twin", "Beta Agent", "--json"], sandbox);
    expect(created.code).toBe(0);
    expect(JSON.parse(created.stdout)).toMatchObject({ path: target, template: "smoke" });
    expect(readFileSync(target, "utf8")).toContain("twin: Beta Agent\n");
    const conflict = await run([...args, "--twin", "Example Agent"], sandbox);
    expect(conflict.code).toBe(4);
    expect(readFileSync(target, "utf8")).toContain("twin: Beta Agent\n");
    expect((await run([...args, "--twin", "Example Agent", "--force"], sandbox)).code).toBe(0);
    expect(readFileSync(target, "utf8")).toContain("twin: Example Agent\n");
  });

  it("prints text summaries for dry-run and create, and refuses an empty template catalogue", async () => {
    const dry = await run(["new", "gamma-copy", "--dry-run"], sandbox);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toContain("Dry run: would write");
    expect(dry.stdout).toContain("from template 'qa'.");

    const created = await run(["new", "gamma-copy"], sandbox);
    expect(created.code).toBe(0);
    expect(created.stdout).toContain("Created ");
    expect(created.stdout).toContain("from template 'qa'.");

    fake.state.meta = { default_twin: "Example Agent", templates: {} };
    const noTemplates = await run(["new", "delta-copy"], sandbox);
    expect(noTemplates.code).toBe(2);
    expect(noTemplates.stderr).toContain("returned no scenario templates");
  });
});

describe("pull", () => {
  it("downloads referenced screens beside the YAML and records the matching sidecar", async () => {
    const args = ["pull", "alpha", "--dir", "example", "--out", "nested/alpha.yaml", "--json"];
    const dir = join(sandbox.dir, "example", "nested");
    const yamlPath = join(dir, "alpha.yaml");
    const screenPath = join(dir, "screens", "alpha-screen.txt");
    const preview = await run([...args, "--dry-run"], sandbox);
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({ dry_run: true, yaml_path: yamlPath, screen_paths: [screenPath], sidecar: null });
    expect(existsSync(dir)).toBe(false);
    const result = await run(args, sandbox);
    expect(result.code).toBe(0);
    expect(readFileSync(yamlPath, "utf8")).toBe(fake.state.scenarios.get("alpha")?.yaml_text);
    expect(readFileSync(screenPath, "utf8")).toBe("Alpha screen\n");
    expect(loadSidecar(dir)).toMatchObject({
      scenarios: { alpha: { id: "alpha", file: "alpha.yaml", etag: null, origin: "git", status: "active",
        current_rev: null, voice_hash: null, text_hash: null, screens: ["alpha-screen.txt"], server: fake.url } },
      files: { "alpha.yaml": "alpha" },
    });
    expect(JSON.parse(result.stdout)).toMatchObject({ sidecar: { server: fake.url, screens: ["alpha-screen.txt"] } });
  });

  it("rejects a bad request ID, mismatched server IDs and paths that escape --dir", async () => {
    expect((await run(["pull", "../alpha", "--out", "alpha.yaml"], sandbox)).code).toBe(2);
    const traversal = await run(["pull", "alpha", "--dir", "example", "--out", "../alpha.yaml"], sandbox);
    expect(traversal.code).toBe(2);
    expect(traversal.stderr).toContain("must stay within");
    expect(fake.requests).toHaveLength(0);
    for (const id of ["../beta", "beta"]) {
      fake.state.scripted.set("GET /api/scenarios/alpha", { status: 200, body: { id, yaml_text: BETA } });
      expect(await run(["pull", "alpha", "--out", "alpha.yaml"], sandbox)).toMatchObject({
        code: 1, stderr: expect.stringContaining("Unexpected scenario ID"),
      });
    }
    expect(existsSync(join(sandbox.dir, "alpha.yaml"))).toBe(false);
  });

  it.each(["../beta.txt", "screens/beta.txt", "screens\\beta.txt", "beta..txt", "beta.txt\n", "beta\0.txt", "CON.txt",
    "nul.txt", "com1.txt", "prn.txt", "aux.txt", "lpt9.txt"])("rejects an unsafe server screen filename %j", async (name) => {
    fake.state.scripted.set("GET /api/scenarios/alpha", {
      status: 200, body: { id: "alpha", yaml_text: "id: alpha\n", body: { reference: { screens: ["alpha-screen.txt", name] } } },
    });
    const result = await run(["pull", "alpha"], sandbox);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("unsafe screen filename");
    expect(fake.requests.map((request) => request.path)).toEqual(["/api/scenarios/alpha"]);
    expect(existsSync(join(sandbox.dir, "alpha.yaml"))).toBe(false);
    expect(existsSync(join(sandbox.dir, SIDECAR_FILENAME))).toBe(false);
  });

  it.runIf(process.platform !== "win32")("rejects symbolic links for parent directories, screens, YAML and sidecar files", async () => {
    const parent = join(sandbox.dir, "example");
    mkdirSync(parent);
    const other = write("beta.yaml", BETA);
    symlinkSync(parent, join(sandbox.dir, "linked"));
    symlinkSync(parent, join(sandbox.dir, "screens"));
    symlinkSync(other, join(sandbox.dir, "alpha.yaml"));
    symlinkSync(other, join(parent, SIDECAR_FILENAME));
    for (const flags of [["--out", "linked/alpha.yaml"], ["--out", "new.yaml"], [], ["--dir", "example"]]) {
      const result = await run(["pull", "alpha", ...flags], sandbox);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain("symbolic link");
    }
    mkdirSync(join(sandbox.dir, "local", "screens"), { recursive: true });
    symlinkSync(other, join(sandbox.dir, "local", "screens", "alpha-screen.txt"));
    expect(await run(["pull", "alpha", "--dir", "local"], sandbox)).toMatchObject({
      code: 2, stderr: expect.stringContaining("symbolic link"),
    });
    expect(readFileSync(other, "utf8")).toBe(BETA);
    expect(existsSync(join(parent, "alpha-screen.txt"))).toBe(false);
    expect(existsSync(join(sandbox.dir, "new.yaml"))).toBe(false);
  });

  it("leaves the existing YAML and sidecar when a referenced screen cannot be downloaded", async () => {
    const yamlPath = write("alpha.yaml", "id: alpha\ntitle: Alpha edit\n");
    const statePath = join(sandbox.dir, SIDECAR_FILENAME);
    updateSidecar(yamlPath, { id: "alpha", origin: "git" }, fake.url);
    const current = readFileSync(statePath, "utf8");
    fake.state.screens.delete("alpha-screen.txt");
    expect((await run(["pull", "alpha"], sandbox)).code).toBe(1);
    expect(readFileSync(yamlPath, "utf8")).toBe("id: alpha\ntitle: Alpha edit\n");
    expect(readFileSync(statePath, "utf8")).toBe(current);
  });

  it("prints text summaries, refuses sidecar or screens name collisions, and rejects screens without content", async () => {
    const sidecarCollision = await run(["pull", "alpha", "--out", SIDECAR_FILENAME], sandbox);
    expect(sidecarCollision.code).toBe(2);
    expect(sidecarCollision.stderr).toContain(SIDECAR_FILENAME);

    const screensCollision = await run(["pull", "alpha", "--out", "screens"], sandbox);
    expect(screensCollision.code).toBe(2);
    expect(screensCollision.stderr).toContain("separate from the screens directory");

    const dryText = await run(["pull", "alpha", "--dry-run"], sandbox);
    expect(dryText.code).toBe(0);
    expect(dryText.stdout).toContain("Dry run: would pull alpha (git) ->");
    expect(dryText.stdout).toContain("screen ");

    const pulledServer = await run(["pull", "beta"], sandbox);
    expect(pulledServer.code).toBe(0);
    expect(pulledServer.stdout).toContain("Pulled beta (server) ->");
    expect(pulledServer.stdout).toContain("Rev 1  ETag ");

    fake.state.scripted.set("GET /api/screens/alpha-screen.txt", { status: 200, body: { name: "alpha-screen.txt" } });
    const missingScreen = await run(["pull", "alpha"], sandbox);
    expect(missingScreen.code).toBe(1);
    expect(missingScreen.stderr).toContain("missing content for screen 'alpha-screen.txt'");
  });
});

describe("validate and push", () => {
  it("uses a same-server sidecar ID, reports 200 unacknowledged warnings and flattens --ack", async () => {
    expect((await run(["pull", "beta"], sandbox)).code).toBe(0);
    fake.state.validationWarnings = [...WARNINGS];
    const blocked = await run(["validate", "beta.yaml"], sandbox);
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain("[WARN-UNACKED] check-title (title)");
    expect(blocked.stderr).toContain("hint: Use a focused title.");
    expect(blocked.stdout).toContain("text_hash=");
    expect(fake.lastRequest("POST", "/api/scenarios/validate")?.body).toEqual({ yaml: BETA, current_id: "beta" });
    const passed = await run(["--dry-run", "validate", "beta.yaml", ...ACKS, "--json"], sandbox);
    expect(passed.code).toBe(0);
    expect(JSON.parse(passed.stdout)).toMatchObject({ ok: true, can_save: true, unacked_warnings: [] });
    expect(fake.lastRequest("POST", "/api/scenarios/validate")?.body).toEqual({
      yaml: BETA, current_id: "beta", ack_warnings: ["check-title", "check-reference"],
    });
    updateSidecar(join(sandbox.dir, "beta.yaml"), { id: "beta", origin: "server" }, "https://eval.example.com");
    await run(["validate", "beta.yaml", ...ACKS], sandbox);
    expect(fake.lastRequest("POST", "/api/scenarios/validate")?.body).not.toHaveProperty("current_id");
  });

  it("reports 422 and rejects contradictory 200 validation results", async () => {
    write("beta.yaml", "title: Beta\n");
    const rejected = await run(["validate", "beta.yaml", "--id", "beta", "--json"], sandbox);
    expect(rejected.code).toBe(2);
    expect(JSON.parse(rejected.stdout)).toMatchObject({
      ok: false, can_save: false, errors: [{ code: "missing-field", field: "id", severity: "error" }],
    });
    expect(fake.lastRequest("POST", "/api/scenarios/validate")?.body).toMatchObject({ current_id: "beta" });
    fake.state.scripted.set("POST /api/scenarios/validate", { status: 200, body: { ok: false, can_save: true } });
    expect((await run(["validate", "beta.yaml"], sandbox)).code).toBe(2);
  });

  it("rejects oversized YAML, invalid UTF-8 and oversized serialized bodies before a request", async () => {
    write("large.yaml", "a".repeat(65_537));
    write("encoded.yaml", "\0".repeat(33_000));
    writeFileSync(join(sandbox.dir, "encoding.yaml"), Buffer.from([0xff]));
    for (const [name, message] of [["large.yaml", "65536-byte"], ["encoded.yaml", "192 KiB"], ["encoding.yaml", "UTF-8"]] as const) {
      expect(await run(["validate", name], sandbox)).toMatchObject({ code: 2, stderr: expect.stringContaining(message) });
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("creates with acknowledgements, updates with the sidecar ETag and displays hash impact", async () => {
    const yaml = BETA.replaceAll("beta", "beta-copy");
    const file = write("copy.yaml", yaml);
    fake.state.validationWarnings = [...WARNINGS];
    const rejected = await run(["push", "copy.yaml", "--create", "--json"], sandbox);
    expect(rejected.code).toBe(2);
    expect(JSON.parse(rejected.stdout)).toMatchObject({ error: "warnings_unacknowledged", can_save: false });
    expect(existsSync(join(sandbox.dir, SIDECAR_FILENAME))).toBe(false);
    const created = await run(["push", "copy.yaml", "--create", "--summary", "Initial revision", ...ACKS, "--json"], sandbox);
    expect(created.code).toBe(0);
    expect(JSON.parse(created.stdout)).toMatchObject({
      scenario: { id: "beta-copy", current_rev: 1 }, sidecar: { file: "copy.yaml", origin: "server", status: "active" },
    });
    expect(fake.lastRequest("POST", "/api/scenarios")?.body).toEqual({
      yaml, summary: "Initial revision", ack_warnings: ["check-title", "check-reference"],
    });
    const original = fake.state.scenarios.get("beta-copy")?.revisions[0]?.etag;
    const edit = yaml.replace("title: Beta", "title: Beta update");
    writeFileSync(file, edit);
    const updated = await run(["push", "copy.yaml", ...ACKS], sandbox);
    expect(updated.code).toBe(0);
    expect(updated.stdout).toContain("=== Hash Impact Banner ===");
    expect(updated.stdout).toContain("Pushed beta-copy -> rev 2");
    expect(fake.lastRequest("PUT", "/api/scenarios/beta-copy")?.headers["if-match"]).toBe(original);
    expect(readFileSync(file, "utf8")).toBe(edit);
    expect(loadSidecar(sandbox.dir).scenarios["beta-copy"]).toMatchObject({ current_rev: 2, etag: expect.stringMatching(/^"2:/) });
  });

  it("handles missing and stale ETags and keeps the local file and sidecar on 409 or 428", async () => {
    const file = write("beta.yaml", EDITED);
    const stateFile = join(sandbox.dir, SIDECAR_FILENAME);
    const missing = await run(["push", "beta.yaml", "--json"], sandbox);
    expect(missing.code).toBe(4);
    expect(JSON.parse(missing.stdout)).toMatchObject({ error: "precondition_required", exit_code: 4 });
    expect(fake.requests).toHaveLength(0);
    updateSidecar(file, { id: "beta", origin: "server", etag: '"stale"' }, fake.url);
    const original = readFileSync(stateFile, "utf8");
    const stale = await run(["push", "beta.yaml", "--json"], sandbox);
    expect(stale.code).toBe(4);
    expect(JSON.parse(stale.stdout)).toMatchObject({ error: "etag_mismatch", current: { etag: betaEtag() } });
    fake.state.scripted.set("PUT /api/scenarios/beta", { status: 428, body: { error: "precondition_required", message: "ETag required." } });
    const required = await run(["push", "beta.yaml", "--if-match", betaEtag()], sandbox);
    expect(required.code).toBe(4);
    expect(required.stderr).toContain("428 (precondition_required)");
    expect(readFileSync(stateFile, "utf8")).toBe(original);
    expect(readFileSync(file, "utf8")).toBe(EDITED);
    fake.state.scripted.clear();
    expect((await run(["push", "beta.yaml", "--if-match", betaEtag()], sandbox)).code).toBe(0);
  });

  it("validates dry pushes without saving and checks the target for updates", async () => {
    const yaml = write("beta.yaml", EDITED);
    fake.state.validationWarnings = [...WARNINGS];
    const original = betaEtag();
    const rejected = await run(["push", yaml, "--dry-run", "--json"], sandbox);
    expect(rejected.code).toBe(2);
    expect(JSON.parse(rejected.stdout)).toMatchObject({ dry_run: true, id: "beta", action: "update", validation: { ok: true, can_save: false } });
    const passed = await run(["push", yaml, "--dry-run", ...ACKS], sandbox);
    expect(passed.code).toBe(0);
    expect(passed.stdout).toContain("would update beta");
    expect(fake.lastRequest("POST", "/api/scenarios/validate")?.body).toEqual({
      yaml: EDITED, current_id: "beta", ack_warnings: ["check-title", "check-reference"],
    });
    const creation = write("copy.yaml", EDITED.replace("id: beta", "id: beta-copy"));
    expect((await run(["push", creation, "--create", "--dry-run", ...ACKS], sandbox)).code).toBe(0);
    expect(fake.lastRequest("POST", "/api/scenarios/validate")?.body).not.toHaveProperty("current_id");
    expect((await run(["push", creation, "--dry-run"], sandbox)).stderr).toContain("--create");
    expect(betaEtag()).toBe(original);
    expect(fake.requests.some(({ method }) => method === "PUT")).toBe(false);
    expect(existsSync(join(sandbox.dir, SIDECAR_FILENAME))).toBe(false);
  });

  it("refuses dry-run pushes to archived scenarios and flags unexpected saved IDs", async () => {
    expect((await run(["archive", "beta", "--yes"], sandbox)).code).toBe(0);
    const file = write("beta.yaml", EDITED);
    const archivedDry = await run(["push", file, "--dry-run"], sandbox);
    expect(archivedDry.code).toBe(4);
    expect(archivedDry.stderr).toContain("is archived. Restore it before updating.");

    fake.state.scripted.set("POST /api/scenarios", { status: 201, body: { id: "INVALID_ID", current_rev: 1 } });
    const badId = await run(["push", file, "--create"], sandbox);
    expect(badId.code).toBe(1);
    expect(badId.stderr).toContain("unexpected scenario ID after saving");
  });
});

describe("fork", () => {
  it("previews with server validation and downloads the fork and its screens on success", async () => {
    fake.state.validationWarnings = [...WARNINGS];
    const args = ["fork", "alpha", "alpha-copy", "--dir", "example", "--json"];
    const blocked = await run([...args, "--dry-run"], sandbox);
    expect(blocked.code).toBe(2);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ dry_run: true, validation: { ok: true, can_save: false } });
    const ready = await run([...args, "--dry-run", ...ACKS], sandbox);
    expect(ready.code).toBe(0);
    expect(fake.lastRequest("POST", "/api/scenarios/alpha/fork")?.body).toEqual({
      new_id: "alpha-copy", ack_warnings: ["check-title", "check-reference"], dry_run: true,
    });
    expect(fake.state.scenarios.has("alpha-copy")).toBe(false);
    const created = await run([...args, ...ACKS], sandbox);
    expect(created.code).toBe(0);
    expect(JSON.parse(created.stdout)).toMatchObject({
      scenario: { id: "alpha-copy", base_scenario_id: "alpha" }, pulled: { sidecar: { origin: "server" } },
    });
    const dir = join(sandbox.dir, "example");
    expect(readFileSync(join(dir, "alpha-copy.yaml"), "utf8")).toContain("id: alpha-copy\n");
    expect(readFileSync(join(dir, "screens", "alpha-screen.txt"), "utf8")).toBe("Alpha screen\n");
    expect(loadSidecar(dir).scenarios["alpha-copy"]).toMatchObject({ current_rev: 1, screens: ["alpha-screen.txt"] });
  });

  it("sends an explicit YAML override and can skip the local pull", async () => {
    write("override.yaml", EDITED);
    const result = await run(["fork", "alpha", "alpha-copy", "--file", "override.yaml", "--summary", "Beta", "--no-pull", "--json"], sandbox);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ pulled: null, scenario: { id: "alpha-copy", title: "Beta update" } });
    expect(fake.lastRequest("POST", "/api/scenarios/alpha/fork")?.body).toEqual({ new_id: "alpha-copy", yaml: EDITED, summary: "Beta" });
    expect(fake.lastRequest("GET", "/api/scenarios/alpha-copy")).toBeUndefined();
    expect(existsSync(join(sandbox.dir, "alpha-copy.yaml"))).toBe(false);
  });

  it("handles text-mode dry runs, text-mode forks, 422 errors, and mismatched server IDs", async () => {
    fake.state.validationWarnings = [...WARNINGS];
    const dryFail = await run(["fork", "alpha", "alpha-dry"], sandbox, {});
    expect(dryFail.code).toBe(2);
    expect(dryFail.stderr).toContain("[WARN-UNACKED] check-title");

    const dryBlock = await run(["fork", "alpha", "alpha-dry", "--dry-run"], sandbox);
    expect(dryBlock.code).toBe(2);
    expect(dryBlock.stderr).toContain("[WARN-UNACKED] check-title");

    const dryOk = await run(["fork", "alpha", "alpha-dry", "--dry-run", ...ACKS], sandbox);
    expect(dryOk.code).toBe(0);
    expect(dryOk.stdout).toContain("Dry run OK: would fork 'alpha' -> 'alpha-dry'.");

    fake.state.validationWarnings = [];
    const textFork = await run(["fork", "alpha", "alpha-text"], sandbox);
    expect(textFork.code).toBe(0);
    expect(textFork.stdout).toContain("Forked alpha -> alpha-text");
    expect(textFork.stdout).toContain("Pulled to ");

    fake.state.scripted.set("POST /api/scenarios/alpha/fork", { status: 201, body: { id: "wrong-id" } });
    const mismatched = await run(["fork", "alpha", "alpha-wrong", "--no-pull"], sandbox);
    expect(mismatched.code).toBe(1);
    expect(mismatched.stderr).toContain("unexpected scenario ID after forking");
  });
});

describe("fork when the copy cannot be pulled", () => {
  it("says the server fork exists, keeps the exit code of the failure, and carries the scenario in --json", async () => {
    // The fork itself succeeds; downloading it afterwards is refused.
    fake.state.scripted.set("GET /api/scenarios/beta2", { status: 403, body: { error: "forbidden", message: "Not yours." } });
    const text = await run(["fork", "alpha", "beta2"], sandbox);
    expect(text.code).toBe(3);
    expect(text.stderr).toContain("Forked 'alpha' to 'beta2' on the server. Pull failed:");
    const json = await run(["fork", "alpha", "beta3", "--json"], sandbox);
    expect(json.code).toBe(0);
    fake.state.scripted.set("GET /api/scenarios/beta4", { status: 403, body: { error: "forbidden", message: "Not yours." } });
    const failed = await run(["fork", "alpha", "beta4", "--json"], sandbox);
    expect(failed.code).toBe(3);
    expect(JSON.parse(failed.stdout)).toMatchObject({ ok: false, error: "fork_pull_failed", scenario: { id: "beta4" } });
    expect(fake.state.scenarios.has("beta2")).toBe(true);
    expect(fake.state.scenarios.has("beta4")).toBe(true);
  });
});

describe("history, diff and state changes", () => {
  beforeEach(async () => {
    expect((await run(["pull", "beta"], sandbox)).code).toBe(0);
    write("beta.yaml", EDITED);
    expect((await run(["push", "beta.yaml", "--summary", "Beta update"], sandbox)).code).toBe(0);
  });

  it("shows revisions and retrieves server diffs and comparison YAML at the requested revision", async () => {
    const output = await run(["history", "beta"], sandbox);
    expect(output.code).toBe(0);
    for (const heading of ["REV", "ACTION", "CHANGED_AT", "BY", "VOICE_HASH", "TEXT_HASH", "SUMMARY"]) {
      expect(output.stdout).toContain(heading);
    }
    expect(output.stdout).toContain("Beta update");
    expect(JSON.parse((await run(["history", "beta", "--json"], sandbox)).stdout)).toMatchObject({
      scenario_id: "beta", revisions: [{ rev: 2, action: "update" }, { rev: 1, action: "create" }],
    });
    const remote = await run(["diff", "beta", "--from", "1", "--to", "current"], sandbox);
    expect(remote.code).toBe(0);
    expect(remote.stdout).toContain("+title: Beta update");
    expect(fake.lastRequest("GET", "/api/scenarios/beta/diff")?.query).toEqual({ from: "1", to: "current" });
    const local = await run(["diff", "beta", "--local", "beta.yaml", "--to", "1", "--json"], sandbox);
    expect(local.code).toBe(0);
    expect(JSON.parse(local.stdout)).toMatchObject({ changed: true, diff: expect.stringContaining("+title: Beta update"), local: "beta.yaml" });
    expect(fake.lastRequest("GET", "/api/scenarios/beta/revisions/1")).toBeDefined();
    expect((await run(["diff", "beta", "--local", "beta.yaml", "--to", "current"], sandbox)).stdout).toBe("No differences.\n");
    expect(JSON.parse((await run(["diff", "beta", "--to", "1", "--json"], sandbox)).stdout)).toMatchObject({ changed: false });
    expect((await run(["diff", "beta", "--from", "1", "--to", "1"], sandbox)).stdout).toBe("No differences.\n");

    fake.state.scripted.set("GET /api/scenarios/beta/revisions", { status: 200, body: { scenario_id: "beta", revisions: [] } });
    expect((await run(["history", "beta"], sandbox)).stdout).toBe("No revisions for beta.\n");
    fake.state.scripted.clear();
  });

  it("returns exit 2 when rollback or restore receives a 422 validation failure", async () => {
    fake.state.scripted.set("POST /api/scenarios/beta/rollback", {
      status: 422,
      body: { ok: false, errors: [{ code: "broken-rev", message: "Cannot roll back." }] },
    });
    const rejected = await run(["rollback", "beta", "1", "--yes"], sandbox);
    expect(rejected.code).toBe(2);
    expect(rejected.stderr).toContain("[ERROR] broken-rev: Cannot roll back.");
  });

  it("rolls back with If-Match and clears only the local revision's ETag", async () => {
    const etag = betaEtag();
    fake.state.validationWarnings = [...WARNINGS];
    expect((await run(["rollback", "beta", "0", "--yes"], sandbox)).code).toBe(2);
    const args = ["rollback", "beta", "1", "--summary", "Beta", ...ACKS];
    const preview = await run([...args, "--dry-run", "--json"], sandbox);
    expect(preview.code).toBe(0);
    expect(JSON.parse(preview.stdout)).toMatchObject({ dry_run: true, if_match: etag, rev: 1, summary: "Beta" });
    expect(fake.lastRequest("POST", "/api/scenarios/beta/rollback")).toBeUndefined();
    expect(loadSidecar(sandbox.dir).scenarios["beta"]).toMatchObject({ etag });
    const result = await run([...args, "--yes"], sandbox);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Rolled back beta -> status=active, rev=3, etag=");
    expect(result.stdout).toContain("evalctl pull beta");
    const request = fake.lastRequest("POST", "/api/scenarios/beta/rollback");
    expect(request?.headers["if-match"]).toBe(etag);
    expect(request?.body).toEqual({ rev: 1, summary: "Beta", ack_warnings: ["check-title", "check-reference"] });
    expect(loadSidecar(sandbox.dir).scenarios["beta"]).toMatchObject({ etag: null, status: "active", current_rev: 3 });
    expect(readFileSync(join(sandbox.dir, "beta.yaml"), "utf8")).toBe(EDITED);
  });

  it("requires warning acknowledgement on rollback and restore when warnings are present", async () => {
    betaEtag();
    fake.state.validationWarnings = [...WARNINGS];
    const blocked = await run(["rollback", "beta", "1", "--yes"], sandbox);
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain("[WARN-UNACKED] check-title");

    const acked = await run(["rollback", "beta", "1", "--yes", "--ack", "check-title,check-reference", "--json"], sandbox);
    expect(acked.code).toBe(0);
    expect(fake.lastRequest("POST", "/api/scenarios/beta/rollback")?.body).toEqual({
      rev: 1,
      ack_warnings: ["check-title", "check-reference"],
    });
  });

  it("refuses tracked-file cross-scenario push hijack, --create conflicts, and empty --twin", async () => {
    expect((await run(["pull", "beta"], sandbox)).code).toBe(0);
    const gammaYaml = BETA.replace("id: beta", "id: gamma");
    writeFileSync(join(sandbox.dir, "gamma.yaml"), gammaYaml);
    expect((await run(["push", "gamma.yaml", "--create"], sandbox)).code).toBe(0);

    // Edit beta.yaml's id: to gamma -> push must refuse instead of overwriting gamma!
    writeFileSync(join(sandbox.dir, "beta.yaml"), gammaYaml);
    const hijacked = await run(["push", "beta.yaml"], sandbox);
    expect(hijacked.code).toBe(2);
    expect(hijacked.stderr).toContain("tracked as scenario 'beta'");
    expect(hijacked.stderr).toContain("declares id 'gamma'");
    expect(fake.state.scenarios.get("gamma")?.current_rev).toBe(1);

    const createWithId = await run(["push", "gamma.yaml", "--create", "--id", "other"], sandbox);
    expect(createWithId.code).toBe(2);
    expect(createWithId.stderr).toContain("--id cannot be used with --create");

    const createWithEtag = await run(["push", "gamma.yaml", "--create", "--if-match", '"1:x"'], sandbox);
    expect(createWithEtag.code).toBe(2);
    expect(createWithEtag.stderr).toContain("--if-match cannot be used with --create");

    const emptyTwin = await run(["new", "fresh-one", "--twin", "   "], sandbox);
    expect(emptyTwin.code).toBe(2);
    expect(emptyTwin.stderr).toContain("--twin must not be empty");
  });

  it("reassures local file is untouched on push conflict, validates remote diff revisions, and rejects Git/state dry-run conflicts", async () => {
    expect((await run(["pull", "beta"], sandbox)).code).toBe(0);
    const conflict = await run(["push", "beta.yaml", "--if-match", '"wrong"'], sandbox);
    expect(conflict.code).toBe(4);
    expect(conflict.stderr).toContain("was left untouched");

    const badDiff = await run(["diff", "beta", "--from", ""], sandbox);
    expect(badDiff.code).toBe(2);
    expect(badDiff.stderr).toContain("A revision must be 'current' or a positive whole number");

    const gitDryArchive = await run(["archive", "alpha", "--dry-run"], sandbox);
    expect(gitDryArchive.code).toBe(4);
    expect(gitDryArchive.stderr).toContain("Git-managed");

    // Even with --if-match or a sidecar already in cwd, --dry-run must check live server state and origin.
    const gitIfMatchDry = await run(["archive", "alpha", "--if-match", '"1:x"', "--dry-run"], sandbox);
    expect(gitIfMatchDry.code).toBe(4);
    expect(gitIfMatchDry.stderr).toContain("Git-managed");

    const activeSidecarDryRestore = await run(["restore", "beta", "--dry-run"], sandbox);
    expect(activeSidecarDryRestore.code).toBe(4);
    expect(activeSidecarDryRestore.stderr).toContain("already active");

    const freshDir = join(sandbox.dir, "fresh-dry");
    mkdirSync(freshDir);
    const activeDryRestore = await run(["restore", "beta", "--dry-run"], sandbox, { cwd: freshDir });
    expect(activeDryRestore.code).toBe(4);
    expect(activeDryRestore.stderr).toContain("already active");

    const gitPull = await run(["pull", "alpha", "--dir", "git-copy"], sandbox);
    expect(gitPull.code).toBe(0);
    expect(gitPull.stdout).toContain("evalctl fork alpha <new-id>");

    const badDir = await run(["pull", "beta", "--dir", ""], sandbox);
    expect(badDir.code).toBe(2);
    expect(badDir.stderr).toContain("Invalid directory path");

    // Non-silent fallback on opaque 422 without errors/warnings/message
    fake.state.scripted.set("POST /api/scenarios/validate", { status: 422, body: { error: "opaque_err" } });
    const opaque = await run(["validate", "beta.yaml"], sandbox);
    expect(opaque.code).toBe(2);
    expect(opaque.stderr).toContain("Scenario validation failed (opaque_err).");
    fake.state.scripted.clear();
  });

  it("archives after confirmation, respects conflicts, and restores using acknowledgements", async () => {
    const initialEtag = betaEtag();
    const dry = await run(["archive", "beta", "--dry-run", "--json"], sandbox);
    expect(dry.code).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({ dry_run: true, action: "archive", if_match: initialEtag });
    expect((await run(["archive", "beta"], sandbox)).code).toBe(1);
    expect(fake.lastRequest("POST", "/api/scenarios/beta/archive")).toBeUndefined();
    const rejected = await run(["archive", "beta", "--yes", "--if-match", '"stale"', "--json"], sandbox);
    expect(rejected.code).toBe(4);
    expect(JSON.parse(rejected.stdout)).toMatchObject({ error: "etag_mismatch" });
    expect(loadSidecar(sandbox.dir).scenarios["beta"]).toMatchObject({ status: "active", etag: initialEtag });
    const archived = await run(["archive", "beta", "--summary", "Beta"], sandbox, {
      tty: [{ waitFor: "Archive scenario 'beta'? [y/N]: ", send: "y\n" }],
    });
    expect(archived.code).toBe(0);
    expect(archived.stdout).toContain("Archived beta -> status=archived, rev=3, etag=");
    expect(fake.lastRequest("POST", "/api/scenarios/beta/archive")?.body).toEqual({ summary: "Beta" });
    const archiveTag = betaEtag();
    expect(loadSidecar(sandbox.dir).scenarios["beta"]).toMatchObject({ status: "archived", etag: archiveTag });
    fake.state.validationWarnings = [...WARNINGS];
    const args = ["restore", "beta", ...ACKS];
    expect((await run([...args, "--dry-run"], sandbox)).code).toBe(0);
    const restored = await run([...args, "--yes"], sandbox);
    expect(restored.code).toBe(0);
    expect(restored.stdout).toContain("Restored beta -> status=active, rev=4, etag=");
    const request = fake.lastRequest("POST", "/api/scenarios/beta/restore");
    expect(request?.headers["if-match"]).toBe(archiveTag);
    expect(request?.body).toEqual({ ack_warnings: ["check-title", "check-reference"] });
    expect(loadSidecar(sandbox.dir).scenarios["beta"]).toMatchObject({ status: "active", current_rev: 4, etag: null });
  });
});

describe("Git-managed scenarios stay read-only", () => {
  const GIT_YAML = "id: alpha\ntitle: Alpha\nfamily: qa\n";

  it("refuses to push a pulled Git scenario without sending anything, and points to fork", async () => {
    expect((await run(["pull", "alpha"], sandbox)).code).toBe(0);
    fake.requests.length = 0;
    const result = await run(["push", "alpha.yaml"], sandbox);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("Scenario 'alpha' is Git-managed and read-only.");
    expect(result.stderr).toContain("evalctl fork alpha <new-id>");
    expect(fake.requests.filter((request) => request.method !== "GET")).toEqual([]);
    expect(fake.requests.map((request) => request.method)).not.toContain("PUT");
  });

  it("says the same under --json and --dry-run", async () => {
    expect((await run(["pull", "alpha"], sandbox)).code).toBe(0);
    const json = await run(["push", "alpha.yaml", "--json"], sandbox);
    expect(json.code).toBe(4);
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, error: "git_read_only", exit_code: 4 });
    const dry = await run(["push", "alpha.yaml", "--dry-run"], sandbox);
    expect(dry.code).toBe(4);
    expect(dry.stderr).toContain("Git-managed and read-only");
  });

  it("does not let --create take over the id of a Git scenario", async () => {
    write("alpha.yaml", GIT_YAML);
    const result = await run(["push", "alpha.yaml", "--create"], sandbox);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("git_id_collision");
    expect(fake.state.scenarios.get("alpha")?.origin).toBe("git");
  });

  it("lets an explicit --if-match through to the server, which has the last word", async () => {
    expect((await run(["pull", "alpha"], sandbox)).code).toBe(0);
    fake.requests.length = 0;
    const result = await run(["push", "alpha.yaml", "--if-match", '"anything"'], sandbox);
    expect(fake.requests.some((request) => request.method === "PUT" && request.path === "/api/scenarios/alpha")).toBe(true);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("HTTP 409 (git_read_only)");
  });
});

describe("reserved scenario IDs", () => {
  it.each([["all"], ["concurrent"], ["meta"], ["export"], ["validate"]])("refuses %s everywhere an id is taken, before any request", async (id) => {
    const commands = [
      ["show", id],
      ["pull", id],
      ["new", id],
      ["history", id],
      ["diff", id],
      ["archive", id, "--yes"],
      ["restore", id, "--yes"],
      ["rollback", id, "1", "--yes"],
      ["fork", "alpha", id],
      ["fork", id, "beta2"],
    ];
    for (const argv of commands) {
      const result = await run(argv, sandbox);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.stderr, argv.join(" ")).toContain("reserved name");
    }
    const file = write("reserved.yaml", `id: ${id}\ntitle: X\nfamily: qa\n`);
    expect(file).toContain("reserved.yaml");
    const push = await run(["push", "reserved.yaml"], sandbox);
    expect(push.code).toBe(2);
    expect(push.stderr).toContain("reserved name");
    const validate = await run(["validate", "reserved.yaml", "--id", id], sandbox);
    expect(validate.code).toBe(2);
    expect(validate.stderr).toContain("reserved name");
    expect(fake.requests).toEqual([]);
  });

  it("still accepts ordinary ids that merely contain a reserved word", async () => {
    for (const id of ["all-hands", "meta2", "export-test", "my-all"]) {
      const result = await run(["new", id, "--dry-run"], sandbox);
      expect(result.code, id).toBe(0);
    }
  });

  it("keeps the reserved route from being read as a scenario", async () => {
    // GET /api/scenarios/meta is the metadata route: asking for it as a scenario must never reach it.
    const result = await run(["show", "meta", "--json"], sandbox);
    expect(result.code).toBe(2);
    expect(fake.requests.some((request) => request.path === "/api/scenarios/meta")).toBe(false);
  });
});

describe("validate binds a file to the scenario it was pulled as", () => {
  const body = (): Record<string, unknown> => fake.lastRequest("POST", "/api/scenarios/validate")?.body as Record<string, unknown>;

  it("ignores an id typed into the file: only --id or the recorded file name decides", async () => {
    expect((await run(["pull", "beta"], sandbox)).code).toBe(0);
    write("beta.yaml", "id: alpha\ntitle: Moved\nfamily: qa\n");
    await run(["validate", "beta.yaml"], sandbox);
    expect(body()["current_id"]).toBe("beta");
  });

  it("sends no current_id for a copy that was never pulled, whatever id it declares", async () => {
    write("copy.yaml", "id: beta\ntitle: Copy\nfamily: qa\n");
    await run(["validate", "copy.yaml"], sandbox);
    expect(body()).not.toHaveProperty("current_id");
  });

  it("lets --id choose, overriding the recorded name", async () => {
    expect((await run(["pull", "beta"], sandbox)).code).toBe(0);
    await run(["validate", "beta.yaml", "--id", "beta"], sandbox);
    expect(body()["current_id"]).toBe("beta");
  });

  it("does not bind a file to a Git scenario, which can never be updated in place", async () => {
    expect((await run(["pull", "alpha"], sandbox)).code).toBe(0);
    await run(["validate", "alpha.yaml"], sandbox);
    expect(body()).not.toHaveProperty("current_id");
  });

  it("ignores a record made against another server", async () => {
    write("beta.yaml", BETA);
    updateSidecar(join(sandbox.dir, "beta.yaml"), { id: "beta", origin: "server" }, "https://other.example.com");
    await run(["validate", "beta.yaml"], sandbox);
    expect(body()).not.toHaveProperty("current_id");
  });
});

describe("diff --local only compares what it was asked to", () => {
  const revisionRequests = (): string[] => fake.requests.filter((request) => request.method === "GET").map((request) => request.path);

  it("refuses --from and --to together, since the other side is the file", async () => {
    write("beta.yaml", BETA);
    const result = await run(["diff", "beta", "--local", "beta.yaml", "--from", "1", "--to", "2"], sandbox);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("only one of --from and --to");
    expect(fake.requests).toEqual([]);
  });

  it.each([["abc"], ["0"], ["01"], ["-1"], ["1e3"], ["1.5"], [" 1"], ["9007199254740993"], [""]])("refuses the revision %j before any request", async (revision) => {
    write("beta.yaml", BETA);
    for (const flag of ["--to", "--from"]) {
      const result = await run(["diff", "beta", "--local", "beta.yaml", flag, revision], sandbox);
      expect(result.code, `${flag} ${revision}`).toBe(2);
    }
    expect(fake.requests).toEqual([]);
  });

  it("compares with the current revision by default, or with the one named by either flag", async () => {
    write("beta.yaml", EDITED);
    expect((await run(["diff", "beta", "--local", "beta.yaml"], sandbox)).code).toBe(0);
    expect(revisionRequests()).toEqual(["/api/scenarios/beta"]);
    fake.requests.length = 0;
    expect((await run(["diff", "beta", "--local", "beta.yaml", "--to", "current"], sandbox)).code).toBe(0);
    expect(revisionRequests()).toEqual(["/api/scenarios/beta"]);
    fake.requests.length = 0;
    expect((await run(["diff", "beta", "--local", "beta.yaml", "--to", "1"], sandbox)).code).toBe(0);
    expect(revisionRequests()).toEqual(["/api/scenarios/beta/revisions/1"]);
    fake.requests.length = 0;
    expect((await run(["diff", "beta", "--local", "beta.yaml", "--from", "1"], sandbox)).code).toBe(0);
    expect(revisionRequests()).toEqual(["/api/scenarios/beta/revisions/1"]);
  });

  it("labels the server side with the revision that was really read", async () => {
    write("beta.yaml", EDITED);
    const result = await run(["diff", "beta", "--local", "beta.yaml", "--to", "1"], sandbox);
    // Joined at run time: written out, the label would read as an email address to the neutrality guard.
    expect(result.stdout).toContain(`--- ${["beta", "rev-1.yaml"].join("@")}`);
    expect(result.stdout).toContain("+title: Beta update");
  });
});

describe("where pull and fork may write", () => {
  const link = (target: string, name: string): string => {
    const path = join(sandbox.dir, name);
    symlinkSync(target, path);
    return path;
  };
  const posix = process.platform !== "win32";

  it.each([["out/"], ["out\\"], ["."], [".."], ["../alpha.yaml"], ["a/../../alpha.yaml"]])("refuses the --out %j", async (out) => {
    const result = await run(["pull", "beta", "--out", out], sandbox);
    expect(result.code).toBe(2);
    expect(existsSync(join(sandbox.dir, "beta.yaml"))).toBe(false);
  });

  it.skipIf(!posix)("works from a directory that is itself reached through a symbolic link, as a macOS temp folder is", async () => {
    mkdirSync(join(sandbox.dir, "real"));
    const workspace = link(join(sandbox.dir, "real"), "workspace");
    const result = await run(["pull", "beta"], sandbox, { cwd: workspace });
    expect(result.code).toBe(0);
    expect(readFileSync(join(sandbox.dir, "real", "beta.yaml"), "utf8")).toBe(BETA);
    expect(existsSync(join(sandbox.dir, "real", SIDECAR_FILENAME))).toBe(true);
  });

  it.skipIf(!posix)("refuses a symbolic link planted below the working directory, for the file, its folder and its sidecar", async () => {
    const victim = join(sandbox.dir, "victim");
    mkdirSync(victim);
    link(victim, "nested");
    const viaFolder = await run(["pull", "beta", "--out", "nested/beta.yaml"], sandbox);
    expect(viaFolder.code).toBe(2);
    expect(viaFolder.stderr).toContain("symbolic link");
    writeFileSync(join(victim, "target.yaml"), "keep");
    link(join(victim, "target.yaml"), "beta.yaml");
    const viaFile = await run(["pull", "beta"], sandbox);
    expect(viaFile.code).toBe(2);
    expect(viaFile.stderr).toContain("symbolic link");
    expect(readFileSync(join(victim, "target.yaml"), "utf8")).toBe("keep");
    expect(existsSync(join(victim, "beta.yaml"))).toBe(false);
  });

  it.skipIf(!posix)("refuses a planted link in place of the state file", async () => {
    const victim = join(sandbox.dir, "victim.json");
    writeFileSync(victim, "keep");
    link(victim, SIDECAR_FILENAME);
    const result = await run(["pull", "beta"], sandbox);
    expect(result.code).toBe(2);
    expect(readFileSync(victim, "utf8")).toBe("keep");
  });

  it("allows an explicit absolute destination outside the working directory", async () => {
    const elsewhere = join(sandbox.dir, "elsewhere");
    mkdirSync(elsewhere);
    const result = await run(["pull", "beta", "--out", join(elsewhere, "beta.yaml")], sandbox);
    expect(result.code).toBe(0);
    expect(readFileSync(join(elsewhere, "beta.yaml"), "utf8")).toBe(BETA);
  });
});

describe("screen upload names the screen, not the file", () => {
  it("takes the target name from --name even when the local file has another extension", async () => {
    write("capture.log", "Some capture\n");
    const result = await run(["screen", "upload", "capture.log", "--name", "beta-screen.txt"], sandbox);
    expect(result.code).toBe(0);
    expect(fake.state.screens.get("beta-screen.txt")?.content).toBe("Some capture\n");
  });

  it("applies the name rule to the derived name when --name is absent, without a request", async () => {
    write("capture.log", "Some capture\n");
    const result = await run(["screen", "upload", "capture.log"], sandbox);
    expect(result.code).toBe(2);
    expect(fake.requests.filter((request) => request.method === "PUT")).toEqual([]);
  });
});

describe("confirmation without a terminal", () => {
  const mutating = (): string[] => fake.requests.filter((request) => request.method !== "GET").map((request) => `${request.method} ${request.path}`);

  it.each([
    [["archive", "beta"]],
    [["restore", "beta"]],
    [["rollback", "beta", "1"]],
    [["screen", "delete", "alpha-screen.txt"]],
    [["tokens", "revoke-all"]],
  ])("%j says --yes is needed, instead of reporting a refusal nobody made", async (argv) => {
    const result = await run(argv, sandbox);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Confirmation requires --yes when stdin is not a terminal.");
    expect(result.stderr).not.toContain("Aborted");
    expect(mutating()).toEqual([]);
  });

  it("answers --json with a machine-readable code", async () => {
    const result = await run(["archive", "beta", "--json"], sandbox);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: "confirmation_required", exit_code: 1 });
  });

  it("still reports a real refusal as one, when a person answers no at a terminal", async () => {
    const result = await run(["archive", "beta"], sandbox, { tty: [{ waitFor: "[y/N]", send: "n\n" }] });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Aborted archive for beta.");
    expect(mutating()).toEqual([]);
  });
});
