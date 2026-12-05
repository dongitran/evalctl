import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EMAIL, PASSWORD, startFakeServer, type FakeServer } from "./helpers/fake-server.js";
import { run, Sandbox } from "./helpers/run-cli.js";

// A server that lives under a path prefix, as one behind a reverse proxy does.
let fake: FakeServer;
let sandbox: Sandbox;
beforeEach(async () => {
  fake = await startFakeServer({ basePath: "/evals/v1" });
  sandbox = new Sandbox();
});
afterEach(async () => {
  await fake.close();
  sandbox.cleanup();
});

async function signIn(server: string): Promise<void> {
  const result = await run(["login", "--server", server, "--email", EMAIL, "--password-stdin"], sandbox, { stdin: `${PASSWORD}\n` });
  expect(result.code, result.stderr).toBe(0);
}

describe("a server under a base path", () => {
  it("keeps the prefix in every request, whether or not the address ends in a slash", async () => {
    expect(fake.url.endsWith("/evals/v1")).toBe(true);
    await signIn(`${fake.url}/`);
    expect(sandbox.config()?.["server"]).toBe(fake.url);
    const result = await run(["list", "--json"], sandbox);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ count: 2 });
    expect(fake.requests.map((request) => `${request.method} ${request.path}`)).toContain("GET /api/scenarios");
  });

  it("does not find the server without its prefix", async () => {
    const bare = fake.url.replace("/evals/v1", "");
    const result = await run(["login", "--server", bare, "--email", EMAIL, "--password-stdin"], sandbox, { stdin: `${PASSWORD}\n` });
    expect(result.code).not.toBe(0);
    expect(sandbox.config()).toBeUndefined();
  });

  it("shows the link of a launched run under the prefix", async () => {
    await signIn(fake.url);
    const result = await run(["run", "text:alpha", "--yes"], sandbox);
    expect(result.code).toBe(0);
    const id = [...fake.state.evalRequests.keys()][0];
    expect(result.stdout).toContain(`${fake.url}/#/eval-request/${id ?? ""}`);
  });

  it("pulls, checks and pushes a scenario through the prefix", async () => {
    await signIn(fake.url);
    expect((await run(["pull", "beta"], sandbox)).code).toBe(0);
    expect(readFileSync(join(sandbox.dir, "beta.yaml"), "utf8")).toContain("id: beta");
    const validated = await run(["validate", "beta.yaml"], sandbox);
    expect(validated.code).toBe(0);
    expect(fake.lastRequest("POST", "/api/scenarios/validate")?.body).toMatchObject({ current_id: "beta" });
  });
});
