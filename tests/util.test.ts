import { describe, expect, it } from "vitest";
import { CliError, EXIT_AUTH, EXIT_RUNTIME, errorToJson } from "../src/errors.js";
import {
  asArray,
  asObject,
  asString,
  cellText,
  errorCode,
  errorMessage,
  hasDisallowedControls,
  isObject,
  nonEmptyString,
  oneLine,
  splitCsvList,
  stringList,
  stripControls,
  truncate,
  utcNowIso,
} from "../src/util.js";

describe("type helpers", () => {
  it("distinguishes plain JSON objects from arrays and primitives", () => {
    expect(isObject({ a: 1 })).toBe(true);
    expect(isObject([])).toBe(false);
    expect(isObject(null)).toBe(false);
    expect(isObject("text")).toBe(false);
    expect(asObject({ a: 1 })).toEqual({ a: 1 });
    expect(asObject("not an object")).toEqual({});
    expect(asArray([1, 2])).toEqual([1, 2]);
    expect(asArray("not an array")).toEqual([]);
  });

  it("extracts strings and trimmed non-empty strings", () => {
    expect(asString("hello")).toBe("hello");
    expect(asString("")).toBe("");
    expect(asString(42)).toBeUndefined();
    expect(asString(null)).toBeUndefined();
    expect(nonEmptyString("  ok  ")).toBe("ok");
    expect(nonEmptyString("   ")).toBeUndefined();
    expect(nonEmptyString(123)).toBeUndefined();
    expect(stringList(["a", 1, "b", null, "c"])).toEqual(["a", "b", "c"]);
    expect(stringList("not-an-array")).toEqual([]);
  });
});

describe("formatting and text helpers", () => {
  it("formats cell text for every primitive and structured type", () => {
    expect(cellText(null)).toBe("-");
    expect(cellText(undefined, "")).toBe("");
    expect(cellText("abc")).toBe("abc");
    expect(cellText(42)).toBe("42");
    expect(cellText(false)).toBe("false");
    expect(cellText(12n)).toBe("12");
    expect(cellText({ k: "v" })).toBe('{"k":"v"}');
  });

  it("formats second-resolution UTC timestamps", () => {
    expect(utcNowIso(new Date("2026-03-04T05:06:07.891Z"))).toBe("2026-03-04T05:06:07Z");
  });

  it("splits comma-separated lists and deduplicates in first-seen order", () => {
    expect(splitCsvList(undefined)).toEqual([]);
    expect(splitCsvList(["a, b", " , c ", "b,a"])).toEqual(["a", "b", "c"]);
  });

  it("sanitizes and detects disallowed control characters", () => {
    expect(oneLine("a\nb\tc\u001bd")).toBe("a b c d");
    expect(stripControls("a\nb\tc\r\u0007\u001b\u0085d")).toBe("a\nb\tc\rd");
    expect(hasDisallowedControls("plain\ttext\r\n")).toBe(false);
    expect(hasDisallowedControls("has\u0000nul")).toBe(true);
    expect(hasDisallowedControls("has\u001besc")).toBe(true);
    expect(hasDisallowedControls("has\u009bc1")).toBe(true);
  });

  it("truncates by Unicode code points", () => {
    expect(truncate("abc", 3)).toBe("abc");
    expect(truncate("abcd", 3)).toBe("ab\u2026");
    expect(truncate("\u{1F600}\u{1F601}\u{1F602}", 2)).toBe("\u{1F600}\u2026");
    expect(truncate("abcd", 1)).toBe("\u2026");
  });
});

describe("error helpers", () => {
  it("reads string error codes and formats unknown throwables", () => {
    expect(errorCode(Object.assign(new Error("boom"), { code: "ENOENT" }))).toBe("ENOENT");
    expect(errorCode({ code: 42 })).toBeUndefined();
    expect(errorCode(null)).toBeUndefined();
    expect(errorCode("ENOENT")).toBeUndefined();
    expect(errorMessage(new Error("kaboom"))).toBe("kaboom");
    expect(errorMessage("plain failure")).toBe("plain failure");
  });

  it("serializes CliError payloads with a reliable fallback code", () => {
    const fallback = new CliError("failed", { exitCode: EXIT_AUTH, payload: { error: 123, detail: "extra" } });
    expect(errorToJson(fallback)).toEqual({
      error: "cli_error",
      detail: "extra",
      ok: false,
      message: "failed",
      exit_code: EXIT_AUTH,
    });

    const plain = new CliError("boom");
    expect(plain.exitCode).toBe(EXIT_RUNTIME);
    expect(errorToJson(plain)).toEqual({
      ok: false,
      error: "cli_error",
      message: "boom",
      exit_code: EXIT_RUNTIME,
    });
  });
});
