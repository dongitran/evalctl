import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { LOOPBACK_HOSTS, redactUrl } from "../config.js";
import { O_NOFOLLOW_SAFE, O_NONBLOCK_SAFE, tryLstat } from "../fsutil.js";
import { errorMessage, isObject, nonEmptyString, oneLine, truncate, type JsonObject } from "../util.js";
import { PROGRAM, VERSION } from "../version.js";
import { isCanonicalStableVersion } from "./semver.js";

export const ENV_NPM_REGISTRY = "EVALCTL_NPM_REGISTRY";
export const DEFAULT_NPM_REGISTRY = "https://registry.npmjs.org";
export const DEFAULT_CHECK_TIMEOUT_MS = 3_000;
export const MANUAL_CHECK_TIMEOUT_MS = 10_000;
export const MAX_DIST_TAGS_BYTES = 64 * 1024;
export const MAX_PACKUMENT_BYTES = 1024 * 1024;
export const MAX_NPMRC_BYTES = 64 * 1024;

export type NormalizeRegistryUrlResult =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: string };

export interface ResolvedRegistryUrl {
  readonly url: string;
  readonly source: "env" | "npmrc" | "default";
  readonly error?: string;
}

export type LatestVersionResult =
  | { readonly ok: true; readonly version: string }
  | { readonly ok: false; readonly reason: string; readonly status?: number };

export interface FetchLatestOptions {
  readonly timeoutMs?: number;
  readonly userAgent?: string;
  readonly fetchImpl?: typeof fetch;
  readonly maxDistTagsBytes?: number;
  readonly maxPackumentBytes?: number;
}

// eslint-disable-next-line no-control-regex -- rejecting control characters in URLs is intentional
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const AUTHORITY_RE = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i;
const HTTP_SCHEME_RE = /^https?:\/\/[^/?#]/i;

const MAX_REASON_CHARS = 240;

/** Collapses control characters, redacts URL credentials before and after truncation, and caps length at 240 chars. */
export function sanitizeReason(reason: string): string {
  // Redact before truncating so credentials in a long URL are never exposed by cutting off the `@host` suffix.
  const redacted = oneLine(redactUrl(reason));
  return oneLine(redactUrl(truncate(redacted, MAX_REASON_CHARS)));
}

/** Strips all trailing `/` characters in linear time. */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

/** Validates and normalizes an npm registry URL (HTTPS required outside loopback, no credentials/query/fragment). */
export function normalizeRegistryUrl(raw: string | undefined): NormalizeRegistryUrlResult {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (text === "") {
    return { ok: false, reason: "registry URL is empty" };
  }
  if (CONTROL_CHAR_RE.test(text)) {
    return { ok: false, reason: "registry URL contains invalid control characters" };
  }
  const authority = AUTHORITY_RE.exec(text)?.[1] ?? "";
  if (authority.includes("@") || text.includes("?") || text.includes("#")) {
    return { ok: false, reason: "registry URL must not contain credentials, query parameters, or fragments" };
  }
  if (!HTTP_SCHEME_RE.test(text)) {
    return { ok: false, reason: sanitizeReason(`invalid registry URL ${text}`) };
  }
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, reason: sanitizeReason(`invalid registry URL ${text}`) };
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "") {
    return { ok: false, reason: "registry URL must not contain credentials, query parameters, or fragments" };
  }
  if (parsed.port !== "") {
    const port = Number(parsed.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { ok: false, reason: sanitizeReason(`invalid registry URL port in ${text}`) };
    }
  }
  const rawHost = parsed.hostname.toLowerCase();
  const bareHost = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (bareHost === "") {
    return { ok: false, reason: sanitizeReason(`invalid registry URL ${text}`) };
  }
  if (parsed.protocol === "http:") {
    if (!LOOPBACK_HOSTS.has(bareHost)) {
      return {
        ok: false,
        reason: sanitizeReason(`insecure non-loopback registry URL ${text} (HTTPS required)`),
      };
    }
  } else if (parsed.protocol !== "https:") {
    return { ok: false, reason: sanitizeReason(`invalid registry URL scheme in ${text}`) };
  }
  const path = stripTrailingSlashes(parsed.pathname);
  return { ok: true, url: `${parsed.protocol}//${parsed.host}${path}` };
}

/** Reads only `$HOME/.npmrc`, refusing symlinks, FIFOs, directories, and oversized files. */
export function readUserNpmrc(homeDir: string): string | undefined {
  if (homeDir.trim() === "") {
    return undefined;
  }
  const npmrcPath = join(homeDir, ".npmrc");
  let fd: number | undefined;
  try {
    if (tryLstat(npmrcPath)?.isSymbolicLink() === true) {
      return undefined;
    }
    fd = openSync(npmrcPath, constants.O_RDONLY | O_NOFOLLOW_SAFE | O_NONBLOCK_SAFE);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_NPMRC_BYTES) {
      return undefined;
    }
    const buf = Buffer.allocUnsafe(MAX_NPMRC_BYTES + 1);
    let offset = 0;
    while (offset < buf.length) {
      const count = readSync(fd, buf, offset, buf.length - offset, null);
      if (count === 0) {
        break;
      }
      offset += count;
    }
    if (offset > MAX_NPMRC_BYTES) {
      return undefined;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, offset));
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup.
      }
    }
  }
}

