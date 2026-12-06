import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ApiClient, MAX_RATE_LIMIT_RETRIES, MAX_RETRY_SLEEP_MS, describeNonJson, retryDelayMs } from "../src/client.js";
import { CliError, EXIT_AUTH, EXIT_CONFLICT, EXIT_RUNTIME, EXIT_VALIDATION, errorToJson, exitCodeForStatus } from "../src/errors.js";
import { withOutputSinks } from "../src/output.js";
import { CaptureStream } from "./helpers/run-cli.js";
import { VERSION } from "../src/version.js";
import { startFakeServer, type FakeServer } from "./helpers/fake-server.js";

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

type Responder = (req: IncomingMessage, res: ServerResponse, seen: Seen[]) => void;

let servers: Server[] = [];
let fakes: FakeServer[] = [];

afterEach(async () => {
  await Promise.all(fakes.map((fake) => fake.close()));
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })));
  servers = [];
  fakes = [];
});

async function serve(responder: Responder): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
      responder(req, res, seen);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

async function fake(): Promise<FakeServer> {
  const server = await startFakeServer();
  fakes.push(server);
  return server;
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(text);
};

async function failure(promise: Promise<unknown>): Promise<CliError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    return err as CliError;
  }
  throw new Error("expected the request to fail");
}

describe("exitCodeForStatus", () => {
  it.each([
    [401, EXIT_AUTH],
    [403, EXIT_AUTH],
    [409, EXIT_CONFLICT],
    [428, EXIT_CONFLICT],
    [400, EXIT_VALIDATION],
    [422, EXIT_VALIDATION],
    [404, EXIT_RUNTIME],
    [429, EXIT_RUNTIME],
    [500, EXIT_RUNTIME],
    [503, EXIT_RUNTIME],
  ])("maps HTTP %i to exit code %i", (status, code) => {
    expect(exitCodeForStatus(status)).toBe(code);
  });
});

describe("request headers", () => {
  it("identifies itself and never sends browser origin headers or a branded version header", async () => {
    const { url, seen } = await serve((_req, res) => json(res, 200, { ok: true }));
    const client = new ApiClient(url, "tok_example123");
    const { status, body } = await client.request("GET", "/api/me");
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true });

    const headers = seen[0]?.headers ?? {};
    expect(headers["accept"]).toBe("application/json");
    expect(headers["authorization"]).toBe("Bearer tok_example123");
    expect(headers["user-agent"]).toBe(`evalctl/${VERSION} (node/${process.versions.node}; ${process.platform})`);
    expect(headers).not.toHaveProperty("origin");
    expect(headers).not.toHaveProperty("sec-fetch-site");
    expect(Object.keys(headers).filter((name) => /^x-.*min-version$/i.test(name))).toEqual([]);
    expect(headers).not.toHaveProperty("content-type");
    expect(headers).not.toHaveProperty("content-length");
  });

  it("does not send the token when authentication is not wanted", async () => {
    const { url, seen } = await serve((_req, res) => json(res, 200, { status: "ok" }));
    await new ApiClient(url, "tok_example123").request("GET", "/healthz", { requireAuth: false });
    expect(seen[0]?.headers).not.toHaveProperty("authorization");
  });

  it("refuses to run without a token when one is required", async () => {
    const { url, seen } = await serve((_req, res) => json(res, 200, {}));
    const err = await failure(new ApiClient(url, null).request("GET", "/api/me"));
    expect(err.exitCode).toBe(EXIT_AUTH);
    expect(err.payload).toMatchObject({ error: "not_logged_in" });
    expect(seen).toHaveLength(0);
  });

  it("refuses a caller that tries to add a browser origin header", async () => {
    const { url } = await serve((_req, res) => json(res, 200, {}));
    const client = new ApiClient(url, "tok_example123");
    await expect(client.request("GET", "/api/me", { headers: { Origin: "https://eval.example.com" } })).rejects.toThrow(/never sends/);
    await expect(client.request("GET", "/api/me", { headers: { "Sec-Fetch-Site": "same-origin" } })).rejects.toThrow(/never sends/);
  });

  it("passes caller headers such as If-Match through", async () => {
    const { url, seen } = await serve((_req, res) => json(res, 200, {}));
    await new ApiClient(url, "tok_example123").request("PUT", "/x", { jsonBody: {}, headers: { "If-Match": '"alpha-r1"' } });
    expect(seen[0]?.headers["if-match"]).toBe('"alpha-r1"');
  });

  it("is accepted by a server that enforces the real wire rules", async () => {
    const server = await fake();
    const client = new ApiClient(server.url, null);
    const { status } = await client.request("GET", "/healthz", { requireAuth: false });
    expect(status).toBe(200);
    const login = await client.request("POST", "/api/tokens", {
      requireAuth: false,
      jsonBody: { email: "qa@example.com", password: "correct-horse-battery" },
    });
    expect(login.status).toBe(201);
    expect(server.requests.every((request) => request.headers.origin === undefined && request.headers["sec-fetch-site"] === undefined)).toBe(true);
  });
});

