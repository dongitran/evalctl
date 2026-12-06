import { setTimeout as sleep } from "node:timers/promises";
import { isNonLoopbackHttp } from "./config.js";
import { CliError, EXIT_AUTH, EXIT_RUNTIME, exitCodeForStatus } from "./errors.js";
import { errOut } from "./output.js";
import { PROTOCOL_VERSION, VERSION } from "./version.js";
import { cellText, errorCode, isObject, nonEmptyString, oneLine, truncate, type JsonObject } from "./util.js";

export const REQUEST_TIMEOUT_MS = 30_000;
export const MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
export const MAX_RATE_LIMIT_RETRIES = 2;
export const MAX_RETRY_SLEEP_MS = 5_000;

// Headers a browser sends to say which page a request came from. This client is not a page, so a caller can
// never add them by accident.
const FORBIDDEN_REQUEST_HEADERS = /^(?:origin|sec-fetch-.*)$/i;
const MIN_VERSION_HEADER = /^x-(?:[a-z0-9-]+-)?cli-min-version$/i;
const RETRYABLE_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 429, 500, 502, 503, 504]);
const TLS_ERROR_PATTERN = /(?:CERT_|ERR_TLS_|UNABLE_TO_VERIFY|SELF_SIGNED|DEPTH_ZERO|HOSTNAME_MISMATCH|ERR_SSL_)/i;

export interface ApiClientOptions {
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** Extra diagnostic sentence appended when an authenticated call has no token configured. */
  missingTokenHint?: string;
  /** Test seam: the `fetch` implementation. */
  fetchFn?: typeof fetch;
  /** Test seam: how a rate-limit wait is spent. */
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface RequestOptions {
  query?: Readonly<Record<string, unknown>>;
  jsonBody?: unknown;
  headers?: Readonly<Record<string, string>>;
  /** Send the Bearer token and refuse to run without one (default true). */
  requireAuth?: boolean;
  /** HTTP statuses returned to the caller instead of raised as errors. */
  allowStatuses?: readonly number[];
  /** Automatically retry HTTP 429 responses carrying a short Retry-After (default true). */
  retryRateLimit?: boolean;
  signal?: AbortSignal;
}

export interface ApiResponse {
  status: number;
  /** Response headers, lower-cased. */
  headers: Record<string, string>;
  body: JsonObject;
}

interface RawResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  bytes: Buffer;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return sleep(ms, undefined, { signal });
}

function parseRetryAfter(header: string | undefined): number | null {
  if (header === undefined || !/^\s*\d+(?:\.\d+)?\s*$/.test(header)) {
    return null;
  }
  const seconds = Number(header);
  return Number.isFinite(seconds) ? seconds : null;
}

/**
 * Milliseconds to wait for a numeric `Retry-After` (seconds); null when the header is absent or not a number, and also
 * when the wait is longer than `MAX_RETRY_SLEEP_MS`: a lockout or a per-minute limit would still answer 429 after a short
 * sleep, so retrying only adds delay. The caller gets the 429 at once and can read the wait in its message.
 */
export function retryDelayMs(header: string | undefined): number | null {
  const seconds = parseRetryAfter(header);
  if (seconds === null) {
    return null;
  }
  const ms = seconds * 1000;
  return ms > MAX_RETRY_SLEEP_MS ? null : ms;
}

const IMF_FIXDATE = /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/** Whole seconds a `Retry-After` header asks for (numeric delta-seconds or IMF-fixdate), or null. */
function retryAfterSeconds(header: string | undefined): number | null {
  const parsed = parseRetryAfter(header);
  if (parsed !== null) {
    const seconds = Math.ceil(parsed);
    return Number.isSafeInteger(seconds) ? seconds : null;
  }
  if (header === undefined) {
    return null;
  }
  const trimmed = header.trim();
  if (!IMF_FIXDATE.test(trimmed)) {
    return null;
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) {
    return null;
  }
  const delta = Math.ceil((timestamp - Date.now()) / 1000);
  return delta > 0 && Number.isSafeInteger(delta) ? delta : null;
}

/** Whole seconds from a numeric `retry_after` field in an error payload, or null. */
function retryAfterFromBody(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return null;
  }
  const seconds = Math.ceil(value);
  return Number.isSafeInteger(seconds) ? seconds : null;
}

