import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApiClient } from "../src/client.js";
import {
  MAX_SIDECAR_BYTES,
  SIDECAR_FILENAME,
  extractScreens,
  loadSidecar,
  lookupSidecar,
  recordScenarioAction,
  resolveEtagForAction,
  saveSidecar,
  sidecarPath,
  updateSidecar,
} from "../src/sidecar.js";
import { startFakeServer, type FakeServer } from "./helpers/fake-server.js";

const posixOnly = process.platform === "win32" ? describe.skip : describe;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "evalctl-sidecar-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const detail = {
  id: "alpha",
  etag: '"alpha-r2"',
  current_rev: 2,
  origin: "server",
  voice_hash: "vh1",
  text_hash: "th1",
  body: { reference: { screens: ["alpha-screen.txt", 7, "beta-screen.txt"] } },
};

describe("sidecar file", () => {
  it("is named neutrally and starts empty", () => {
    expect(SIDECAR_FILENAME).toBe(".evalctl-state.json");
    expect(loadSidecar(dir)).toEqual({ version: 1, scenarios: {}, files: {} });
  });

  it.each([["{broken"], ["[]"], ['"x"'], [""]])("treats %j as an empty state", (text) => {
    writeFileSync(join(dir, SIDECAR_FILENAME), text);
    expect(loadSidecar(dir)).toEqual({ version: 1, scenarios: {}, files: {} });
  });

  it("repairs a state whose maps have the wrong type", () => {
    writeFileSync(join(dir, SIDECAR_FILENAME), JSON.stringify({ version: 3, scenarios: [], files: "x" }));
    expect(loadSidecar(dir)).toEqual({ version: 3, scenarios: {}, files: {} });
  });

  it("treats a directory or symbolic link in place of the state file as an empty state", () => {
    mkdirSync(join(dir, SIDECAR_FILENAME));
    expect(loadSidecar(dir)).toEqual({ version: 1, scenarios: {}, files: {} });
    rmSync(join(dir, SIDECAR_FILENAME), { recursive: true, force: true });
    if (process.platform !== "win32") {
      const target = join(dir, "other.json");
      writeFileSync(target, JSON.stringify({ version: 1, scenarios: { a: { id: "a" } }, files: {} }));
      symlinkSync(target, join(dir, SIDECAR_FILENAME));
      expect(loadSidecar(dir)).toEqual({ version: 1, scenarios: {}, files: {} });
    }
  });

  it("reads a file that starts with a byte order mark", () => {
    writeFileSync(join(dir, SIDECAR_FILENAME), `\uFEFF${JSON.stringify({ version: 1, scenarios: { a: { id: "a" } }, files: {} })}`);
    expect(loadSidecar(dir).scenarios).toEqual({ a: { id: "a" } });
  });

  it("saves atomically as pretty JSON and returns the path", () => {
    const state = loadSidecar(dir);
    state.files["alpha.yaml"] = "alpha";
    const path = saveSidecar(dir, state);
    expect(path).toBe(join(dir, SIDECAR_FILENAME));
    expect(readFileSync(path, "utf8")).toBe(`${JSON.stringify({ version: 1, scenarios: {}, files: { "alpha.yaml": "alpha" } }, null, 2)}\n`);
    expect(readdirSync(dir)).toEqual([SIDECAR_FILENAME]);
  });

  posixOnly("on POSIX", () => {
    it("writes with mode 0600, also over an older looser file", () => {
      const path = join(dir, SIDECAR_FILENAME);
      writeFileSync(path, "{}");
      chmodSync(path, 0o644);
      saveSidecar(dir, loadSidecar(dir));
      expect(statSync(path).mode & 0o777).toBe(0o600);
    });
  });

  it("keeps an id such as __proto__ as an ordinary key", () => {
    const yamlPath = join(dir, "x.yaml");
    updateSidecar(yamlPath, { ...detail, id: "__proto__" }, "https://eval.example.com");
    const onDisk = JSON.parse(readFileSync(join(dir, SIDECAR_FILENAME), "utf8")) as { scenarios: Record<string, unknown>; files: Record<string, string> };
    expect(Object.keys(onDisk.scenarios)).toEqual(["__proto__"]);
    expect(onDisk.files["x.yaml"]).toBe("__proto__");
    expect(({} as Record<string, unknown>)["etag"]).toBeUndefined();
    expect(lookupSidecar(yamlPath, "toString").entry).toBeNull();
  });
});

describe("extractScreens", () => {
  it("lists the string screen names under body.reference.screens", () => {
    expect(extractScreens(detail)).toEqual(["alpha-screen.txt", "beta-screen.txt"]);
  });

  it.each([[{}], [{ body: 1 }], [{ body: {} }], [{ body: { reference: [] } }], [{ body: { reference: { screens: "x" } } }]])("returns nothing for %j", (value) => {
    expect(extractScreens(value)).toEqual([]);
  });
});