describe("request bodies", () => {
  it("serializes once and sends exact UTF-8 bytes with a matching Content-Length", async () => {
    const { url, seen } = await serve((_req, res) => json(res, 200, {}));
    const payload = { text: "café € \u{1F600}", n: 1 };
    await new ApiClient(url, "tok_example123").request("POST", "/api/scenarios/validate", { jsonBody: payload });
    const request = seen[0];
    expect(request?.headers["content-type"]).toBe("application/json");
    expect(request?.headers["transfer-encoding"]).toBeUndefined();
    expect(request?.headers["content-length"]).toBe(String(Buffer.byteLength(JSON.stringify(payload), "utf8")));
    expect(Number(request?.headers["content-length"])).toBeGreaterThan(JSON.stringify(payload).length);
    expect(JSON.parse(request?.body.toString("utf8") ?? "")).toEqual(payload);
  });

  it("sends an empty JSON object as a real body", async () => {
    const { url, seen } = await serve((_req, res) => json(res, 200, {}));
    await new ApiClient(url, "tok_example123").request("POST", "/api/tokens/revoke-all", { jsonBody: {} });
    expect(seen[0]?.body.toString()).toBe("{}");
    expect(seen[0]?.headers["content-length"]).toBe("2");
  });

  it("builds the query string and skips empty values", async () => {
    const { url, seen } = await serve((_req, res) => json(res, 200, {}));
    await new ApiClient(url, "tok_example123").request("GET", "/api/scenarios", {
      query: { origin: "git", tag: undefined, q: "", status: null, limit: 5, search: "a b&c" },
    });
    expect(seen[0]?.url).toBe("/api/scenarios?origin=git&limit=5&search=a+b%26c");
  });

  it("keeps a base path in the server URL", async () => {
    const { url, seen } = await serve((_req, res) => json(res, 200, {}));
    await new ApiClient(`${url}/base/`, "tok_example123").request("GET", "/api/me");
    expect(seen[0]?.url).toBe("/base/api/me");
  });
});

describe("redirects", () => {
  it("never follows a redirect, so the token cannot travel on", async () => {
    const target = await serve((_req, res) => json(res, 200, { reached: true }));
    const origin = await serve((_req, res) => {
      res.writeHead(302, { location: `${target.url}/stolen?secret=1#frag` });
      res.end();
    });
    const err = await failure(new ApiClient(origin.url, "tok_example123").request("GET", "/api/me"));
    expect(err.exitCode).toBe(EXIT_RUNTIME);
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/redirect \(HTTP 302 to http:\/\/127\.0\.0\.1:\d+\/stolen\)/i);
    expect(err.message).not.toContain("secret=1");
    expect(err.payload).toMatchObject({ error: "redirect_refused" });
    expect(target.seen).toHaveLength(0);
  });

  it("also recognizes a redirect rejection thrown by a custom fetch implementation", async () => {
    const fetchFn: typeof fetch = () => Promise.reject(new TypeError("fetch failed", { cause: new Error("unexpected redirect") }));
    const err = await failure(new ApiClient("http://127.0.0.1:1", "tok_example123", { fetchFn }).request("GET", "/api/me"));
    expect(err.exitCode).toBe(EXIT_RUNTIME);
    expect(err.retryable).toBe(false);
    expect(err.payload).toMatchObject({ error: "redirect_refused" });
  });
});

