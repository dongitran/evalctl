import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { handleEvaluation, makeEvaluationState, type EvaluationState } from "./fake-evaluation.js";

// A stand-in for an evaluation server, built from invented data only. It enforces the wire rules a real
// server applies to a command-line client (no browser origin headers, a fixed Content-Length, JSON bodies),
// so a client regression shows up as a failing test instead of a surprise in the field.

export const EMAIL = "qa@example.com";
export const PASSWORD = "correct-horse-battery";

type Json = Record<string, unknown>;

export interface RecordedRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: IncomingMessage["headers"];
  rawBody: Buffer;
  body: unknown;
}

export interface StoredToken {
  token: string;
  token_id: string;
  email: string;
  scope: string;
  label: string;
  prefix: string;
  created: number;
  last_used: number;
  abs_expires: number;
  idle_seconds: number;
}

export interface ScriptedResponse {
  status: number;
  headers?: Record<string, string>;
  /** JSON-serialized unless `raw` is set. */
  body?: unknown;
  raw?: string | Buffer;
}

export interface FakeState extends EvaluationState {
  tokens: Map<string, StoredToken>;
  /** The next n token mints answer 429, with Retry-After when configured. */
  rateLimit: { remaining: number; retryAfter: number | null };
  /** Answers given instead of the normal route, keyed by method and path. */
  scripted: Map<string, ScriptedResponse>;
}

export interface FakeServer {
  url: string;
  port: number;
  requests: RecordedRequest[];
  state: FakeState;
  close(): Promise<void>;
  lastRequest(method: string, path: string): RecordedRequest | undefined;
}

const NOW = (): number => Math.floor(Date.now() / 1000);

// The real server's token limits.
const MIN_TTL_S = 3600;
const DEFAULT_TTL_S = 8 * 3600;
const MAX_TTL_S = 7 * 86400;
const DEFAULT_IDLE_S = 4 * 3600;
const MAX_IDLE_S = 3 * 86400;
const MAX_LABEL_CHARS = 80;

export interface FakeServerOptions {
  /** Serve everything under this path prefix (`/prefix`), as a server behind a reverse proxy does; other paths answer 404. */
  basePath?: string;
}

