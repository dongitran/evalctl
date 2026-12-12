import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { addScenario } from "./helpers/fake-evaluation.js";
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

const PREVIEW = "/api/eval-requests/preview";
const REQUESTS = "/api/eval-requests";

describe("run", () => {
  it("resolves bare and qualified IDs in order and deduplicates --id and positional inputs", async () => {
    const result = await run(["--dry-run", "run", "alpha", "text:beta", "--id", "alpha, text:alpha", "--hub", "--json"], sandbox);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      dry_run: true, preview: { can_run: true, counts: { tests: 3, jobs: 2 }, parts: [{ lane: "voice", hub: true }, { lane: "text", hub: false }] },
    });
    expect(fake.requests.map(({ method, path }) => [method, path])).toEqual([["GET", "/api/catalogue"], ["POST", PREVIEW]]);
    expect(fake.lastRequest("POST", PREVIEW)?.body).toEqual({
      revision: fake.state.catalogue.revision, keys: ["voice:alpha", "text:alpha", "text:beta"], hub: true,
    });
    expect(fake.state.evalRequests.size).toBe(0);
  });

  it("filters bare IDs by lane, leaves qualified keys intact and reads default group IDs from the catalogue", async () => {
    addScenario(fake.state, "gamma", ["voice"]);
    const selected = await run(["run", "alpha", "text:beta", "--lane", "voice", "--group", "default", "--dry-run"], sandbox);
    expect(selected.code).toBe(0);
    expect(selected.stdout).toContain("Preview ");
    expect(selected.stdout).toContain("parts=3");
    expect(selected.stdout).toContain("[voice/Example Agent/group] alpha, gamma");
    expect(fake.lastRequest("POST", PREVIEW)?.body).toEqual({
      revision: fake.state.catalogue.revision, keys: ["voice:alpha", "text:beta"], hub: false, group: { ids: ["alpha", "gamma"] },
    });
  });

  describe("--group", () => {
    const callers = (): unknown => (fake.lastRequest("POST", PREVIEW)?.body as { group?: { ids?: string[] } } | undefined)?.group?.ids;

    it("sends the callers exactly as typed, across repeats and commas", async () => {
      for (const id of ["gamma", "delta"]) {
        addScenario(fake.state, id, ["voice"]);
      }
      const result = await run(["run", "--group", "alpha, gamma", "--group", "delta", "--dry-run"], sandbox);
      expect(result.code).toBe(0);
      expect(callers()).toEqual(["alpha", "gamma", "delta"]);
    });

    it("lets the server refuse a scenario named twice instead of quietly dropping the second", async () => {
      for (const id of ["gamma", "delta"]) {
        addScenario(fake.state, id, ["voice"]);
      }
      const three = await run(["run", "--group", "alpha,gamma,alpha", "--yes"], sandbox);
      expect(three.code).toBe(2);
      expect(three.stderr).toContain("a scenario is played by one caller only: alpha named twice");
      expect(callers()).toEqual(["alpha", "gamma", "alpha"]);
      const two = await run(["run", "--group", "alpha,alpha", "--dry-run"], sandbox);
      expect(two.code).toBe(2);
      expect(two.stderr).toContain("alpha named twice");
      expect(callers()).toEqual(["alpha", "alpha"]);
      expect(fake.state.evalRequests.size).toBe(0);
    });

    it.each([[","], [""], [" , "]])("refuses %j before contacting the server, and does not drop it beside other IDs", async (value) => {
      for (const argv of [["run", "--group", value], ["run", "alpha", "--group", value]]) {
        const result = await run(argv, sandbox);
        expect(result.code).toBe(2);
        expect(result.stderr).toContain("--group must list at least one scenario ID.");
      }
      expect(fake.requests).toEqual([]);
    });

    it("enforces the number of callers the catalogue offers, and that the test is offered at all", async () => {
      const notOffered = await run(["run", "--group", "alpha,beta", "--dry-run"], sandbox);
      expect(notOffered.code).toBe(2);
      expect(notOffered.stderr).toContain("not offered");
      for (const id of ["gamma", "delta", "epsilon", "zeta"]) {
        addScenario(fake.state, id, ["voice"]);
      }
      const one = await run(["run", "--group", "alpha", "--dry-run"], sandbox);
      expect(one.code).toBe(2);
      expect(one.stderr).toContain("1 callers: from 2 to 4 callers can call at once.");
      const five = await run(["run", "--group", "alpha,gamma,delta,epsilon,zeta", "--dry-run"], sandbox);
      expect(five.code).toBe(2);
      expect(five.stderr).toContain("5 callers: from 2 to 4 callers can call at once.");
      const four = await run(["run", "--group", "alpha,gamma,delta,epsilon", "--dry-run", "--json"], sandbox);
      expect(four.code).toBe(0);
      expect(JSON.parse(four.stdout)).toMatchObject({ preview: { counts: { tests: 1, voice_calls: 4 } } });
    });
  });

  it("uses a UUID idempotency key, shows an absolute link and preserves the API URL in JSON", async () => {
    const started = await run(["run", "text:alpha"], sandbox, {
      tty: [{ waitFor: "Launch eval request (1 part(s))? [y/N]: ", send: "yes\n" }],
    });
    expect(started.code).toBe(0);
    const id = [...fake.state.evalRequests.keys()][0];
    expect(id).toBeDefined();
    expect(started.stdout).toContain(`${fake.url}/#/eval-request/${id ?? ""}`);
    const first = fake.lastRequest("POST", REQUESTS);
    expect(first?.headers["idempotency-key"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(first?.body).toEqual({ preview_id: [...fake.state.previews.keys()][0] });
    const json = await run(["run", "--id", "text:beta", "--yes", "--json"], sandbox);
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({
      request: { id: expect.stringMatching(/^[0-9a-f]{32}$/), url: expect.stringMatching(/^\/#\/eval-request\//) },
    });
    expect(fake.lastRequest("POST", REQUESTS)?.headers["idempotency-key"]).not.toBe(first?.headers["idempotency-key"]);
  });

  it("does not launch on blocked previews, declined confirmation or invalid arguments", async () => {
    fake.state.runBlocked = { error: "run_not_granted", message: "Starting runs is restricted." };
    const blocked = await run(["run", "alpha", "--yes", "--dry-run", "--json"], sandbox);
    expect(blocked.code).toBe(3);
    expect(JSON.parse(blocked.stdout)).toMatchObject({ ok: false, can_run: false, run_blocked: { error: "run_not_granted" } });
    fake.state.runBlocked = { error: "writer_unavailable", message: "Starting runs is unavailable." };
    const offline = await run(["run", "alpha", "--yes"], sandbox);
    expect(offline.code).toBe(1);
    expect(offline.stderr).toContain("writer_unavailable");
    fake.state.runBlocked = null;
    expect((await run(["run", "alpha"], sandbox)).stderr).toContain("Confirmation requires --yes when stdin is not a terminal.");
    expect((await run(["run"], sandbox)).code).toBe(2);
    expect((await run(["run", "alpha", "--wait", "--timeout", "NaN"], sandbox)).code).toBe(2);
    expect(fake.state.evalRequests.size).toBe(0);
    expect(fake.lastRequest("POST", REQUESTS)).toBeUndefined();
  });

  it.each([["passed", 0], ["failed", 5], ["competing_pipelines", 5]] as const)(
    "waits for polling to settle as %s and exits %s", async (outcome, exitCode) => {
      fake.state.outcome = outcome;
      const result = await run(["run", "text:alpha", "--yes", "--wait", "--poll-interval", "0.01", "--timeout", "2", "--json"], sandbox);
      expect(result.code).toBe(exitCode);
      const item = outcome === "competing_pipelines"
        ? { key: "text:alpha", state: "unconfirmed", reason: "competing_pipelines", verdict: null }
        : { key: "text:alpha", state: "done", verdict: outcome };
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: exitCode === 0, result: { items: [item] } });
      expect([...fake.state.evalRequests.values()][0]?.polls).toBe(2);
    },
  );

  it("prints the latest table and exits 5 when the wait times out", async () => {
    fake.state.settleAfterPolls = 100;
    const result = await run(["run", "text:alpha", "--yes", "--wait", "--timeout", "0.4"], sandbox);
    expect(result.code).toBe(5);
    expect(result.stdout).toContain("Eval Request");
    expect(result.stdout).toContain("text:alpha");
    expect(result.stdout).toContain("running");
    expect(result.stderr).toContain("Timed out after 0.4s");
    expect(fake.state.evalRequests.size).toBe(1);
  });

  it("exits 3 when the sign-in is lost while waiting, and still removes its interrupt handler", async () => {
    let polls = 0;
    const fetchFn: typeof fetch = (input, init) => {
      if (init?.method === "GET" && new URL(String(input)).pathname.startsWith(REQUESTS + "/")) {
        polls += 1;
        fake.state.tokens.clear();
      }
      return fetch(input, init);
    };
    const original = process.listenerCount("SIGINT");
    const result = await run(["run", "text:alpha", "--yes", "--wait", "--poll-interval", "0.01"], sandbox, { clientOptions: { fetchFn } });
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("HTTP 401");
    expect(polls).toBe(1);
    expect(process.listenerCount("SIGINT")).toBe(original);
  });

  it("exits 3 when the account has no readable evaluation channel, without previewing anything", async () => {
    fake.state.catalogue = { revision: null };
    const result = await run(["run", "text:alpha", "--yes"], sandbox);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("No readable evaluation channel");
    expect(fake.lastRequest("POST", PREVIEW)).toBeUndefined();
  });

  it.each([["preview_missing"], ["preview_expired"]])("reports %s as a conflict (4), telling the person to review the selection again", async (code) => {
    fake.state.scripted.set(`POST ${REQUESTS}`, { status: 409, body: { error: code, message: "Review the selection again." } });
    const result = await run(["run", "text:alpha", "--yes", "--json"], sandbox);
    expect(result.code).toBe(4);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: code, exit_code: 4 });
  });

  it("handles SIGINT during a poll without cancelling the server request", async () => {
    const fetchFn: typeof fetch = (input, init) => {
      if (init?.method === "GET" && new URL(String(input)).pathname.startsWith(REQUESTS + "/")) {
        process.emit("SIGINT");
      }
      return fetch(input, init);
    };
    const original = process.listenerCount("SIGINT");
    const result = await run(["run", "text:alpha", "--yes", "--wait"], sandbox, { clientOptions: { fetchFn } });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Interrupted while waiting for eval request");
    expect(result.stderr).toContain("continues running");
    expect(process.listenerCount("SIGINT")).toBe(original);
    expect(fake.state.evalRequests.size).toBe(1);
    expect(fake.requests.some(({ method }) => method === "DELETE")).toBe(false);
  });

  it("handles bare IDs missing a requested lane, sparse previews, blocked strings, malformed server IDs, and wait edge cases", async () => {
    // Bare ID `beta` only exists in text lane; requesting --lane voice synthesizes `voice:beta` for server validation.
    const wrongLane = await run(["run", "beta", "--lane", "voice", "--dry-run"], sandbox);
    expect(wrongLane.code).toBe(2);
    expect(fake.lastRequest("POST", PREVIEW)?.body).toMatchObject({ keys: ["voice:beta"] });

    // Unknown bare ID passes through unchanged for server rejection.
    const unknownBare = await run(["run", "nonexistent", "--dry-run"], sandbox);
    expect(unknownBare.code).toBe(2);
    expect(fake.lastRequest("POST", PREVIEW)?.body).toMatchObject({ keys: ["nonexistent"] });

    // Sparse preview with missing estimated_s and string run_blocked / bundle_dispatch_not_configured.
    fake.state.scripted.set(`POST ${PREVIEW}`, {
      status: 200,
      body: {
        preview_id: "p1",
        revision: "abcdef0123456789",
        place: { community: "acme", channel: "evals" },
        counts: { sparse: true },
        parts: [{ lane: "text", twin: "Example Agent", mode: "single", ids: ["alpha"], hub: false, estimated_s: null }],
        can_run: false,
        run_blocked: "Maintenance window active.",
      },
    });
    const sparseBlocked = await run(["run", "text:alpha", "--dry-run"], sandbox);
    expect(sparseBlocked.code).toBe(3);
    expect(sparseBlocked.stdout).toContain("estimated=unknown (sparse)");
    expect(sparseBlocked.stdout).toContain("est=unknown");
    expect(sparseBlocked.stderr).toContain("Maintenance window active.");

    fake.state.scripted.set(`POST ${PREVIEW}`, {
      status: 200,
      body: {
        preview_id: "p2",
        revision: "abcdef0123456789",
        place: { community: "acme", channel: "evals" },
        counts: { sparse: false },
        parts: [{ lane: "text", twin: "Example Agent", mode: "single", ids: ["alpha"], hub: false }],
        can_run: false,
        run_blocked: { error: "bundle_dispatch_not_configured", message: "Dispatch disabled." },
      },
    });
    const noDispatch = await run(["run", "text:alpha", "--dry-run"], sandbox);
    expect(noDispatch.code).toBe(1);
    expect(noDispatch.stdout).toContain("estimated=unknown\n");
    expect(noDispatch.stderr).toContain("bundle_dispatch_not_configured");

    // Missing preview_id from server.
    fake.state.scripted.set(`POST ${PREVIEW}`, {
      status: 200,
      body: { revision: "abcdef0123456789", parts: [], can_run: true },
    });
    const noPreviewId = await run(["run", "text:alpha", "--yes"], sandbox);
    expect(noPreviewId.code).toBe(1);
    expect(noPreviewId.stderr).toContain("missing the evaluation preview ID");
    fake.state.scripted.clear();

    // Malformed request ID from launch endpoint.
    fake.state.scripted.set(`POST ${REQUESTS}`, { status: 202, body: { id: "not-hex-32" } });
    const badReqId = await run(["run", "text:alpha", "--yes"], sandbox);
    expect(badReqId.code).toBe(1);
    expect(badReqId.stderr).toContain("missing a valid evaluation request ID");
    fake.state.scripted.clear();

    // Settled text-mode wait (passed and failed).
    fake.state.outcome = "passed";
    const waitTextPass = await run(["run", "text:alpha", "--yes", "--wait", "--poll-interval", "0.01", "--timeout", "2"], sandbox);
    expect(waitTextPass.code).toBe(0);
    expect(waitTextPass.stdout).toContain("Eval Request");
    expect(waitTextPass.stdout).toContain("passed");

    // Timeout under --json while a slow poll is in flight (hits pollDeadline abort + JSON timed_out output).
    fake.state.settleAfterPolls = 100;
    const slowFetch: typeof fetch = (input, init) => {
      if (init?.method === "GET" && new URL(String(input)).pathname.startsWith(`${REQUESTS}/`)) {
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason ?? new Error("aborted")), { once: true });
        });
      }
      return fetch(input, init);
    };
    const waitJsonTimeout = await run(["run", "text:alpha", "--yes", "--wait", "--timeout", "0.05", "--json"], sandbox, {
      clientOptions: { fetchFn: slowFetch },
    });
    expect(waitJsonTimeout.code).toBe(5);
    expect(JSON.parse(waitJsonTimeout.stdout)).toMatchObject({
      ok: false,
      error: "timed_out",
      timed_out: true,
      request_id: expect.stringMatching(/^[0-9a-f]{32}$/),
      message: expect.stringContaining("Timed out after 0.05s"),
      result: null,
      exit_code: 5,
    });

    // SIGINT under --json.
    const sigintFetch: typeof fetch = (input, init) => {
      if (init?.method === "GET" && new URL(String(input)).pathname.startsWith(`${REQUESTS}/`)) {
        process.emit("SIGINT");
      }
      return fetch(input, init);
    };
    const waitJsonSigint = await run(["run", "text:alpha", "--yes", "--wait", "--json"], sandbox, {
      clientOptions: { fetchFn: sigintFetch },
    });
    expect(waitJsonSigint.code).toBe(1);
    expect(JSON.parse(waitJsonSigint.stdout)).toMatchObject({
      ok: false,
      error: "interrupted",
      interrupted: true,
      request_id: expect.stringMatching(/^[0-9a-f]{32}$/),
      exit_code: 1,
    });
  });

  it("retries up to 3 transient poll failures, honors Retry-After, avoids 429 amplification, and preserves request_id on poll failure", async () => {
    const waits: number[] = [];
    const sleepFn = (ms: number): Promise<void> => {
      waits.push(ms);
      return Promise.resolve();
    };

    // 1. Recover after 3 consecutive transient errors (502, 503 with Retry-After, ECONNRESET), then settle passed.
    let pollCount = 0;
    const recoverFetch: typeof fetch = (input, init) => {
      if (init?.method === "GET" && new URL(String(input)).pathname.startsWith(`${REQUESTS}/`)) {
        pollCount += 1;
        if (pollCount === 1) {
          return Promise.resolve(new Response("Bad Gateway", { status: 502, headers: { "content-type": "text/plain" } }));
        }
        if (pollCount === 2) {
          return Promise.resolve(new Response(JSON.stringify({ error: "unavailable", message: "Busy" }), {
            status: 503, headers: { "content-type": "application/json", "retry-after": "6" },
          }));
        }
        if (pollCount === 3) {
          return Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }));
        }
      }
      return fetch(input, init);
    };
    fake.state.settleAfterPolls = 1;
    fake.state.outcome = "passed";
    const recovered = await run(["run", "text:alpha", "--yes", "--wait", "--poll-interval", "1", "--timeout", "120", "--json"], sandbox, {
      clientOptions: { fetchFn: recoverFetch },
      sleepFn,
    });
    expect(recovered.code).toBe(0);
    expect(pollCount).toBe(5);
    expect(waits).toEqual([1000, 6000, 4000, 1000]);

    // 2. Exhaustion after 4 consecutive 429s must send exactly 4 poll requests (zero 3x amplification) and preserve request_id in JSON.
    let ratePolls = 0;
    const rate429Fetch: typeof fetch = (input, init) => {
      if (init?.method === "GET" && new URL(String(input)).pathname.startsWith(`${REQUESTS}/`)) {
        ratePolls += 1;
        return Promise.resolve(new Response(JSON.stringify({ error: "rate_limited", message: "Slow down" }), {
          status: 429, headers: { "content-type": "application/json", "retry-after": "1" },
        }));
      }
      return fetch(input, init);
    };
    const exhausted = await run(["run", "text:alpha", "--yes", "--wait", "--poll-interval", "1", "--timeout", "120", "--json"], sandbox, {
      clientOptions: { fetchFn: rate429Fetch },
      sleepFn: () => Promise.resolve(),
    });
    expect(exhausted.code).toBe(1);
    expect(ratePolls).toBe(4);
    expect(JSON.parse(exhausted.stdout)).toMatchObject({
      ok: false,
      error: "rate_limited",
      request_id: expect.stringMatching(/^[0-9a-f]{32}$/),
      request: { id: expect.stringMatching(/^[0-9a-f]{32}$/) },
      result: null,
      exit_code: 1,
    });

    // 3. Non-retryable 401 fails on poll #1 and preserves request_id in JSON and status hint in text.
    let authPolls = 0;
    const authFetch: typeof fetch = (input, init) => {
      if (init?.method === "GET" && new URL(String(input)).pathname.startsWith(`${REQUESTS}/`)) {
        authPolls += 1;
        return Promise.resolve(new Response(JSON.stringify({ error: "sign_in_required", message: "Expired." }), {
          status: 401, headers: { "content-type": "application/json" },
        }));
      }
      return fetch(input, init);
    };
    const authLost = await run(["run", "text:alpha", "--yes", "--wait", "--json"], sandbox, {
      clientOptions: { fetchFn: authFetch },
      sleepFn: () => Promise.resolve(),
    });
    expect(authLost.code).toBe(3);
    expect(authPolls).toBe(1);
    expect(JSON.parse(authLost.stdout)).toMatchObject({
      ok: false,
      error: "sign_in_required",
      request_id: expect.stringMatching(/^[0-9a-f]{32}$/),
      exit_code: 3,
    });
  });

  it("rejects non-positive poll-interval/timeout, empty --id, bad --limit/--offset, and insufficient server default group", async () => {
    for (const bad of ["0", "-5", "NaN", "Infinity", "0x10", "", `${"1".repeat(50_000)}x`]) {
      expect((await run(["run", "alpha", "--wait", `--poll-interval=${bad}`], sandbox)).code, `poll=${bad.slice(0, 16)}`).toBe(2);
      expect((await run(["run", "alpha", "--wait", `--timeout=${bad}`], sandbox)).code, `timeout=${bad.slice(0, 16)}`).toBe(2);
    }
    expect((await run(["run", "--id", ""], sandbox)).code).toBe(2);
    expect((await run(["run", "--group", "alpha,gamma", "--id", " , "], sandbox)).code).toBe(2);
    expect((await run(["runs", "--limit=0"], sandbox)).code).toBe(2);
    expect((await run(["runs", "--limit=-1"], sandbox)).code).toBe(2);
    expect((await run(["runs", "--offset=-1"], sandbox)).code).toBe(2);

    fake.state.scripted.set("GET /api/catalogue", {
      status: 200,
      body: {
        revision: fake.state.catalogue.revision,
        variants: [],
        group: { ids: ["alpha"], defaults: ["alpha"], min_callers: 2, max_callers: 3 },
      },
    });
    const smallDefault = await run(["run", "--group", "default", "--dry-run"], sandbox);
    expect(smallDefault.code).toBe(2);
    expect(smallDefault.stderr).toContain("fewer than the minimum 2");
    fake.state.scripted.clear();
  });

  it("renders error case counts in run status and overlap notice in request status", async () => {
    const reqId = "abcdef0123456789abcdef0123456789";
    fake.state.scripted.set(`GET ${REQUESTS}/${reqId}`, {
      status: 200,
      body: {
        id: reqId,
        revision: "abcdef01",
        overlap: true,
        items: [{ key: "text:alpha", state: "done", verdict: "passed", ci: "success", reason: null, report: { run: "gl-1" } }],
      },
    });
    expect((await run(["status", reqId], sandbox)).stdout).toContain("overlap with a newer retry attempt");

    fake.state.scripted.set("GET /api/runs/err-run", {
      status: 200,
      body: { id: "err-run", lane: "text", status: "failed", title: "Err", summary: { passed: 1, failed: 0, incomplete: 0, error: 2, total: 3 } },
    });
    expect((await run(["status", "err-run"], sandbox)).stdout).toContain("error=2");
  });
});

