import { AsyncLocalStorage } from "node:async_hooks";
import { cellText, isObject, oneLine, stripControls, type JsonObject } from "./util.js";

export interface TextSink {
  write(chunk: string): unknown;
  isTTY?: boolean;
}

interface Sinks {
  stdout: TextSink;
  stderr: TextSink;
}

// Commands print through the module-level functions below. The streams they print to belong to the run in
// progress (`withOutputSinks`), carried along its async calls, so concurrent runs never share or clobber them.
const storage = new AsyncLocalStorage<Sinks>();

function current(): Sinks {
  return storage.getStore() ?? { stdout: process.stdout, stderr: process.stderr };
}

/** Runs `fn` with `out`, `errOut`, `outRaw` and `emitJson` writing to `sinks`, for everything `fn` starts. */
export function withOutputSinks<T>(sinks: Sinks, fn: () => T): T {
  return storage.run(sinks, fn);
}

export function stdoutIsTty(): boolean {
  return current().stdout.isTTY === true;
}

/** A line on stdout. */
export function out(text = ""): void {
  current().stdout.write(`${text}\n`);
}

/** A line on stderr. */
export function errOut(text = ""): void {
  current().stderr.write(`${text}\n`);
}

/** Text exactly as given, no newline added. Control characters are dropped when a terminal is reading. */
export function outRaw(text: string): void {
  current().stdout.write(stdoutIsTty() ? stripControls(text) : text);
}

export function emitJson(data: unknown): void {
  current().stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

export function displayText(value: unknown): string {
  return oneLine(cellText(value));
}

function width(text: string): number {
  return Array.from(text).length;
}

function pad(text: string, size: number): string {
  return text + " ".repeat(Math.max(0, size - width(text)));
}

/** Left-aligned columns separated by two spaces, a dashed rule under the headers, no trailing blanks. */
export function formatTable(headers: readonly string[], rows: readonly (readonly unknown[])[]): string {
  const body = rows.map((row) => row.map(displayText));
  const widths = headers.map((header) => width(header));
  for (const row of body) {
    row.forEach((text, index) => {
      if (index < widths.length) {
        widths[index] = Math.max(widths[index] ?? 0, width(text));
      }
    });
  }
  const render = (cells: readonly string[]): string =>
    widths
      .map((size, index) => pad(cells[index] ?? "", size))
      .join("  ")
      .trimEnd();
  return [render(headers), render(widths.map((size) => "-".repeat(size))), ...body.map(render)].join("\n");
}

/** `YYYY-MM-DD HH:MM:SSZ` for epoch seconds; anything else is shown as given, null as a dash. */
export function formatTimestamp(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(value * 1000);
    if (!Number.isNaN(date.getTime())) {
      return `${date.toISOString().slice(0, 19).replace("T", " ")}Z`;
    }
  }
  if (value === null || value === undefined) {
    return "-";
  }
  return typeof value === "string" ? value : displayText(value);
}

/** Turns a server-relative link into an absolute one for display; absolute links and other text pass through. */
export function resolveDisplayUrl(serverUrl: string, rawUrl: unknown): string {
  if (rawUrl === null || rawUrl === undefined) {
    return "";
  }
  const text = cellText(rawUrl, "").trim();
  if (text === "") {
    return "";
  }
  if (/^https?:\/\//i.test(text)) {
    return text;
  }
  if (text.startsWith("/") && !text.startsWith("//")) {
    const base = serverUrl.replace(/\/+$/, "");
    return base === "" ? text : `${base}${text}`;
  }
  return text;
}

export function printValidationIssues(payload: Readonly<JsonObject>): boolean {
  const asList = (value: unknown): JsonObject[] => (Array.isArray(value) ? (value as unknown[]).filter(isObject) : []);
  const errors = asList(payload["errors"]);
  const warnings = asList(payload["warnings"]);
  const unacked = asList(payload["unacked_warnings"]);
  const unackedCodes = new Set(unacked.map((warning) => warning["code"]));
  let printed = false;
  const line = (tag: string, item: JsonObject): void => {
    printed = true;
    const field = item["field"] ? ` (${displayText(item["field"])})` : "";
    errOut(`[${tag}] ${displayText(item["code"])}${field}: ${displayText(item["message"])}`);
    if (item["hint"]) {
      errOut(`  hint: ${displayText(item["hint"])}`);
    }
  };
  for (const item of errors) {
    line("ERROR", item);
  }
  for (const item of warnings) {
    line(unackedCodes.has(item["code"]) ? "WARN-UNACKED" : "WARN", item);
  }
  for (const item of unacked) {
    if (!warnings.some((warning) => warning["code"] === item["code"])) {
      line("WARN-UNACKED", item);
    }
  }
  return printed;
}

/** Prints validation issues plus any non-redundant server message, or a fallback line so failures are never silent. */
export function printValidationMessage(payload: Readonly<JsonObject>, fallback?: string): void {
  const printed = printValidationIssues(payload);
  const rawMessage = payload["message"];
  const message = typeof rawMessage === "string" && rawMessage.trim() !== "" ? rawMessage : undefined;
  if (message !== undefined) {
    const errors = Array.isArray(payload["errors"]) ? (payload["errors"] as unknown[]).filter(isObject) : [];
    const alreadyShown = errors.some((item) => item["message"] === message);
    if (!alreadyShown) {
      errOut(displayText(message));
    }
  } else if (!printed && fallback !== undefined) {
    const rawCode = payload["error"];
    const code = typeof rawCode === "string" && rawCode.trim() !== "" ? rawCode : undefined;
    errOut(code !== undefined ? `${fallback} (${displayText(code)}).` : `${fallback}.`);
  }
}

export type HashChanges = Record<string, readonly [string | null, string | null]>;

/**
 * What a save did to the definition hashes, from the previous sidecar entry and the server's answer.
 * Without a visible change the server's own `hash-change` warning, if any, becomes the notice.
 */
export function hashImpactChanges(
  previous: Readonly<JsonObject> | null | undefined,
  response: Readonly<JsonObject>,
): { changes: HashChanges; notice: string | null } {
  const changes: HashChanges = {};
  if (previous) {
    for (const key of ["voice_hash", "text_hash"] as const) {
      if (key in previous) {
        const before = previous[key] ?? null;
        const after = response[key] ?? null;
        if (before !== after) {
          changes[key] = [before === null ? null : cellText(before), after === null ? null : cellText(after)];
        }
      }
    }
  }
  let notice: string | null = null;
  if (Object.keys(changes).length === 0 && Array.isArray(response["warnings"])) {
    for (const warning of response["warnings"] as unknown[]) {
      if (isObject(warning) && warning["code"] === "hash-change") {
        const message = warning["message"];
        notice =
          typeof message === "string" && message !== ""
            ? message
            : "Definition hash changed; score history will start a new definition series.";
        break;
      }
    }
  }
  return { changes, notice };
}

export function printHashImpactBanner(changes: Readonly<HashChanges>, notice: string | null = null): void {
  const entries = Object.entries(changes);
  if (entries.length === 0 && notice === null) {
    return;
  }
  out("=== Hash Impact Banner ===");
  for (const [key, [before, after]] of entries) {
    out(`  ${key}: ${before ?? "null"} -> ${after ?? "null"}`);
  }
  out(notice !== null ? `  ${oneLine(notice)}` : "  Score history will start a new definition series for changed hashes.");
  out("==========================");
}