export async function startFakeServer(options: FakeServerOptions = {}): Promise<FakeServer> {
  const basePath = (options.basePath ?? "").replace(/\/+$/, "");
  const state: FakeState = {
    ...makeEvaluationState(EMAIL),
    tokens: new Map(),
    rateLimit: { remaining: 0, retryAfter: null },
    scripted: new Map(),
  };
  const requests: RecordedRequest[] = [];
  let tokenSeq = 0;

  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, { "content-type": "application/json", "content-length": String(payload.byteLength), ...headers });
    res.end(payload);
  };

  const bearer = (req: IncomingMessage): StoredToken | undefined => {
    const header = req.headers.authorization ?? "";
    const raw = header.startsWith("Bearer ") ? header.slice(7) : "";
    const stored = state.tokens.get(raw);
    return stored !== undefined && stored.abs_expires > NOW() ? stored : undefined;
  };

  const handle = (req: IncomingMessage, res: ServerResponse, rawBody: Buffer): void => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    if (basePath !== "" && url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`)) {
      send(res, 404, { error: "not_found", message: "No such route." });
      return;
    }
    const path = basePath === "" ? url.pathname : url.pathname.slice(basePath.length) || "/";
    const query = Object.fromEntries(url.searchParams.entries());
    let body: unknown;
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody.toString("utf8"));
      } catch {
        body = undefined;
      }
    }
    const request = { method, path, query, headers: req.headers, rawBody, body };
    requests.push(request);

    const scripted = state.scripted.get(`${method} ${path}`);
    if (scripted !== undefined) {
      if (scripted.raw !== undefined) {
        res.writeHead(scripted.status, scripted.headers ?? {});
        res.end(scripted.raw);
      } else {
        send(res, scripted.status, scripted.body ?? {}, scripted.headers);
      }
      return;
    }

    // What a real server refuses from anything that is not its own page, or that is not a plain JSON request.
    if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
      send(res, 403, { error: "forbidden_origin", message: "This request did not come from this site." });
      return;
    }
    // These three answer with the bare `{ error: "<text>" }` envelope, like the real server's generic errors: no `message`.
    if (req.headers["transfer-encoding"] !== undefined) {
      send(res, 400, { error: "Transfer-Encoding is not supported" });
      return;
    }
    const hasBody = rawBody.length > 0;
    if (hasBody && req.headers["content-length"] === undefined) {
      send(res, 400, { error: "Missing or invalid Content-Length header" });
      return;
    }
    if (hasBody && !(req.headers["content-type"] ?? "").startsWith("application/json")) {
      send(res, 415, { error: "Unsupported media type" });
      return;
    }
    const asObject = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {});

    if (method === "GET" && path === "/healthz") {
      send(res, 200, { status: "ok" });
      return;
    }

    if (method === "POST" && path === "/api/tokens") {
      const data = asObject(body);
      if (state.rateLimit.remaining > 0) {
        state.rateLimit.remaining -= 1;
        const retry = state.rateLimit.retryAfter;
        send(
          res,
          429,
          { error: "too_many_attempts", message: "Too many attempts. Wait a moment and try again." },
          retry === null ? {} : { "retry-after": String(retry) },
        );
        return;
      }
      if (typeof data["email"] !== "string" || typeof data["password"] !== "string") {
        send(res, 400, { error: "bad_request", message: "Enter your email and password." });
        return;
      }
      if (data["email"] !== EMAIL || data["password"] !== PASSWORD) {
        send(res, 401, { error: "invalid_credentials", message: "That email and password do not match." });
        return;
      }
      const stray = Object.keys(data).filter((key) => !["email", "password", "scope", "label", "ttl_s", "idle_s"].includes(key));
      if (stray.length > 0) {
        send(res, 422, { error: "invalid_token_request", detail: stray, message: "Unexpected token creation field(s)." });
        return;
      }
      const scope = typeof data["scope"] === "string" ? data["scope"] : "read_write";
      if (scope !== "read" && scope !== "read_write") {
        send(res, 422, { error: "invalid_token", message: "scope must be read or read_write" });
        return;
      }
      const label = data["label"] === undefined ? "" : data["label"];
      if (typeof label !== "string" || /[\p{C}\p{Zl}\p{Zp}]/u.test(label)) {
        send(res, 422, { error: "invalid_token", message: "label must be printable text" });
        return;
      }
      if (label.length > MAX_LABEL_CHARS) {
        send(res, 422, { error: "invalid_token", message: `label must be at most ${MAX_LABEL_CHARS} characters` });
        return;
      }
      const ttlGiven = data["ttl_s"];
      if (ttlGiven !== undefined && ttlGiven !== null && (!Number.isInteger(ttlGiven) || (ttlGiven as number) < MIN_TTL_S || (ttlGiven as number) > MAX_TTL_S)) {
        send(res, 422, { error: "invalid_token", message: `ttl_s must be an integer between ${MIN_TTL_S} and ${MAX_TTL_S}` });
        return;
      }
      // A null ttl_s is what a client sends when its number overflowed: the real server quietly uses its default.
      const ttl = typeof ttlGiven === "number" ? ttlGiven : DEFAULT_TTL_S;
      const idleGiven = data["idle_s"];
      if (idleGiven !== undefined && idleGiven !== null && (!Number.isInteger(idleGiven) || (idleGiven as number) <= 0)) {
        send(res, 422, { error: "invalid_token", message: "idle_s must be a positive integer" });
        return;
      }
      if ([...state.tokens.values()].length >= 10) {
        send(res, 429, { error: "token_limit_reached", message: "This account has reached its limit of API tokens." });
        return;
      }
      tokenSeq += 1;
      const token = `tok_example${tokenSeq}_${randomBytes(12).toString("hex")}`;
      const stored: StoredToken = {
        token,
        token_id: `tid${tokenSeq}`,
        email: EMAIL,
        scope,
        label: label.trim(),
        prefix: token.slice(0, 10),
        created: NOW(),
        last_used: NOW(),
        abs_expires: NOW() + ttl,
        idle_seconds: Math.min(typeof idleGiven === "number" ? idleGiven : DEFAULT_IDLE_S, ttl, MAX_IDLE_S),
      };
      state.tokens.set(token, stored);
      const { token: _raw, ...rest } = stored;
      send(res, 201, { token, ...rest });
      return;
    }

    const caller = bearer(req);
    if (caller === undefined) {
      send(res, 401, { error: "sign_in_required", message: "Sign in to continue.", login: "/login" });
      return;
    }
    caller.last_used = NOW();
    const publicToken = (stored: StoredToken): Json => {
      const { token: _raw, ...rest } = stored;
      return rest;
    };
    const writer = caller.scope === "read_write";
    const needWriter = (): boolean => {
      if (!writer) {
        send(res, 403, { error: "insufficient_token_scope", message: "This API token is read-only; a read_write token is required." });
      }
      return writer;
    };

    if (method === "GET" && path === "/api/tokens") {
      send(res, 200, { tokens: [...state.tokens.values()].map(publicToken) });
      return;
    }
    if (method === "DELETE" && path === "/api/tokens/current") {
      state.tokens.delete(caller.token);
      send(res, 200, { ok: true, revoked: true, token_id: caller.token_id });
      return;
    }
    if (method === "POST" && path === "/api/tokens/revoke-all") {
      if (!needWriter()) {
        return;
      }
      const revoked = state.tokens.size;
      state.tokens.clear();
      send(res, 200, { ok: true, revoked });
      return;
    }
    if (method === "DELETE" && path === "/api/tokens/") {
      send(res, 405, { error: "Method not allowed" });
      return;
    }
    const tokenMatch = /^\/api\/tokens\/([^/]+)$/.exec(path);
    if (method === "DELETE" && tokenMatch !== null) {
      if (!needWriter()) {
        return;
      }
      const id = decodeURIComponent(tokenMatch[1] ?? "");
      const found = [...state.tokens.values()].find((candidate) => candidate.token_id === id);
      if (found === undefined) {
        send(res, 404, { error: "not_found", message: "Token not found." });
        return;
      }
      state.tokens.delete(found.token);
      send(res, 200, { ok: true, deleted: id });
      return;
    }

    if (method === "GET" && path === "/api/me") {
      send(res, 200, { auth: true, email: caller.email, scope: { every: false, places: [{ community: "acme", channel: "evals" }] } });
      return;
    }
    handleEvaluation(state, request, caller.email, writer, needWriter, (status, data, headers) => send(res, status, data, headers));
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => handle(req, res, Buffer.concat(chunks)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}${basePath}`,
    port,
    requests,
    state,
    lastRequest: (method, path) => [...requests].reverse().find((request) => request.method === method && request.path === path),
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err === undefined ? resolve() : reject(err)));
      }),
  };
}