describe("updateSidecar and lookupSidecar", () => {
  const server = "https://eval.example.com";

  it("records the server's view of a file and finds it again by file name or id", () => {
    const yamlPath = join(dir, "alpha.yaml");
    const entry = updateSidecar(yamlPath, detail, server);
    expect(entry).toMatchObject({
      id: "alpha",
      file: "alpha.yaml",
      etag: '"alpha-r2"',
      current_rev: 2,
      origin: "server",
      voice_hash: "vh1",
      text_hash: "th1",
      screens: ["alpha-screen.txt", "beta-screen.txt"],
      server,
    });
    expect(entry["pulled_at"]).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

    expect(lookupSidecar(yamlPath)).toEqual({ id: "alpha", entry });
    expect(lookupSidecar(join(dir, "other.yaml"), "alpha")).toEqual({ id: "alpha", entry });
    expect(lookupSidecar(join(dir, "other.yaml"))).toEqual({ id: null, entry: null });
  });

  it("stores missing details as null and keeps earlier entries", () => {
    updateSidecar(join(dir, "alpha.yaml"), detail, server);
    updateSidecar(join(dir, "beta.yaml"), { id: "beta" }, server);
    const state = loadSidecar(dir);
    expect(Object.keys(state.scenarios).sort()).toEqual(["alpha", "beta"]);
    expect(state.scenarios["beta"]).toMatchObject({ etag: null, current_rev: null, origin: null, voice_hash: null, text_hash: null, screens: [] });
    expect(state.files).toEqual({ "alpha.yaml": "alpha", "beta.yaml": "beta" });
  });

  it("withholds an entry saved for another server origin", () => {
    const yamlPath = join(dir, "alpha.yaml");
    updateSidecar(yamlPath, detail, server);
    expect(lookupSidecar(yamlPath, null, { serverUrl: "https://EVAL.example.com:443/sub" }).entry).not.toBeNull();
    expect(lookupSidecar(yamlPath, null, { serverUrl: "https://other.example.com" })).toEqual({ id: "alpha", entry: null });
    expect(lookupSidecar(yamlPath, null, { serverUrl: "http://eval.example.com" }).entry).toBeNull();
  });

  it("withholds an entry that has no recorded server", () => {
    const state = loadSidecar(dir);
    state.scenarios["alpha"] = { id: "alpha", etag: '"x"' };
    state.files["alpha.yaml"] = "alpha";
    saveSidecar(dir, state);
    expect(lookupSidecar(join(dir, "alpha.yaml"), null, { serverUrl: "https://eval.example.com" }).entry).toBeNull();
    expect(lookupSidecar(join(dir, "alpha.yaml")).entry).toMatchObject({ id: "alpha" });
  });

  it("ignores scenario action updates when no same-origin sidecar entry exists", () => {
    const yamlPath = join(dir, "alpha.yaml");
    expect(recordScenarioAction(dir, "alpha", detail, server)).toBe(false);
    updateSidecar(yamlPath, detail, server);
    expect(recordScenarioAction(dir, "alpha", detail, "https://other.example.com")).toBe(false);
  });
});

describe("resolveEtagForAction", () => {
  let fake: FakeServer;
  beforeEach(async () => {
    fake = await startFakeServer();
  });
  afterEach(async () => {
    await fake.close();
  });

  const client = (): ApiClient => new ApiClient(fake.url, "tok_example123");

  it("uses an explicit If-Match without asking the server", async () => {
    expect(await resolveEtagForAction(client(), "beta", '"mine"', dir)).toEqual({ etag: '"mine"', detail: null });
    expect(fake.requests).toHaveLength(0);
  });

  it("uses the etag saved for this server origin without asking the server", async () => {
    updateSidecar(join(dir, "beta.yaml"), { ...detail, id: "beta", etag: '"beta-r1"' }, fake.url);
    expect(await resolveEtagForAction(client(), "beta", undefined, dir)).toEqual({ etag: '"beta-r1"', detail: null });
    expect(fake.requests).toHaveLength(0);
  });

  it("asks the server when the saved etag belongs to another origin", async () => {
    fake.state.tokens.set("tok_example123", {
      token: "tok_example123",
      token_id: "t1",
      email: "qa@example.com",
      scope: "read_write",
      label: "",
      prefix: "tok_exampl",
      created: 1,
      last_used: 1,
      abs_expires: Math.floor(Date.now() / 1000) + 3600,
      idle_seconds: 3600,
    });
    updateSidecar(join(dir, "beta.yaml"), { ...detail, id: "beta", etag: '"stale"' }, "https://other.example.com");
    const result = await resolveEtagForAction(client(), "beta", undefined, dir);
    expect(result.etag).toMatch(/^"1:[0-9a-f]{64}"$/);
    expect(result.detail).toMatchObject({ id: "beta", current_rev: 1 });
    expect(fake.requests.map((request) => `${request.method} ${request.path}`)).toEqual(["GET /api/scenarios/beta"]);
  });

  it("ignores an oversized sidecar file without throwing", () => {
    writeFileSync(sidecarPath(dir), "x".repeat(MAX_SIDECAR_BYTES + 16));
    expect(loadSidecar(dir)).toEqual({ version: 1, scenarios: {}, files: {} });
  });
});