describe("rate limits", () => {
  it("retries a 429 with a short numeric Retry-After, at most twice", async () => {
    const seconds = String(MAX_RETRY_SLEEP_MS / 1000);
    const { url, seen } = await serve((_req, res) => json(res, 429, { error: "too_many_attempts", message: "slow down" }, { "retry-after": seconds }));
    const waits: number[] = [];
    const client = new ApiClient(url, "tok_example123", { sleepFn: (ms) => { waits.push(ms); return Promise.resolve(); } });
    const err = await failure(client.request("GET", "/api/me"));
    expect(seen).toHaveLength(1 + MAX_RATE_LIMIT_RETRIES);
    expect(waits).toEqual([MAX_RETRY_SLEEP_MS, MAX_RETRY_SLEEP_MS]);
    expect(err.exitCode).toBe(EXIT_RUNTIME);
    expect(err.message).toContain("HTTP 429 (too_many_attempts): slow down");
  });

  it.each(["6", "60", "99"])("fails at once on a 429 that asks for %s seconds, and says how long to wait", async (seconds) => {
    const { url, seen } = await serve((_req, res) => json(res, 429, { error: "too_many_attempts", message: "slow down" }, { "retry-after": seconds }));
    const waits: number[] = [];
    const client = new ApiClient(url, "tok_example123", { sleepFn: (ms) => { waits.push(ms); return Promise.resolve(); } });
    const err = await failure(client.request("GET", "/api/me"));
    expect(seen).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(err.exitCode).toBe(EXIT_RUNTIME);
    expect(err.message).toBe(`HTTP 429 (too_many_attempts): slow down Try again in ${seconds} s.`);
  });

  it("succeeds when a retry gets through, and resends the same body", async () => {
    let calls = 0;
    const { url, seen } = await serve((_req, res) => {
      calls += 1;
      if (calls === 1) {
        json(res, 429, { error: "too_many_attempts" }, { "retry-after": "0" });
      } else {
        json(res, 200, { ok: true });
      }
    });
    const waits: number[] = [];
    const client = new ApiClient(url, "tok_example123", { sleepFn: (ms) => { waits.push(ms); return Promise.resolve(); } });
    const { status } = await client.request("POST", "/api/tokens", { jsonBody: { a: "é" }, requireAuth: false });
    expect(status).toBe(200);
    expect(waits).toEqual([0]);
    expect(seen).toHaveLength(2);
    expect(seen[1]?.body.equals(seen[0]?.body ?? Buffer.alloc(1))).toBe(true);
  });

  it("never retries a 429 without Retry-After (a token or quota limit would not clear)", async () => {
    const { url, seen } = await serve((_req, res) => json(res, 429, { error: "token_limit_reached", message: "limit" }));
    const waits: number[] = [];
    const client = new ApiClient(url, "tok_example123", { sleepFn: (ms) => { waits.push(ms); return Promise.resolve(); } });
    const err = await failure(client.request("POST", "/api/tokens", { jsonBody: {}, requireAuth: false }));
    expect(seen).toHaveLength(1);
    expect(waits).toEqual([]);
    expect(err.message).toContain("token_limit_reached");
  });

  it.each(["Wed, 21 Oct 2026 07:28:00 GMT", "soon", "-3", ""])("does not retry on a non-numeric Retry-After (%j)", async (value) => {
    const { url, seen } = await serve((_req, res) => json(res, 429, { error: "x" }, { "retry-after": value }));
    const client = new ApiClient(url, "tok_example123", { sleepFn: () => Promise.resolve() });
    await failure(client.request("GET", "/api/me"));
    expect(seen).toHaveLength(1);
  });

  it("parses Retry-After values", () => {
    expect(retryDelayMs("0")).toBe(0);
    expect(retryDelayMs("2")).toBe(2000);
    expect(retryDelayMs(" 1.5 ")).toBe(1500);
    expect(retryDelayMs(String(MAX_RETRY_SLEEP_MS / 1000))).toBe(MAX_RETRY_SLEEP_MS);
    expect(retryDelayMs("5.1")).toBeNull();
    expect(retryDelayMs("60")).toBeNull();
    expect(retryDelayMs(undefined)).toBeNull();
    expect(retryDelayMs("Mon, 01 Jan 2026 00:00:00 GMT")).toBeNull();
  });

  it("only treats 429 specially", async () => {
    const { url, seen } = await serve((_req, res) => json(res, 503, { error: "unavailable" }, { "retry-after": "1" }));
    await failure(new ApiClient(url, "tok_example123", { sleepFn: () => Promise.resolve() }).request("GET", "/api/me"));
    expect(seen).toHaveLength(1);
  });

  it("uses the default timer when Retry-After is zero", async () => {
    let calls = 0;
    const { url } = await serve((_req, res) => {
      calls += 1;
      if (calls === 1) {
        json(res, 429, { error: "too_many_attempts" }, { "retry-after": "0" });
      } else {
        json(res, 200, { ok: true });
      }
    });
    const { status, body } = await new ApiClient(url, "tok_example123").request("GET", "/api/me");
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  it("maps an abort during a 429 retry sleep to CliError", async () => {
    const controller = new AbortController();
    const { url } = await serve((_req, res) => json(res, 429, { error: "too_many_attempts" }, { "retry-after": "1" }));
    const client = new ApiClient(url, "tok_example123", {
      sleepFn: (_ms, signal) => {
        controller.abort();
        return Promise.reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError", code: "ABORT_ERR", signal }));
      },
    });
    const err = await failure(client.request("GET", "/api/me", { signal: controller.signal }));
    expect(err.exitCode).toBe(EXIT_RUNTIME);
    expect(err.message).toContain("was aborted");
  });

  it("avoids retry-wait stutter and mirrors Retry-After into JSON payload and retryAfter", async () => {
    const { url } = await serve((_req, res) =>
      json(res, 429, { error: "rate_limited", message: "Too many requests. Retry in 42s." }, { "retry-after": "42" }),
    );
    const err = await failure(new ApiClient(url, "tok_example123").request("GET", "/api/me"));
    expect(err.retryable).toBe(true);
    expect(err.retryAfter).toBe(42);
    expect(err.message).toBe("HTTP 429 (rate_limited): Too many requests. Retry in 42s.");
    expect(err.payload).toMatchObject({ error: "rate_limited", retry_after: 42 });

    const { url: bodyOnlyUrl } = await serve((_req, res) => json(res, 429, { error: "rate_limited", message: "Slow down.", retry_after: 15 }));
    const bodyOnlyErr = await failure(new ApiClient(bodyOnlyUrl, "tok_example123").request("GET", "/api/me"));
    expect(bodyOnlyErr.retryAfter).toBe(15);
    expect(bodyOnlyErr.message).toBe("HTTP 429 (rate_limited): Slow down. Try again in 15 s.");

    // 503 captures numeric and IMF-fixdate Retry-After on CliError without altering the message or auto-retrying
    const futureDate = new Date(Date.now() + 25_000).toUTCString();
    const { url: unavailableUrl, seen: unavailableSeen } = await serve((_req, res) =>
      json(res, 503, { error: "unavailable", message: "Busy." }, { "retry-after": futureDate }),
    );
    const unavailableErr = await failure(new ApiClient(unavailableUrl, "tok_example123").request("GET", "/api/me"));
    expect(unavailableSeen).toHaveLength(1);
    expect(unavailableErr.retryable).toBe(true);
    expect(unavailableErr.retryAfter).toBeGreaterThanOrEqual(20);
    expect(unavailableErr.retryAfter).toBeLessThanOrEqual(30);
    expect(unavailableErr.message).toBe("HTTP 503 (unavailable): Busy.");

    // retryRateLimit: false delegates 429 retries to the caller
    const { url: noRetryUrl, seen: noRetrySeen } = await serve((_req, res) =>
      json(res, 429, { error: "rate_limited", message: "Slow down" }, { "retry-after": "1" }),
    );
    const noRetryErr = await failure(new ApiClient(noRetryUrl, "tok_example123").request("GET", "/api/me", { retryRateLimit: false }));
    expect(noRetrySeen).toHaveLength(1);
    expect(noRetryErr.retryable).toBe(true);
    expect(noRetryErr.retryAfter).toBe(1);
  });
});

describe("response handling", () => {
  it("caps the size of a streamed response", async () => {
    const { url } = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"data":"');
      res.write("x".repeat(400));
      res.end('"}');
    });
    const err = await failure(new ApiClient(url, "tok_example123", { maxResponseBytes: 200 }).request("GET", "/api/me"));
    expect(err.exitCode).toBe(EXIT_RUNTIME);
    expect(err.message).toContain("exceeded 200 bytes");
  });

  it("rejects a declared length over the cap before reading the body", async () => {
    let bodyRead = false;
    let bodyCancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          bodyRead = true;
        },
        cancel() {
          bodyCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const fetchFn: typeof fetch = () =>
      Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "application/json", "content-length": "500" } }));
    const err = await failure(
      new ApiClient("http://127.0.0.1:1", "tok_example123", { maxResponseBytes: 100, fetchFn }).request("GET", "/api/me"),
    );
    expect(err.message).toContain("exceeded 100 bytes");
    expect(bodyRead).toBe(false);
    expect(bodyCancelled).toBe(true);
  });

  it("handles a response with a null body", async () => {
    const fetchFn: typeof fetch = () => Promise.resolve(new Response(null, { status: 204 }));
    const { status, body } = await new ApiClient("http://127.0.0.1:1", "tok_example123", { fetchFn }).request("DELETE", "/x");
    expect(status).toBe(204);
    expect(body).toEqual({});
  });

  it("accepts a response that is exactly at the cap", async () => {
    const body = JSON.stringify({ a: 1 });
    const { url } = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(body);
    });
    const { body: parsed } = await new ApiClient(url, "tok_example123", { maxResponseBytes: Buffer.byteLength(body) }).request("GET", "/x");
    expect(parsed).toEqual({ a: 1 });
  });

  it("rejects an empty 200/201/202 body and invalid UTF-8 bytes on 2xx", async () => {
    for (const status of [200, 201, 202]) {
      const { url } = await serve((_req, res) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end();
      });
      const err = await failure(new ApiClient(url, "tok_example123").request("GET", "/x"));
      expect(err.exitCode).toBe(EXIT_RUNTIME);
      expect(err.message).toContain("Expected a JSON object");
      expect(err.message).toContain("an empty application/json body");
    }

    const { url: badUtf8Url } = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]));
    });
    const badUtf8Err = await failure(new ApiClient(badUtf8Url, "tok_example123").request("GET", "/x"));
    expect(badUtf8Err.exitCode).toBe(EXIT_RUNTIME);
    expect(badUtf8Err.message).toContain("invalid UTF-8 bytes");
  });

  it("preserves HTTP status, exit code, and Retry-After when a non-2xx error body fails to read", async () => {
    const oversizedAuth: typeof fetch = () =>
      Promise.resolve(new Response("x".repeat(500), { status: 401, headers: { "content-length": "500" } }));
    const authErr = await failure(
      new ApiClient("http://127.0.0.1:1", "tok_example123", { maxResponseBytes: 100, fetchFn: oversizedAuth }).request("GET", "/api/me"),
    );
    expect(authErr.exitCode).toBe(EXIT_AUTH);
    expect(authErr.message).toContain("HTTP 401");

    const brokenStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("socket reset"));
      },
    });
    const broken429: typeof fetch = () => Promise.resolve(new Response(brokenStream, { status: 429, headers: { "retry-after": "30" } }));
    const rateErr = await failure(
      new ApiClient("http://127.0.0.1:1", "tok_example123", { fetchFn: broken429 }).request("GET", "/api/me"),
    );
    expect(rateErr.exitCode).toBe(EXIT_RUNTIME);
    expect(rateErr.retryable).toBe(true);
    expect(rateErr.retryAfter).toBe(30);
    expect(rateErr.message).toContain("HTTP 429");
    expect(rateErr.message).toContain("Try again in 30 s.");
  });

  it("falls back cleanly on empty error codes and avoids bare human error stutter", async () => {
    const { url: emptyCodeUrl } = await serve((_req, res) => json(res, 500, { error: "", message: "boom" }));
    const emptyCodeErr = await failure(new ApiClient(emptyCodeUrl, "tok_example123").request("GET", "/x"));
    expect(emptyCodeErr.message).toBe("HTTP 500 (http_500): boom");
    expect(errorToJson(emptyCodeErr)["error"]).toBe("cli_error");

    const { url: bareHumanUrl } = await serve((_req, res) => json(res, 404, { error: "Not found" }));
    const bareHumanErr = await failure(new ApiClient(bareHumanUrl, "tok_example123").request("GET", "/x"));
    expect(bareHumanErr.message).toBe("HTTP 404: Not found");
  });

  it("warns once on stderr when a server advertises a newer CLI min-version header or when sending a token over cleartext HTTP", async () => {
    const stdout = new CaptureStream();
    const stderr = new CaptureStream();
    const fetchFn: typeof fetch = () =>
      Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json", "x-cli-min-version": "99" } }));
    const client = new ApiClient("http://eval.example.com", "tok_example123", { fetchFn });
    await withOutputSinks({ stdout, stderr }, async () => {
      await client.request("GET", "/api/me");
      await client.request("GET", "/api/me");
    });
    expect(client.requiredProtocolVersion).toBe(99);
    expect(stderr.text().match(/unencrypted HTTP/g)).toHaveLength(1);
    expect(stderr.text().match(/CLI protocol v99/g)).toHaveLength(1);
  });

  it("marks TLS failures non-retryable and transient socket failures retryable", async () => {
    const tlsFetch: typeof fetch = () =>
      Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("self signed"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }) }));
    const tlsErr = await failure(new ApiClient("https://eval.example.com", "tok_example123", { fetchFn: tlsFetch }).request("GET", "/x"));
    expect(tlsErr.retryable).toBe(false);

    const netFetch: typeof fetch = () =>
      Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) }));
    const netErr = await failure(new ApiClient("https://eval.example.com", "tok_example123", { fetchFn: netFetch }).request("GET", "/x"));
    expect(netErr.retryable).toBe(true);
  });

  it("answers an empty 2xx body with an empty object", async () => {
    const { url } = await serve((_req, res) => {
      res.writeHead(204);
      res.end();
    });
    expect((await new ApiClient(url, "tok_example123").request("DELETE", "/x")).body).toEqual({});
  });

  it("reduces an HTML error page to one short diagnostic line", async () => {
    const page = `<!DOCTYPE html><html><head><title>502 Bad Gateway</title><style>body{color:red}</style></head>
      <body><h1>Bad Gateway</h1><script>alert("noise")</script>${"<p>filler</p>".repeat(200)}</body></html>`;
    const { url } = await serve((_req, res) => {
      res.writeHead(502, { "content-type": "text/html" });
      res.end(page);
    });
    const err = await failure(new ApiClient(url, "tok_example123").request("GET", "/api/me"));
    expect(err.exitCode).toBe(EXIT_RUNTIME);
    expect(err.message).toContain("HTTP 502");
    expect(err.message).toContain("502 Bad Gateway");
    expect(err.message).not.toMatch(/[<>]|alert|filler/);
    expect(err.message.length).toBeLessThan(300);
    expect(err.payload).toMatchObject({ error: "http_502" });
  });

  it("reports an HTML page that arrives with a success status", async () => {
    const { url } = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head><title>Sign in</title></head><body>please log in</body></html>");
    });
    const err = await failure(new ApiClient(url, "tok_example123").request("GET", "/api/me"));
    expect(err.message).toContain("Expected a JSON object");
    expect(err.message).toContain("Sign in");
    expect(err.message).not.toContain("<html");
  });

  it("reports a non-object JSON success body", async () => {
    const { url } = await serve((_req, res) => json(res, 200, [1, 2, 3]));
    expect((await failure(new ApiClient(url, "tok_example123").request("GET", "/x"))).message).toContain("Expected a JSON object");
  });

  it("describes plain-text bodies and strips markup and entities", () => {
    expect(describeNonJson("upstream connect error", "text/plain; charset=utf-8")).toBe('a text/plain body: "upstream connect error"');
    expect(describeNonJson("", "")).toBe("a non-JSON body");
    expect(describeNonJson("<html><body><h1>Service Down</h1><p>later</p></body></html>", "text/html")).toBe('an HTML page: "Service Down"');
    expect(describeNonJson("<html><body><b>Fish &amp; &lt;chips&gt; &quot;now&quot; &#39;ok&#39;&nbsp;!</b></body></html>", "text/html")).toBe(
      'an HTML page: "Fish & <chips> "now" \'ok\' !"',
    );
    expect(describeNonJson("a".repeat(500), "text/plain").length).toBeLessThan(200);
  });

  it("wraps non-object JSON error responses and falls back to statusText", async () => {
    const { url } = await serve((_req, res) => json(res, 500, ["bad", "state"]));
    const err = await failure(new ApiClient(url, "tok_example123").request("GET", "/x"));
    expect(err.exitCode).toBe(EXIT_RUNTIME);
    expect(err.message).toBe('HTTP 500 (http_500): ["bad","state"]');
    expect(err.payload).toEqual({ error: "http_500", message: '["bad","state"]' });

    const { url: emptyMsgUrl } = await serve((_req, res) => json(res, 502, { error: "upstream", message: "" }));
    const emptyMsgErr = await failure(new ApiClient(emptyMsgUrl, "tok_example123").request("GET", "/x"));
    expect(emptyMsgErr.message).toContain("HTTP 502 (upstream): Bad Gateway");
  });

  it("strips control characters from server-provided messages", async () => {
    const { url } = await serve((_req, res) => json(res, 500, { error: "boom\u001b[31m", message: "line one\nline two\u001b]0;pwned\u0007" }));
    const err = await failure(new ApiClient(url, "tok_example123").request("GET", "/x"));
    // eslint-disable-next-line no-control-regex -- matching control characters is the whole point
    expect(err.message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    expect(err.message).toContain("line one line two");
  });

  it("returns allowed non-2xx statuses to the caller", async () => {
    const { url } = await serve((_req, res) => json(res, 404, { error: "not_found", message: "nope" }));
    const { status, body } = await new ApiClient(url, "tok_example123").request("GET", "/x", { allowStatuses: [404, 503] });
    expect(status).toBe(404);
    expect(body).toMatchObject({ error: "not_found" });
  });

  it.each([
    [401, EXIT_AUTH, "HTTP 401"],
    [403, EXIT_AUTH, "HTTP 403"],
    [409, EXIT_CONFLICT, "Conflict HTTP 409"],
    [428, EXIT_CONFLICT, "Conflict HTTP 428"],
    [422, EXIT_VALIDATION, "HTTP 422"],
    [400, EXIT_VALIDATION, "HTTP 400"],
    [500, EXIT_RUNTIME, "HTTP 500"],
  ])("maps a %i response to exit code %i", async (status, code, prefix) => {
    const { url } = await serve((_req, res) => json(res, status, { error: "reason", message: "details", extra: [1] }));
    const err = await failure(new ApiClient(url, "tok_example123").request("GET", "/x"));
    expect(err.exitCode).toBe(code);
    expect(err.message).toBe(`${prefix} (reason): details`);
    expect(err.payload).toMatchObject({ error: "reason", extra: [1] });
  });
});