function parseNpmrcValue(rawValue: string): string {
  let quote: '"' | "'" | null = null;
  let end = rawValue.length;
  for (let i = 0; i < rawValue.length; i += 1) {
    const ch = rawValue.charAt(i);
    if (quote === null) {
      if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "#" || ch === ";") {
        end = i;
        break;
      }
    } else if (ch === quote) {
      quote = null;
    }
  }
  const withoutComment = rawValue.slice(0, end).trim();
  if (
    withoutComment.length >= 2 &&
    ((withoutComment.startsWith('"') && withoutComment.endsWith('"')) ||
      (withoutComment.startsWith("'") && withoutComment.endsWith("'")))
  ) {
    return withoutComment.slice(1, -1).trim();
  }
  return withoutComment;
}

/** Extracts the last valid `registry=` value from user `.npmrc` contents. */
export function registryFromNpmrc(content: string): string | undefined {
  let winner: string | undefined;
  for (const line of content.split(/\r\n|\n|\r/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) {
      continue;
    }
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    if (key !== "registry") {
      continue;
    }
    const value = parseNpmrcValue(trimmed.slice(eqIndex + 1).trim());
    if (value !== "") {
      winner = value;
    }
  }
  return winner;
}

/** Resolves the registry URL with precedence `EVALCTL_NPM_REGISTRY` > `$HOME/.npmrc` > default (ignoring `npm_config_registry`). */
export function resolveRegistryUrl(env: NodeJS.ProcessEnv, npmrcContent?: string): ResolvedRegistryUrl {
  const fromEnv = nonEmptyString(env[ENV_NPM_REGISTRY]);
  if (fromEnv !== undefined) {
    const normalized = normalizeRegistryUrl(fromEnv);
    if (normalized.ok) {
      return { url: normalized.url, source: "env" };
    }
    return { url: DEFAULT_NPM_REGISTRY, source: "env", error: normalized.reason };
  }

  const fromNpmrc = npmrcContent !== undefined ? registryFromNpmrc(npmrcContent) : undefined;
  if (fromNpmrc !== undefined) {
    const normalized = normalizeRegistryUrl(fromNpmrc);
    if (normalized.ok) {
      return { url: normalized.url, source: "npmrc" };
    }
    return { url: DEFAULT_NPM_REGISTRY, source: "npmrc", error: normalized.reason };
  }

  return { url: DEFAULT_NPM_REGISTRY, source: "default" };
}

async function cancelBodyQuietly(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (body === null) {
    return;
  }
  try {
    await body.cancel();
  } catch {
    // Ignore stream-cancel errors so the original refusal reason is preserved.
  }
}

function isSignalAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

async function readBoundedJson(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ readonly ok: true; readonly body: JsonObject } | { readonly ok: false; readonly reason: string }> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null && contentLengthHeader.trim() !== "") {
    const declared = Number(contentLengthHeader.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      await cancelBodyQuietly(response.body);
      return { ok: false, reason: `registry response exceeded ${maxBytes} bytes` };
    }
  }

  if (response.body === null) {
    return { ok: false, reason: "registry returned an empty response" };
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };

  if (isSignalAborted(signal)) {
    onAbort();
    reader.releaseLock();
    return { ok: false, reason: "registry request timed out" };
  }

  signal.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const step: { done: boolean; value?: unknown } = await reader.read();
      if (isSignalAborted(signal)) {
        return { ok: false, reason: "registry request timed out" };
      }
      if (step.done || !(step.value instanceof Uint8Array)) {
        break;
      }
      total += step.value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // Ignore cancel errors once oversized limit is triggered.
        }
        return { ok: false, reason: `registry response exceeded ${maxBytes} bytes` };
      }
      chunks.push(Buffer.from(step.value));
    }
  } catch (err) {
    if (isSignalAborted(signal)) {
      return { ok: false, reason: "registry request timed out" };
    }
    return { ok: false, reason: `failed to read registry response: ${errorMessage(err)}` };
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return { ok: false, reason: "registry returned invalid UTF-8" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "registry returned invalid JSON" };
  }
  if (!isObject(parsed)) {
    return { ok: false, reason: "registry returned a non-object JSON payload" };
  }
  return { ok: true, body: parsed };
}