describe("runs and status", () => {
  it("applies filters, shows run summaries and dispatches request IDs separately from run IDs", async () => {
    const options = ["runs", "--lane", "text", "--status", "passed", "--search", "Alpha", "--limit", "1", "--offset", "0"];
    const listed = await run(options, sandbox);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("RUN_ID");
    expect(listed.stdout).toContain("run-0001");
    expect(listed.stdout).not.toContain("run/0002");
    expect(fake.lastRequest("GET", "/api/runs")?.query).toEqual({ lane: "text", status: "passed", q: "Alpha", limit: "1", offset: "0" });
    expect(JSON.parse((await run([...options, "--json"], sandbox)).stdout)).toMatchObject({ runs: [{ id: "run-0001" }] });

    const runView = await run(["status", "run/0002"], sandbox);
    expect(runView.code).toBe(0);
    expect(runView.stdout).toContain("Run run/0002");
    expect(runView.stdout).toContain("CASE_ID");
    expect(fake.lastRequest("GET", "/api/runs/run%2F0002")).toBeDefined();

    expect((await run(["run", "text:beta", "--yes"], sandbox)).code).toBe(0);
    const id = [...fake.state.evalRequests.keys()][0] ?? "";
    const requestView = await run(["status", id, "--json"], sandbox);
    expect(requestView.code).toBe(0);
    expect(JSON.parse(requestView.stdout)).toMatchObject({ id, items: [{ key: "text:beta", state: "running" }] });
    expect(fake.lastRequest("GET", `${REQUESTS}/${id}`)).toBeDefined();
    const human = await run(["status", id], sandbox);
    expect(human.stdout).toContain("Eval Request");
    expect(human.stdout).toContain("VERDICT");
  });

  it("validates integer filters, prints empty run lists, rejects invalid status IDs, and renders parts-only or flat run views", async () => {
    expect((await run(["runs", "--limit", "abc"], sandbox)).code).toBe(2);
    expect((await run(["runs", "--offset", "1.5"], sandbox)).code).toBe(2);
    expect((await run(["runs", "--limit", "9007199254740993"], sandbox)).code).toBe(2);

    fake.state.runs.clear();
    expect((await run(["runs"], sandbox)).stdout).toBe("No runs found.\n");

    for (const badId of ["", "   ", ".", ".."]) {
      const bad = await run(["status", badId], sandbox);
      expect(bad.code).toBe(2);
      expect(bad.stderr).toContain("Pass an evaluation request ID or run ID.");
    }

    const reqId = "0123456789abcdef0123456789abcdef";
    fake.state.scripted.set(`GET ${REQUESTS}/${reqId}`, {
      status: 200,
      body: {
        id: reqId,
        revision: "abcdef01",
        items: [],
        parts: [{ lane: "voice", mode: "single", state: "submitted", detail: "queued" }],
      },
    });
    const partsOnly = await run(["status", reqId], sandbox);
    expect(partsOnly.code).toBe(0);
    expect(partsOnly.stdout).toContain("LANE");
    expect(partsOnly.stdout).toContain("submitted");

    fake.state.scripted.set("GET /api/runs/flat-run", {
      status: 200,
      body: { id: "flat-run", lane: "text", status: "passed", title: "Flat", summary: { passed: 1, total: 1 } },
    });
    const flatRun = await run(["status", "flat-run"], sandbox);
    expect(flatRun.code).toBe(0);
    expect(flatRun.stdout).toContain("Run flat-run (text, status=passed)");
    expect(flatRun.stdout).not.toContain("CASE_ID");
  });
});

