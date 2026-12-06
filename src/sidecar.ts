import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { ApiClient } from "./client.js";
import { sameServerOrigin } from "./config.js";
import { checkOutputPath, O_NOFOLLOW_SAFE, O_NONBLOCK_SAFE, writeFileAtomic } from "./fsutil.js";
import { isObject, nonEmptyString, stringList, utcNowIso, type JsonObject } from "./util.js";

export const SIDECAR_FILENAME = ".evalctl-state.json";
export const MAX_SIDECAR_BYTES = 4 * 1024 * 1024;

export interface SidecarState {
  version: number;
  /** Scenario id to what was last seen of it on the server. */
  scenarios: JsonObject;
  /** Local file name to scenario id. */
  files: JsonObject;
}

// Ids and file names come from a server, so both maps are prototype-less: an id such as `__proto__` is just a key.
function bareMap(source: unknown): JsonObject {
  const map: JsonObject = Object.create(null) as JsonObject;
  if (isObject(source)) {
    for (const key of Object.keys(source)) {
      map[key] = source[key];
    }
  }
  return map;
}

function emptyState(): SidecarState {
  return { version: 1, scenarios: bareMap(undefined), files: bareMap(undefined) };
}

export function sidecarPath(dir: string): string {
  return join(dir, SIDECAR_FILENAME);
}

/** Reads the state file of a directory; a missing, unreadable, oversized or malformed file is an empty state. */
export function loadSidecar(dir: string): SidecarState {
  let data: unknown;
  try {
    const fd = openSync(sidecarPath(dir), constants.O_RDONLY | O_NOFOLLOW_SAFE | O_NONBLOCK_SAFE);
    try {
      const stats = fstatSync(fd);
      if (!stats.isFile() || stats.size > MAX_SIDECAR_BYTES) {
        return emptyState();
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const chunk = Buffer.allocUnsafe(8192);
      for (;;) {
        const count = readSync(fd, chunk, 0, chunk.length, null);
        if (count === 0) {
          break;
        }
        total += count;
        if (total > MAX_SIDECAR_BYTES) {
          return emptyState();
        }
        chunks.push(Buffer.from(chunk.subarray(0, count)));
      }
      data = JSON.parse(Buffer.concat(chunks, total).toString("utf8").replace(/^\uFEFF/, ""));
    } finally {
      closeSync(fd);
    }
  } catch {
    return emptyState();
  }
  if (!isObject(data)) {
    return emptyState();
  }
  return {
    version: typeof data["version"] === "number" ? data["version"] : 1,
    scenarios: bareMap(data["scenarios"]),
    files: bareMap(data["files"]),
  };
}

/** Writes the state file atomically with mode 0600. */
export function saveSidecar(dir: string, state: Readonly<SidecarState>): string {
  const path = sidecarPath(dir);
  checkOutputPath(path, dir);
  writeFileAtomic(path, `${JSON.stringify(state, null, 2)}\n`, {
    fileMode: 0o600, refuseSymlink: true, label: "state file",
  });
  return path;
}

/**
 * The scenario id and saved entry for a local YAML file, by explicit id or by the file name recorded at the last pull.
 * An entry saved against another server origin is withheld: its ETag means nothing here.
 */
export function lookupSidecar(
  yamlPath: string,
  explicitId?: string | null,
  options: { serverUrl?: string } = {},
): { id: string | null; entry: JsonObject | null } {
  const state = loadSidecar(dirname(yamlPath));
  const fromFile = state.files[basename(yamlPath)];
  const id = nonEmptyString(explicitId) ?? (typeof fromFile === "string" ? fromFile : undefined);
  if (id === undefined) {
    return { id: null, entry: null };
  }
  const entry = state.scenarios[id];
  if (!isObject(entry)) {
    return { id, entry: null };
  }
  if (options.serverUrl !== undefined) {
    const savedServer = entry["server"];
    if (typeof savedServer !== "string" || !sameServerOrigin(savedServer, options.serverUrl)) {
      return { id, entry: null };
    }
  }
  return { id, entry };
}

/** The screen file names a scenario detail refers to (`body.reference.screens`). */
export function extractScreens(detail: Readonly<JsonObject>): string[] {
  const body = detail["body"];
  const reference = isObject(body) ? body["reference"] : undefined;
  return isObject(reference) ? stringList(reference["screens"]) : [];
}

/** Records what the server holds for a local file, after a pull or a push. */
export function updateSidecar(yamlPath: string, detail: Readonly<JsonObject>, serverUrl: string): JsonObject {
  const id = String(detail["id"]);
  const dir = dirname(yamlPath);
  const state = loadSidecar(dir);
  const entry: JsonObject = {
    id,
    file: basename(yamlPath),
    etag: detail["etag"] ?? null,
    current_rev: detail["current_rev"] ?? null,
    origin: detail["origin"] ?? null,
    status: detail["status"] ?? null,
    voice_hash: detail["voice_hash"] ?? null,
    text_hash: detail["text_hash"] ?? null,
    screens: extractScreens(detail),
    pulled_at: utcNowIso(),
    server: serverUrl,
  };
  state.scenarios[id] = entry;
  state.files[basename(yamlPath)] = id;
  saveSidecar(dir, state);
  return entry;
}

/** Keep today's server status and revision while retaining the hashes of the local file. */
export function recordScenarioAction(
  dir: string,
  id: string,
  detail: Readonly<JsonObject>,
  serverUrl: string,
  archivedIfMatch?: string,
): boolean {
  const state = loadSidecar(dir);
  const entry = state.scenarios[id];
  if (!isObject(entry) || typeof entry["server"] !== "string" || !sameServerOrigin(entry["server"], serverUrl)) {
    return false;
  }
  const archiveOfLocalRevision = archivedIfMatch !== undefined && archivedIfMatch === entry["etag"];
  entry["etag"] = archiveOfLocalRevision ? (detail["etag"] ?? null) : null;
  entry["current_rev"] = detail["current_rev"] ?? null;
  entry["status"] = detail["status"] ?? null;
  saveSidecar(dir, state);
  return entry["etag"] === null;
}

/**
 * The ETag to send as `If-Match` for a change to `scenarioId`: the one given on the command line, else the one saved
 * in `cwd` for this very server, else a fresh read of the scenario (returned too, so the caller need not fetch twice).
 */
export async function resolveEtagForAction(
  client: ApiClient,
  scenarioId: string,
  explicitIfMatch: string | null | undefined,
  cwd: string = process.cwd(),
): Promise<{ etag: string | null; detail: JsonObject | null }> {
  const explicit = nonEmptyString(explicitIfMatch);
  if (explicit !== undefined) {
    return { etag: explicit, detail: null };
  }
  const entry = loadSidecar(cwd).scenarios[scenarioId];
  const savedEtag = isObject(entry) ? nonEmptyString(entry["etag"]) : undefined;
  if (
    isObject(entry) &&
    savedEtag !== undefined &&
    typeof entry["server"] === "string" &&
    sameServerOrigin(entry["server"], client.serverUrl)
  ) {
    return { etag: savedEtag, detail: null };
  }
  const { body, headers } = await client.request("GET", `/api/scenarios/${encodeURIComponent(scenarioId)}`);
  return { etag: nonEmptyString(body["etag"]) ?? nonEmptyString(headers["etag"]) ?? null, detail: body };
}
