import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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

describe("screen", () => {
  it("lists screen revisions, sizes, checksums and use, and shows content", async () => {
    const list = await run(["screen", "list"], sandbox);
    expect(list.code).toBe(0);
    for (const header of ["NAME", "ORIGIN", "REV", "BYTES", "USED_BY", "SHA256"]) {
      expect(list.stdout).toContain(header);
    }
    expect(list.stdout).toContain("alpha-screen.txt");
    const shown = await run(["screen", "show", "alpha-screen.txt"], sandbox);
    expect(shown.stdout).toContain("Used by alpha");
    expect(shown.stdout.endsWith("Alpha screen\n")).toBe(true);
    const json = await run(["screen", "show", "alpha-screen.txt", "--json"], sandbox);
    expect(JSON.parse(json.stdout)).toMatchObject({
      name: "alpha-screen.txt", origin: "server", current_rev: 1, content: "Alpha screen\n",
      used_by: ["alpha"], sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(JSON.parse((await run(["screen", "list", "--json"], sandbox)).stdout)).toMatchObject({
      count: 1, screens: [{ name: "alpha-screen.txt", used_by: ["alpha"] }],
    });
  });

  it("uploads and updates names, bytes and digests, with warnings on stderr", async () => {
    const path = join(sandbox.dir, "beta-screen.txt");
    writeFileSync(path, "Beta screen\n");
    fake.state.screenWarnings = [{ code: "check-screen", field: "content", severity: "warning", message: "Review screen text." }];
    const result = await run(["screen", "upload", "beta-screen.txt"], sandbox);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/Uploaded beta-screen\.txt \(rev 1, 12 bytes, sha256=[0-9a-f]{12}\)/);
    expect(result.stderr).toContain("[WARN] check-screen (content)");
    expect(fake.lastRequest("PUT", "/api/screens/beta-screen.txt")?.body).toEqual({ content: "Beta screen\n" });
    writeFileSync(path, "Beta screen update\n");
    const update = await run(["screen", "upload", "--name", "beta-screen.txt", path, "--json"], sandbox);
    expect(update.code).toBe(0);
    expect(JSON.parse(update.stdout)).toMatchObject({
      name: "beta-screen.txt", current_rev: 2, size_bytes: 19, warnings: [{ code: "check-screen" }],
    });
    expect(update.stderr).toBe("");
  });

  it("previews a local upload and a deletion without sending either request", async () => {
    writeFileSync(join(sandbox.dir, "beta.txt"), "Beta\n");
    const up = await run(["screen", "upload", "beta.txt", "--name", "beta-screen.txt", "--dry-run", "--json"], sandbox);
    expect(up.code).toBe(0);
    expect(JSON.parse(up.stdout)).toEqual({ dry_run: true, name: "beta-screen.txt", size_bytes: 5 });
    const rm = await run(["--dry-run", "screen", "delete", "alpha-screen.txt", "--json"], sandbox);
    expect(rm.code).toBe(0);
    expect(JSON.parse(rm.stdout)).toEqual({ dry_run: true, name: "alpha-screen.txt" });
    expect(fake.requests).toHaveLength(0);
    expect(fake.state.screens.has("alpha-screen.txt")).toBe(true);
  });

  it("requires confirmation and sends a bodyless delete after consent", async () => {
    fake.state.screens.set("beta.txt", { content: "Beta\n", origin: "server", current_rev: 1 });
    expect((await run(["screen", "delete", "beta.txt"], sandbox)).code).toBe(1);
    expect(fake.lastRequest("DELETE", "/api/screens/beta.txt")).toBeUndefined();
    const deleted = await run(["screen", "delete", "beta.txt", "--yes", "--json"], sandbox);
    expect(deleted.code).toBe(0);
    expect(JSON.parse(deleted.stdout)).toMatchObject({ deleted: "beta.txt", current_rev: 1 });
    const request = fake.lastRequest("DELETE", "/api/screens/beta.txt");
    expect(request?.rawBody).toHaveLength(0);
    expect(request?.headers["content-type"]).toBeUndefined();
    expect(fake.state.screens.has("beta.txt")).toBe(false);
  });

  it("reports screen_in_use as exit 4 and retains the reference details", async () => {
    const args = ["screen", "delete", "--yes", "alpha-screen.txt"];
    const result = await run(args, sandbox);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("409 (screen_in_use)");
    const json = await run([...args, "--json"], sandbox);
    expect(json.code).toBe(4);
    expect(JSON.parse(json.stdout)).toMatchObject({ error: "screen_in_use", scenarios: ["alpha"], exit_code: 4 });
    expect(fake.state.screens.has("alpha-screen.txt")).toBe(true);
  });

  it.each(["../alpha.txt", "Alpha.txt", "alpha.txt\n", "alpha.json", "con.txt", "nul.txt", "com1.txt", "alpha.beta.txt", "alpha\\beta.txt"])(
    "rejects invalid target %j for every screen operation", async (name) => {
      writeFileSync(join(sandbox.dir, "beta.txt"), "Beta\n");
      for (const args of [["show", name], ["delete", name, "--yes"], ["upload", "beta.txt", "--name", name]]) {
        expect((await run(["screen", ...args], sandbox)).code).toBe(2);
      }
      expect(fake.requests).toHaveLength(0);
    },
  );

  it("rejects invalid local content on dry run", async () => {
    const path = join(sandbox.dir, "beta.txt");
    for (const [content, diagnostic] of [[" \n\t ", "contain text"], ["Beta\0", "control characters"], ["a".repeat(60_001), "60000"]] as const) {
      writeFileSync(path, content);
      const result = await run(["screen", "upload", path, "--dry-run"], sandbox);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(diagnostic);
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("handles empty lists, text-mode dry runs and deletes, missing show content, and 422 upload errors", async () => {
    fake.state.screens.clear();
    expect((await run(["screen", "list"], sandbox)).stdout).toBe("No screens found.\n");

    fake.state.screens.set("plain.txt", { content: "No trailing newline", origin: "server", current_rev: 1 });
    const shown = await run(["screen", "show", "plain.txt"], sandbox);
    expect(shown.code).toBe(0);
    expect(shown.stdout).not.toContain("Used by");
    expect(shown.stdout.endsWith("No trailing newline\n")).toBe(true);

    fake.state.scripted.set("GET /api/screens/plain.txt", { status: 200, body: { name: "plain.txt", origin: "server" } });
    const missingContent = await run(["screen", "show", "plain.txt"], sandbox);
    expect(missingContent.code).toBe(1);
    expect(missingContent.stderr).toContain("missing content for screen 'plain.txt'");
    fake.state.scripted.clear();

    const uploadPath = join(sandbox.dir, "plain.txt");
    writeFileSync(uploadPath, "Screen text\n");
    const dryUpload = await run(["screen", "upload", uploadPath, "--dry-run"], sandbox);
    expect(dryUpload.code).toBe(0);
    expect(dryUpload.stdout).toBe("Dry run: would upload screen 'plain.txt' (12 bytes).\n");

    fake.state.scripted.set("PUT /api/screens/plain.txt", {
      status: 422,
      body: { errors: [{ code: "bad-screen", message: "Invalid format." }], message: "Screen rejected." },
    });
    const invalidText = await run(["screen", "upload", uploadPath], sandbox);
    expect(invalidText.code).toBe(2);
    expect(invalidText.stderr).toContain("[ERROR] bad-screen: Invalid format.");
    expect(invalidText.stderr).toContain("Screen rejected.");
    const invalidJson = await run(["screen", "upload", uploadPath, "--json"], sandbox);
    expect(invalidJson.code).toBe(2);
    expect(JSON.parse(invalidJson.stdout)).toMatchObject({ message: "Screen rejected." });
    fake.state.scripted.clear();

    const dryDelete = await run(["screen", "delete", "plain.txt", "--dry-run"], sandbox);
    expect(dryDelete.code).toBe(0);
    expect(dryDelete.stdout).toBe("Dry run: would delete screen 'plain.txt'.\n");

    const deleted = await run(["screen", "delete", "plain.txt", "--yes"], sandbox);
    expect(deleted.code).toBe(0);
    expect(deleted.stdout).toBe("Deleted screen plain.txt.\n");
  });
});

describe("Git-managed screens", () => {
  beforeEach(() => {
    fake.state.screens.set("shared-screen.txt", { content: "From Git\n", origin: "git", current_rev: 1 });
  });

  it("refuses an upload under a Git screen's name as a collision (exit 4), keeping the Git content", async () => {
    const path = join(sandbox.dir, "capture.txt");
    writeFileSync(path, "Mine\n");
    const result = await run(["screen", "upload", path, "--name", "shared-screen.txt"], sandbox);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("HTTP 409 (git_screen_collision)");
    expect(fake.state.screens.get("shared-screen.txt")?.content).toBe("From Git\n");
  });

  it("refuses to delete one as read-only (exit 4)", async () => {
    const result = await run(["screen", "delete", "shared-screen.txt", "--yes"], sandbox);
    expect(result.code).toBe(4);
    expect(result.stderr).toContain("HTTP 409 (git_read_only)");
    expect(fake.state.screens.has("shared-screen.txt")).toBe(true);
  });

  it("checks authentication before prompting on screen delete and deduplicates identical 422 messages", async () => {
    const fresh = new Sandbox();
    try {
      const unauth = await run(["screen", "delete", "shared-screen.txt", "--server", fake.url], fresh);
      expect(unauth.code).toBe(3);
      expect(unauth.stderr).toContain("No API token configured.");
    } finally {
      fresh.cleanup();
    }

    const uploadPath = join(sandbox.dir, "dup.txt");
    writeFileSync(uploadPath, "Screen text\n");
    fake.state.scripted.set("PUT /api/screens/dup.txt", {
      status: 422,
      body: { errors: [{ code: "screen-budget", message: "Exceeds 60000 chars." }], message: "Exceeds 60000 chars." },
    });
    const dedup = await run(["screen", "upload", uploadPath], sandbox);
    expect(dedup.code).toBe(2);
    expect(dedup.stderr.match(/Exceeds 60000 chars\./g)).toHaveLength(1);
    fake.state.scripted.clear();
  });
});