describe("run with tests of your own", () => {
  const YAML = [
    "id: my-idea",
    "title: My idea",
    "family: qa",
    "twin: Example Agent",
    "opening: Hi Example Agent, how does this rule behave?",
    "scenario: A caller asks one focused question.",
    "expected_outcome: The twin answers it.",
    "",
  ].join("\n");

  const write = (name: string, text: string): string => {
    const path = join(sandbox.dir, name);
    writeFileSync(path, text);
    return path;
  };
  const sentBody = (): Record<string, unknown> => (fake.lastRequest("POST", PREVIEW)?.body ?? {}) as Record<string, unknown>;

  it("sends a file as the test to run, in the lane asked for, and shows the IDs the server gave it", async () => {
    write("idea.yaml", YAML);
    const result = await run(["run", "--file", "idea.yaml", "--lane", "text", "--dry-run"], sandbox);
    expect(result.code).toBe(0);
    expect(sentBody()).toEqual({ revision: fake.state.catalogue.revision, hub: false, inline: [YAML], lane: "text" });
    expect(result.stdout).toContain("Sent    adhoc-my-idea-0001 — not stored");
    expect(fake.state.evalRequests.size).toBe(0);
  });

  it("takes the test as text, and reads one from standard input", async () => {
    const typed = await run(["run", "--text", YAML, "--dry-run", "--json"], sandbox);
    expect(typed.code).toBe(0);
    expect(sentBody()["inline"]).toEqual([YAML]);
    expect(JSON.parse(typed.stdout)).toMatchObject({ dry_run: true, preview: { inline: { ids: ["adhoc-my-idea-0001"] } } });

    const piped = await run(["run", "--file", "-", "--dry-run"], sandbox, { stdin: YAML });
    expect(piped.code).toBe(0);
    expect(sentBody()["inline"]).toEqual([YAML]);
  });

  it("keeps the files first and the texts after them, so the order the server names them in is the order given", async () => {
    write("one.yaml", YAML);
    const second = YAML.replace("id: my-idea", "id: other-idea");
    const result = await run(["run", "--text", second, "--file", "one.yaml", "--dry-run"], sandbox);
    expect(result.code).toBe(0);
    expect(sentBody()["inline"]).toEqual([YAML, second]);
    expect(result.stdout).toContain("adhoc-my-idea-0001, adhoc-other-idea-0002");
  });

  it("sends the captures a test names and the warnings the person accepted", async () => {
    write("idea.yaml", YAML);
    write("flow.txt", "Step 1 Submit\nStep 2 Approve\n");
    const result = await run(
      ["run", "--file", "idea.yaml", "--screen", "flow.txt", "--ack", "check-title,check-reference", "--dry-run"], sandbox);
    expect(result.code).toBe(0);
    expect(sentBody()).toMatchObject({
      screens: { "flow.txt": "Step 1 Submit\nStep 2 Approve\n" }, ack_warnings: ["check-title", "check-reference"],
    });
    expect(result.stdout).toContain("(captures: flow.txt)");
  });

  it("refuses the mixtures that would mean two different runs", async () => {
    write("idea.yaml", YAML);
    const withIds = await run(["run", "alpha", "--file", "idea.yaml"], sandbox);
    expect(withIds.code).toBe(2);
    expect(withIds.stderr).toContain("Run the tests you send, or the catalogue's, not both at once.");

    const withGroup = await run(["run", "--text", YAML, "--group", "alpha,beta"], sandbox);
    expect(withGroup.code).toBe(2);

    const lonelyScreen = await run(["run", "alpha", "--screen", "flow.txt"], sandbox);
    expect(lonelyScreen.code).toBe(2);
    expect(lonelyScreen.stderr).toContain("--screen and --ack belong to a run of tests you send");

    const nothing = await run(["run"], sandbox);
    expect(nothing.code).toBe(2);
    expect(nothing.stderr).toContain("--file or --text");
    expect(fake.requests.length).toBe(0);
  });

  it("refuses a capture it could not name, two captures of one name, an empty test and a second read of standard input", async () => {
    write("idea.yaml", YAML);
    write("Flow Chart.txt", "x\n");
    const badName = await run(["run", "--file", "idea.yaml", "--screen", "Flow Chart.txt"], sandbox);
    expect(badName.code).toBe(2);
    expect(badName.stderr).toContain("named like invoice-view.txt");

    write("flow.txt", "x\n");
    const twice = await run(["run", "--file", "idea.yaml", "--screen", "flow.txt", "--screen", "flow.txt"], sandbox);
    expect(twice.code).toBe(2);
    expect(twice.stderr).toContain("Two captures are both called flow.txt");

    const empty = await run(["run", "--text", "   "], sandbox);
    expect(empty.code).toBe(2);
    expect(empty.stderr).toContain("Test 1 is empty.");

    const twoReads = await run(["run", "--file", "-", "--text", "-"], sandbox, { stdin: YAML });
    expect(twoReads.code).toBe(2);
    expect(twoReads.stderr).toContain("Standard input can only be read once");
    expect(fake.requests.length).toBe(0);
  });

  it("launches what it previewed and reports the request", async () => {
    write("idea.yaml", YAML);
    const result = await run(["run", "--file", "idea.yaml", "--lane", "text", "--yes"], sandbox);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/Launched eval request [0-9a-f]{32}/);
    expect(fake.requests.map(({ method, path }) => [method, path])).toEqual([
      ["GET", "/api/catalogue"], ["POST", PREVIEW], ["POST", REQUESTS],
    ]);
    expect(fake.state.evalRequests.size).toBe(1);
  });

  it("says so when the dashboard runs no tests sent with the request", async () => {
    fake.state.adhocRuns = false;
    const result = await run(["run", "--text", YAML, "--dry-run"], sandbox);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("runs no tests sent with the request");
    expect(fake.state.evalRequests.size).toBe(0);
  });
});