/** Redacts userinfo, query parameters and fragments from a redirect Location before showing it to the user. */
function redactLocation(location: string, baseUrl: string): string {
  const cleaned = oneLine(location).trim();
  if (cleaned === "") {
    return "";
  }
  try {
    const resolved = new URL(cleaned, baseUrl);
    if (resolved.protocol === "http:" || resolved.protocol === "https:") {
      return `${resolved.protocol}//${resolved.host}${resolved.pathname}`;
    }
    return `${resolved.protocol}//...`;
  } catch {
    return cleaned.replace(/[?#].*$/, "").replace(/^([a-z][a-z0-9+.-]*:\/\/+)[^\s/?#]*@/i, "$1***@");
  }
}

/** A short, safe description of a body that is not JSON: never the raw page, at most one trimmed line. */
export function describeNonJson(text: string, contentType: string): string {
  const looksHtml = /html/i.test(contentType) || /^\s*<(?:!doctype|html|head|body)/i.test(text);
  let snippet: string;
  if (looksHtml) {
    const heading = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text) ?? /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(text);
    snippet = heading?.[1] ?? text.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ");
  } else {
    snippet = text;
  }
  const plain = oneLine(snippet.replace(/<[^>]*>/g, " "))
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  let kind: string;
  if (looksHtml) {
    kind = "an HTML page";
  } else if (contentType !== "") {
    const mime = contentType.split(";")[0]?.trim() ?? "non-JSON";
    if (plain === "" && text.trim() === "") {
      kind = `an empty ${mime} body`;
    } else {
      const article = /^[aeiou]/i.test(mime) ? "an" : "a";
      kind = `${article} ${mime} body`;
    }
  } else {
    kind = "a non-JSON body";
  }
  return plain === "" ? kind : `${kind}: "${truncate(plain, 160)}"`;
}

function causeOf(err: unknown): unknown {
  return err instanceof Error ? err.cause : undefined;
}

function causeCode(cause: unknown): string | undefined {
  const direct = errorCode(cause);
  if (direct !== undefined) {
    return direct;
  }
  // Dual-stack connection failures arrive as an AggregateError whose members carry the code.
  if (typeof cause === "object" && cause !== null && "errors" in cause && Array.isArray(cause.errors)) {
    for (const inner of cause.errors as unknown[]) {
      const code = causeCode(inner);
      if (code !== undefined) {
        return code;
      }
    }
  }
  return undefined;
}

export class ApiClient {
  readonly serverUrl: string;
  readonly token: string | null;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly missingTokenHint: string | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly sleepFn: (ms: number, signal?: AbortSignal) => Promise<void>;
  private warnedCleartext = false;
  private warnedProtocol = false;
  private minProtocolRequired: number | null = null;

  constructor(serverUrl: string, token: string | null = null, options: ApiClientOptions = {}) {
    this.serverUrl = serverUrl.replace(/\/+$/, "");
    this.token = token;
    this.timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
    this.missingTokenHint = options.missingTokenHint;
    this.fetchFn = options.fetchFn ?? fetch;
    this.sleepFn = options.sleepFn ?? defaultSleep;
  }

  /** Higher protocol version advertised by the server's CLI min-version header, or null when compatible/absent. */
  get requiredProtocolVersion(): number | null {
    return this.minProtocolRequired;
  }

  private checkProtocolHeader(headers: Readonly<Record<string, string>>): void {
    for (const [name, value] of Object.entries(headers)) {
      if (!MIN_VERSION_HEADER.test(name)) {
        continue;
      }
      if (!/^\s*\d+\s*$/.test(value)) {
        continue;
      }
      const required = Number(value.trim());
      if (Number.isSafeInteger(required) && required > PROTOCOL_VERSION) {
        this.minProtocolRequired = Math.max(this.minProtocolRequired ?? 0, required);
        if (!this.warnedProtocol) {
          this.warnedProtocol = true;
          errOut(
            `Warning: server requires CLI protocol v${required} (this evalctl implements v${PROTOCOL_VERSION}); upgrade evalctl.`,
          );
        }
      }
    }
  }

  private buildUrl(path: string, query: RequestOptions["query"]): string {
    let url = `${this.serverUrl}${path}`;
    if (query !== undefined) {
      const params = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined && value !== null && value !== "") {
          params.append(key, cellText(value));
        }
      }
      const text = params.toString();
      if (text !== "") {
        url = `${url}?${text}`;
      }
    }
    return url;
  }

  private async attempt(
    method: string, url: string, headers: Record<string, string>, payload: Buffer | undefined, signal?: AbortSignal,
  ): Promise<RawResponse> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    try {
      const response = await this.fetchFn(url, {
        method,
        headers,
        ...(payload === undefined ? {} : { body: payload }),
        redirect: "manual",
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      });
      if (response.status >= 300 && response.status < 400) {
        try {
          await response.body?.cancel();
        } catch {
          // Ignore stream-cancel errors so the redirect refusal is always reported.
        }
        const location = redactLocation(response.headers.get("location") ?? "", url);
        const target = location === "" ? "" : ` to ${location}`;
        const message =
          `The server answered with a redirect (HTTP ${response.status}${target}). evalctl never follows redirects, so the token cannot be sent to another ` +
          "location; check the --server URL (scheme, host and base path).";
        throw new CliError(message, {
          exitCode: EXIT_RUNTIME,
          payload: { ok: false, error: "redirect_refused", message },
        });
      }
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        responseHeaders[key.toLowerCase()] = value;
      });
      let bytes: Buffer;
      if (response.status >= 200 && response.status < 300) {
        bytes = await this.readBounded(response, url);
      } else {
        try {
          bytes = await this.readBounded(response, url);
        } catch (err) {
          if (signal?.aborted === true || timeout.aborted) {
            throw err;
          }
          try {
            await response.body?.cancel();
          } catch {
            // Preserve the HTTP error status even when cancelling the unread error body fails.
          }
          bytes = Buffer.alloc(0);
        }
      }
      return { status: response.status, statusText: response.statusText, headers: responseHeaders, bytes };
    } catch (err) {
      throw this.mapTransportError(err, method, url, signal, timeout);
    }
  }

  private async readBounded(response: Response, url: string): Promise<Buffer> {
    const cap = this.maxResponseBytes;
    const tooLarge = (): CliError => new CliError(`Response from ${url} exceeded ${cap} bytes`, { exitCode: EXIT_RUNTIME });
    const contentLength = response.headers.get("content-length");
    if (contentLength !== null && contentLength.trim() !== "") {
      const declared = Number(contentLength);
      if (Number.isFinite(declared) && declared > cap) {
        try {
          await response.body?.cancel();
        } catch {
          // Ignore stream-cancel errors so the size-limit error is always reported.
        }
        throw tooLarge();
      }
    }
    if (response.body === null) {
      return Buffer.alloc(0);
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for (;;) {
        const step: { done: boolean; value?: unknown } = await reader.read();
        if (step.done || !(step.value instanceof Uint8Array)) {
          break;
        }
        total += step.value.byteLength;
        if (total > cap) {
          try {
            await reader.cancel();
          } catch {
            // Ignore stream-cancel errors so the size-limit error is always reported.
          }
          throw tooLarge();
        }
        chunks.push(Buffer.from(step.value));
      }
      return Buffer.concat(chunks);
    } finally {
      reader.releaseLock();
    }
  }

  private mapTransportError(
    err: unknown,
    method: string,
    url: string,
    signal: AbortSignal | undefined,
    timeout: AbortSignal,
  ): CliError {
    if (err instanceof CliError) {
      return err;
    }
    if (signal?.aborted === true && !timeout.aborted) {
      return new CliError(`${method} ${url} was aborted`, { exitCode: EXIT_RUNTIME });
    }
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      return new CliError(`${method} ${url} timed out after ${this.timeoutMs} ms`, { exitCode: EXIT_RUNTIME, retryable: true });
    }
    const cause = causeOf(err);
    const causeMessage = cause instanceof Error ? cause.message : "";
    if (/redirect/i.test(causeMessage)) {
      const message =
        "The server answered with a redirect. evalctl never follows redirects, so the token cannot be sent to another " +
        "location; check the --server URL (scheme, host and base path).";
      return new CliError(message, {
        exitCode: EXIT_RUNTIME,
        payload: { ok: false, error: "redirect_refused", message },
      });
    }
    const code = causeCode(cause);
    const detail = code ?? (causeMessage !== "" ? causeMessage : err instanceof Error ? err.message : String(err));
    const isTlsError = TLS_ERROR_PATTERN.test(code ?? "") || TLS_ERROR_PATTERN.test(causeMessage);
    return new CliError(`Request to ${url} failed: ${oneLine(detail)}`, {
      exitCode: EXIT_RUNTIME,
      retryable: !isTlsError,
    });
  }

  /** Throws `EXIT_AUTH` (`not_logged_in`) when no token is configured; call before interactive prompts. */
  assertAuthenticated(): void {
    if (this.token === null) {
      const hint = this.missingTokenHint === undefined ? "" : ` ${this.missingTokenHint}`;
      throw new CliError(`No API token configured. Run 'login' or set EVALCTL_TOKEN.${hint}`, {
        exitCode: EXIT_AUTH,
        payload: { ok: false, error: "not_logged_in", message: `No API token configured.${hint}` },
      });
    }
  }

  /** Sends one JSON request and returns the parsed response; non-2xx statuses raise a `CliError` unless allowed. */
  async request(method: string, path: string, options: RequestOptions = {}): Promise<ApiResponse> {
    const requireAuth = options.requireAuth ?? true;
    if (requireAuth) {
      this.assertAuthenticated();
    }
    const url = this.buildUrl(path, options.query);
    const headers: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": `evalctl/${VERSION} (node/${process.versions.node}; ${process.platform})`,
    };
    if (requireAuth && this.token !== null) {
      if (!this.warnedCleartext && isNonLoopbackHttp(this.serverUrl)) {
        this.warnedCleartext = true;
        errOut(`Warning: sending API token over unencrypted HTTP (${this.serverUrl}); credentials travel in cleartext. Prefer HTTPS.`);
      }
      headers["Authorization"] = `Bearer ${this.token}`;
    }
    // One serialization decides both the bytes and Content-Length: the server refuses chunked bodies.
    let payload: Buffer | undefined;
    if (options.jsonBody !== undefined) {
      payload = Buffer.from(JSON.stringify(options.jsonBody), "utf8");
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(payload.byteLength);
    }
    for (const [name, value] of Object.entries(options.headers ?? {})) {
      if (FORBIDDEN_REQUEST_HEADERS.test(name)) {
        throw new Error(`evalctl never sends the ${name} header`);
      }
      headers[name] = value;
    }

    let raw: RawResponse;
    for (let retry = 0; ; retry += 1) {
      raw = await this.attempt(method, url, headers, payload, options.signal);
      // Only a rate limit that says how long to wait is worth waiting for: a quota or token cap has no Retry-After.
      const delay = (options.retryRateLimit ?? true) && raw.status === 429 ? retryDelayMs(raw.headers["retry-after"]) : null;
      if (delay === null || retry >= MAX_RATE_LIMIT_RETRIES) {
        break;
      }
      try {
        await this.sleepFn(delay, options.signal);
      } catch (err) {
        if (options.signal?.aborted === true) {
          throw new CliError(`${method} ${url} was aborted`, { exitCode: EXIT_RUNTIME });
        }
        throw err;
      }
    }
    return this.finish(raw, method, path, options.allowStatuses ?? []);
  }

  private finish(raw: RawResponse, method: string, path: string, allowStatuses: readonly number[]): ApiResponse {
    this.checkProtocolHeader(raw.headers);
    const ok = raw.status >= 200 && raw.status < 300;
    let text: string;
    if (ok) {
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(raw.bytes);
      } catch {
        throw new CliError(`Expected valid UTF-8 JSON from ${method} ${path} but received invalid UTF-8 bytes`, {
          exitCode: EXIT_RUNTIME,
        });
      }
    } else {
      text = new TextDecoder("utf-8").decode(raw.bytes);
    }
    const contentType = raw.headers["content-type"] ?? "";
    let parsed: unknown;
    let isJson = false;
    if (text.trim() === "") {
      parsed = {};
      isJson = raw.status === 204 || raw.status === 205;
    } else {
      try {
        parsed = JSON.parse(text);
        isJson = true;
      } catch {
        parsed = undefined;
      }
    }
    if (ok) {
      if (!isJson || !isObject(parsed)) {
        throw new CliError(
          `Expected a JSON object from ${method} ${path} but received ${describeNonJson(text, contentType)}`,
          { exitCode: EXIT_RUNTIME },
        );
      }
      return { status: raw.status, headers: raw.headers, body: parsed };
    }

    let body: JsonObject;
    if (isJson && isObject(parsed)) {
      body = parsed;
    } else if (isJson) {
      body = { error: `http_${raw.status}`, message: oneLine(cellText(parsed)) };
    } else {
      body = { error: `http_${raw.status}`, message: describeNonJson(text, contentType) };
    }
    if (allowStatuses.includes(raw.status)) {
      return { status: raw.status, headers: raw.headers, body };
    }
    const rawError = nonEmptyString(body["error"]);
    const rawMessage = nonEmptyString(body["message"]);
    const errCode = rawError !== undefined ? oneLine(rawError) : `http_${raw.status}`;
    const detail = rawMessage ?? raw.statusText;
    const prefix = raw.status === 409 || raw.status === 428 ? "Conflict HTTP" : "HTTP";
    const retryable = RETRYABLE_HTTP_STATUSES.has(raw.status);
    const parsedWait = retryable
      ? (retryAfterSeconds(raw.headers["retry-after"]) ?? retryAfterFromBody(body["retry_after"]))
      : null;
    const wait = raw.status === 429 ? parsedWait : null;
    if (raw.status === 429 && wait !== null && body["retry_after"] === undefined) {
      body = { ...body, retry_after: wait };
    }
    const cleanDetail = oneLine(detail);
    const advice = wait === null || /\b(?:retry|try again)\s+in\b/i.test(cleanDetail) ? "" : ` Try again in ${wait} s.`;
    const bareHumanError =
      rawMessage === undefined &&
      rawError !== undefined &&
      (errCode.toLowerCase() === cleanDetail.toLowerCase() || /\s/.test(errCode));
    const headline = bareHumanError
      ? `${prefix} ${raw.status}: ${errCode}${advice}`
      : `${prefix} ${raw.status} (${errCode}): ${cleanDetail}${advice}`;
    throw new CliError(headline, {
      exitCode: exitCodeForStatus(raw.status),
      payload: body,
      retryable,
      retryAfter: parsedWait,
    });
  }
}