async function fetchWithSignal(
  fetchImpl: typeof fetch,
  url: string,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal,
): Promise<Response> {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error("request timed out");
  }
  const fetchPromise = fetchImpl(url, {
    method: "GET",
    headers,
    redirect: "manual",
    signal,
  });
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error("request timed out"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  // Avoid unhandled rejection warnings if timeout wins before the underlying fetch rejects.
  void fetchPromise.catch(() => {});
  try {
    return await Promise.race([fetchPromise, abortPromise]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

type StageResponse =
  | { readonly kind: "ok"; readonly status: number; readonly body: JsonObject }
  | { readonly kind: "redirect"; readonly status: number }
  | { readonly kind: "http-error"; readonly status: number }
  | { readonly kind: "fatal"; readonly reason: string };

function formatNetworkError(err: unknown): string {
  const base = errorMessage(err);
  if (err instanceof Error && err.cause !== undefined) {
    return `${base}: ${errorMessage(err.cause)}`;
  }
  return base;
}

async function requestStage(
  fetchImpl: typeof fetch,
  url: string,
  accept: string,
  userAgent: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<StageResponse> {
  let response: Response;
  try {
    response = await fetchWithSignal(fetchImpl, url, { Accept: accept, "User-Agent": userAgent }, signal);
  } catch (err) {
    if (signal.aborted) {
      return { kind: "fatal", reason: "registry request timed out" };
    }
    return { kind: "fatal", reason: formatNetworkError(err) };
  }

  if (response.status >= 300 && response.status < 400) {
    await cancelBodyQuietly(response.body);
    return { kind: "redirect", status: response.status };
  }
  if (response.status < 200 || response.status >= 300) {
    await cancelBodyQuietly(response.body);
    return { kind: "http-error", status: response.status };
  }

  const parsed = await readBoundedJson(response, maxBytes, signal);
  if (!parsed.ok) {
    return { kind: "fatal", reason: parsed.reason };
  }
  return { kind: "ok", status: response.status, body: parsed.body };
}

/** Fetches the latest canonical stable version of `packageName` from `registryUrl` using dist-tags with packument fallback. */
export async function fetchLatestVersion(
  packageName: string,
  registryUrl: string,
  options?: FetchLatestOptions,
): Promise<LatestVersionResult> {
  const pkg = packageName.trim();
  if (pkg === "" || pkg === "." || pkg === "..") {
    return { ok: false, reason: "package name is invalid" };
  }

  const normalized = normalizeRegistryUrl(registryUrl);
  if (!normalized.ok) {
    return { ok: false, reason: sanitizeReason(normalized.reason) };
  }
  const baseUrl = normalized.url;
  const encodedPkg = encodeURIComponent(pkg);
  const rawTimeoutMs = options?.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  const timeoutMs =
    Number.isFinite(rawTimeoutMs) && rawTimeoutMs >= 0 ? Math.min(rawTimeoutMs, 2_147_483_647) : DEFAULT_CHECK_TIMEOUT_MS;
  const userAgent = nonEmptyString(options?.userAgent) ?? `${PROGRAM}/${VERSION}`;
  const fetchImpl = options?.fetchImpl ?? fetch;
  const maxDistTagsBytes = options?.maxDistTagsBytes ?? MAX_DIST_TAGS_BYTES;
  const maxPackumentBytes = options?.maxPackumentBytes ?? MAX_PACKUMENT_BYTES;
  const signal = AbortSignal.timeout(timeoutMs);

  const stage1 = await requestStage(
    fetchImpl,
    `${baseUrl}/-/package/${encodedPkg}/dist-tags`,
    "application/json",
    userAgent,
    maxDistTagsBytes,
    signal,
  );

  if (stage1.kind === "redirect") {
    return { ok: false, status: stage1.status, reason: "registry redirected (redirects are refused)" };
  }
  if (stage1.kind === "fatal") {
    return { ok: false, reason: sanitizeReason(stage1.reason) };
  }
  if (stage1.kind === "ok") {
    const rawLatest = Object.hasOwn(stage1.body, "latest") ? stage1.body["latest"] : undefined;
    if (typeof rawLatest === "string" && isCanonicalStableVersion(rawLatest)) {
      return { ok: true, version: rawLatest };
    }
    return {
      ok: false,
      status: stage1.status,
      reason: "registry dist-tags payload missing a valid canonical stable latest version",
    };
  }

  // Stage 1 returned non-2xx/non-3xx (e.g. 404 on mirrors without /dist-tags): fall back to packument using the same signal.
  const stage2 = await requestStage(
    fetchImpl,
    `${baseUrl}/${encodedPkg}`,
    "application/vnd.npm.install-v1+json",
    userAgent,
    maxPackumentBytes,
    signal,
  );

  if (stage2.kind === "redirect") {
    return { ok: false, status: stage2.status, reason: "registry redirected (redirects are refused)" };
  }
  if (stage2.kind === "fatal") {
    return { ok: false, reason: sanitizeReason(stage2.reason) };
  }
  if (stage2.kind === "http-error") {
    return { ok: false, status: stage2.status, reason: sanitizeReason(`registry returned HTTP ${stage2.status}`) };
  }

  const distTags = Object.hasOwn(stage2.body, "dist-tags") ? stage2.body["dist-tags"] : undefined;
  if (!isObject(distTags)) {
    return { ok: false, status: stage2.status, reason: "registry packument missing dist-tags" };
  }
  const latest = Object.hasOwn(distTags, "latest") ? distTags["latest"] : undefined;
  if (typeof latest === "string" && isCanonicalStableVersion(latest)) {
    return { ok: true, version: latest };
  }
  return {
    ok: false,
    status: stage2.status,
    reason: "registry packument missing a valid canonical stable latest version",
  };
}