describe("transport failures", () => {
  it("times out", async () => {
    const { url } = await serve(() => undefined);
    const err = await failure(new ApiClient(url, "tok_example123", { timeoutMs: 80 }).request("GET", "/x"));
    expect(err.exitCode).toBe(EXIT_RUNTIME);
    expect(err.message).toContain("timed out after 80 ms");
  });

  it("reports a refused connection with its code", async () => {
    const { url } = await serve((_req, res) => json(res, 200, {}));
    const closed = url;
    await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    const err = await failure(new ApiClient(closed, "tok_example123").request("GET", "/x"));
    expect(err.exitCode).toBe(EXIT_RUNTIME);
    expect(err.message).toMatch(/failed: ECONNREFUSED/);
  });

  it("extracts an error code from a nested AggregateError cause and handles plain causes", async () => {
    const agg = new AggregateError([new Error("no code"), Object.assign(new Error("refused"), { code: "ECONNREFUSED" })], "all failed");
    const fetchAgg: typeof fetch = () => Promise.reject(new TypeError("fetch failed", { cause: agg }));
    const aggErr = await failure(new ApiClient("http://127.0.0.1:1", "tok_example123", { fetchFn: fetchAgg }).request("GET", "/x"));
    expect(aggErr.message).toContain("failed: ECONNREFUSED");

    const noCodeAgg = new AggregateError([new Error("plain inner")], "outer failure");
    const fetchNoCode: typeof fetch = () => Promise.reject(new TypeError("fetch failed", { cause: noCodeAgg }));
    const noCodeErr = await failure(new ApiClient("http://127.0.0.1:1", "tok_example123", { fetchFn: fetchNoCode }).request("GET", "/x"));
    expect(noCodeErr.message).toContain("failed: outer failure");

    const fetchNonError: typeof fetch = () => Promise.reject(new Error("socket hang up"));
    const plainErr = await failure(new ApiClient("http://127.0.0.1:1", "tok_example123", { fetchFn: fetchNonError }).request("GET", "/x"));
    expect(plainErr.message).toContain("failed: socket hang up");
  });

  it("reports a caller-initiated abort distinctly from a request timeout", async () => {
    const controller = new AbortController();
    controller.abort();
    const { url } = await serve((_req, res) => json(res, 200, {}));
    const err = await failure(new ApiClient(url, "tok_example123").request("GET", "/x", { signal: controller.signal }));
    expect(err.exitCode).toBe(EXIT_RUNTIME);
    expect(err.message).toContain("was aborted");
  });
});
