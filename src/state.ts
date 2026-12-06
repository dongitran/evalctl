import { asArray, isObject, type JsonObject } from "./util.js";

// A request item is still moving while it has no state yet or sits in one of these; `null` stands for "no state".
export const PENDING_ITEM_STATES: ReadonlySet<string | null> = new Set([
  null,
  "queued",
  "held",
  "sending",
  "pending",
  "waiting_for_resource",
  "running",
  "importing",
  "awaiting_report",
  "unconfirmed",
]);

export const PENDING_PART_STATES: ReadonlySet<string> = new Set(["ready", "held", "sending", "submitted", "unconfirmed"]);

/** An unconfirmed item that lost to a competing pipeline will never confirm, so it counts as settled. */
export function itemIsPending(item: Readonly<JsonObject>): boolean {
  const state = typeof item["state"] === "string" ? item["state"] : null;
  if (state === "unconfirmed" && item["reason"] === "competing_pipelines") {
    return false;
  }
  return PENDING_ITEM_STATES.has(state);
}

export function partIsPending(part: Readonly<JsonObject>): boolean {
  const state = part["state"];
  if (state === "unconfirmed" && part["detail"] === "competing_pipelines") {
    return false;
  }
  if (state === "submitted" && (part["detail"] === "no_job" || part["detail"] === "pipeline_gone")) {
    return false;
  }
  return typeof state === "string" && PENDING_PART_STATES.has(state);
}

/**
 * Whether an evaluation request has stopped moving, and whether everything in it passed.
 * Items decide when there are any; a request that only has parts settles when no part is pending, and never passes.
 */
export function evalRequestSettled(view: Readonly<JsonObject>): { settled: boolean; allPassed: boolean } {
  const items = asArray(view["items"]).filter(isObject);
  const parts = asArray(view["parts"]).filter(isObject);
  if (items.length > 0) {
    if (items.some(itemIsPending)) {
      return { settled: false, allPassed: false };
    }
    return { settled: true, allPassed: items.every((item) => item["state"] === "done" && item["verdict"] === "passed") };
  }
  if (parts.some(partIsPending)) {
    return { settled: false, allPassed: false };
  }
  return { settled: true, allPassed: false };
}
