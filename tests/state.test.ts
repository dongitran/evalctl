import { describe, expect, it } from "vitest";
import { PENDING_ITEM_STATES, PENDING_PART_STATES, evalRequestSettled, itemIsPending, partIsPending } from "../src/state.js";

describe("pending states", () => {
  it("lists the item and part states that are still moving", () => {
    expect([...PENDING_ITEM_STATES].sort((a, b) => String(a).localeCompare(String(b)))).toEqual(
      [null, "awaiting_report", "held", "importing", "pending", "queued", "running", "sending", "unconfirmed", "waiting_for_resource"].sort((a, b) =>
        String(a).localeCompare(String(b)),
      ),
    );
    expect([...PENDING_PART_STATES].sort()).toEqual(["held", "ready", "sending", "submitted", "unconfirmed"]);
  });
});

describe("itemIsPending", () => {
  it.each(["queued", "held", "sending", "pending", "waiting_for_resource", "running", "importing", "awaiting_report", "unconfirmed"])(
    "treats %s as pending",
    (state) => {
      expect(itemIsPending({ state })).toBe(true);
    },
  );

  it("treats a missing state as pending", () => {
    expect(itemIsPending({})).toBe(true);
    expect(itemIsPending({ state: null })).toBe(true);
  });

  it.each(["done", "failed", "cancelled", "skipped"])("treats %s as settled", (state) => {
    expect(itemIsPending({ state })).toBe(false);
  });

  it("settles an unconfirmed item that lost to a competing pipeline", () => {
    expect(itemIsPending({ state: "unconfirmed", reason: "competing_pipelines" })).toBe(false);
    expect(itemIsPending({ state: "unconfirmed", reason: "other" })).toBe(true);
    expect(itemIsPending({ state: "running", reason: "competing_pipelines" })).toBe(true);
  });
});

describe("partIsPending", () => {
  it.each(["ready", "held", "sending", "submitted", "unconfirmed"])("treats %s as pending", (state) => {
    expect(partIsPending({ state })).toBe(true);
  });

  it("treats a missing or finished state as settled", () => {
    expect(partIsPending({})).toBe(false);
    expect(partIsPending({ state: "done" })).toBe(false);
    expect(partIsPending({ state: "failed" })).toBe(false);
  });

  it("settles an unconfirmed part that lost to a competing pipeline", () => {
    expect(partIsPending({ state: "unconfirmed", detail: "competing_pipelines" })).toBe(false);
    expect(partIsPending({ state: "unconfirmed", detail: "other" })).toBe(true);
    expect(partIsPending({ state: "submitted", detail: "no_job" })).toBe(false);
    expect(partIsPending({ state: "submitted", detail: "pipeline_gone" })).toBe(false);
    expect(partIsPending({ state: "submitted", detail: "queued" })).toBe(true);
  });
});

describe("evalRequestSettled", () => {
  const passed = { state: "done", verdict: "passed" };

  it("is not settled while any item is pending", () => {
    expect(evalRequestSettled({ items: [passed, { state: "running" }] })).toEqual({ settled: false, allPassed: false });
  });

  it("passes when every item is done and passed", () => {
    expect(evalRequestSettled({ items: [passed, passed] })).toEqual({ settled: true, allPassed: true });
  });

  it("fails when a settled item did not pass", () => {
    expect(evalRequestSettled({ items: [passed, { state: "done", verdict: "failed" }] })).toEqual({ settled: true, allPassed: false });
    expect(evalRequestSettled({ items: [passed, { state: "failed" }] })).toEqual({ settled: true, allPassed: false });
    expect(evalRequestSettled({ items: [{ state: "done" }] })).toEqual({ settled: true, allPassed: false });
  });

  it("counts a competing-pipeline item as settled, and not passed", () => {
    expect(evalRequestSettled({ items: [passed, { state: "unconfirmed", reason: "competing_pipelines" }] })).toEqual({
      settled: true,
      allPassed: false,
    });
  });

  it("lets items decide over parts", () => {
    expect(evalRequestSettled({ items: [passed], parts: [{ state: "sending" }] })).toEqual({ settled: true, allPassed: true });
  });

  it("settles on parts alone when there are no items, and never passes", () => {
    expect(evalRequestSettled({ items: [], parts: [{ state: "submitted" }] })).toEqual({ settled: false, allPassed: false });
    expect(evalRequestSettled({ parts: [{ state: "done" }] })).toEqual({ settled: true, allPassed: false });
    expect(evalRequestSettled({ parts: [{ state: "unconfirmed", detail: "competing_pipelines" }] })).toEqual({ settled: true, allPassed: false });
    expect(evalRequestSettled({})).toEqual({ settled: true, allPassed: false });
  });
});
