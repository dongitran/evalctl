import { describe, expect, it } from "vitest";
import {
  emitJson,
  errOut,
  formatTable,
  formatTimestamp,
  hashImpactChanges,
  out,
  outRaw,
  printHashImpactBanner,
  printValidationIssues,
  resolveDisplayUrl,
  withOutputSinks,
} from "../src/output.js";
import { CaptureStream } from "./helpers/run-cli.js";

interface Capture {
  stdout: CaptureStream;
  stderr: CaptureStream;
  /** Runs `fn` with the module's writers pointed at this capture. */
  within(fn: () => void): void;
}

function capture(tty = false): Capture {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  (stdout as unknown as { isTTY: boolean }).isTTY = tty;
  return { stdout, stderr, within: (fn) => withOutputSinks({ stdout, stderr }, fn) };
}

describe("formatTable", () => {
  it("aligns columns, rules off the headers and trims trailing blanks", () => {
    const text = formatTable(["ID", "TITLE"], [["alpha", "First"], ["b", "A longer title"]]);
    expect(text).toBe(["ID     TITLE", "-----  --------------", "alpha  First", "b      A longer title"].join("\n"));
    expect(text.split("\n").every((line) => line === line.trimEnd())).toBe(true);
  });

  it("shows null and undefined as a dash, and objects as JSON", () => {
    expect(formatTable(["A", "B", "C"], [[null, undefined, { x: 1 }]]).split("\n")[2]).toBe('-  -  {"x":1}');
  });

  it("measures characters rather than UTF-16 units", () => {
    const lines = formatTable(["NAME", "N"], [["\u{1F600}\u{1F600}", 1], ["abcd", 2]]).split("\n");
    expect(lines[2]).toBe("\u{1F600}\u{1F600}    1");
    expect(lines[3]).toBe("abcd  2");
  });

  it("replaces control characters in cells with spaces", () => {
    const text = formatTable(["T"], [["a\u001b[31mred\nnext\u0007"]]);
    // eslint-disable-next-line no-control-regex -- matching control characters is the whole point
    expect(text).not.toMatch(/[\u001b\u0007]/);
    expect(text.split("\n")).toHaveLength(3);
  });

  it("copes with ragged rows and no rows", () => {
    expect(formatTable(["A", "B"], [["x"]]).split("\n")[2]).toBe("x");
    expect(formatTable(["A", "B"], [])).toBe("A  B\n-  -");
    expect(formatTable(["A"], [["x", "extra"]]).split("\n")[2]).toBe("x");
  });
});

describe("formatTimestamp", () => {
  it("formats epoch seconds as UTC", () => {
    expect(formatTimestamp(0)).toBe("1970-01-01 00:00:00Z");
    expect(formatTimestamp(1_767_225_600)).toBe("2026-01-01 00:00:00Z");
    expect(formatTimestamp(1_767_225_600.9)).toBe("2026-01-01 00:00:00Z");
  });

  it("passes other values through", () => {
    expect(formatTimestamp(null)).toBe("-");
    expect(formatTimestamp(undefined)).toBe("-");
    expect(formatTimestamp("2026-01-01T00:00:00Z")).toBe("2026-01-01T00:00:00Z");
    expect(formatTimestamp(Number.NaN)).toBe("NaN");
    expect(formatTimestamp(1e20)).toBe("100000000000000000000");
    expect(formatTimestamp(true)).toBe("true");
  });
});

describe("resolveDisplayUrl", () => {
  it.each([
    ["https://eval.example.com", "/requests/abc", "https://eval.example.com/requests/abc"],
    ["https://eval.example.com/", "/requests/abc", "https://eval.example.com/requests/abc"],
    ["https://eval.example.com", "https://elsewhere.example.org/x", "https://elsewhere.example.org/x"],
    ["https://eval.example.com", "HTTP://UPPER.example.org", "HTTP://UPPER.example.org"],
    ["https://eval.example.com", "//protocol-relative.example.org", "//protocol-relative.example.org"],
    ["https://eval.example.com", "relative/path", "relative/path"],
    ["https://eval.example.com", "  /padded  ", "https://eval.example.com/padded"],
    ["https://eval.example.com", "", ""],
    ["https://eval.example.com", null, ""],
    ["https://eval.example.com", undefined, ""],
    ["", "/only-path", "/only-path"],
  ])("%s + %j -> %j", (server, raw, expected) => {
    expect(resolveDisplayUrl(server, raw)).toBe(expected);
  });
});

describe("hashImpactChanges", () => {
  it("reports each hash that differs from the previous entry", () => {
    expect(hashImpactChanges({ voice_hash: "v1", text_hash: "t1" }, { voice_hash: "v2", text_hash: "t1" })).toEqual({
      changes: { voice_hash: ["v1", "v2"] },
      notice: null,
    });
    expect(hashImpactChanges({ voice_hash: null, text_hash: "t1" }, { voice_hash: "v2", text_hash: null })).toEqual({
      changes: { voice_hash: [null, "v2"], text_hash: ["t1", null] },
      notice: null,
    });
  });

  it("ignores hashes the previous entry never had, and unchanged ones", () => {
    expect(hashImpactChanges({ text_hash: "t1" }, { voice_hash: "v2", text_hash: "t1" }).changes).toEqual({});
    expect(hashImpactChanges({ voice_hash: null }, {}).changes).toEqual({});
    expect(hashImpactChanges(null, { voice_hash: "v2" }).changes).toEqual({});
    expect(hashImpactChanges(undefined, {}).changes).toEqual({});
  });

  it("falls back to the server's hash-change warning when nothing differs visibly", () => {
    const warnings = [{ code: "other", message: "x" }, { code: "hash-change", message: "History restarts." }];
    expect(hashImpactChanges(null, { warnings }).notice).toBe("History restarts.");
    expect(hashImpactChanges(null, { warnings: [{ code: "hash-change" }] }).notice).toContain("score history will start a new definition series");
    expect(hashImpactChanges({ voice_hash: "v1" }, { voice_hash: "v2", warnings }).notice).toBeNull();
    expect(hashImpactChanges(null, { warnings: "nope" }).notice).toBeNull();
  });
});

describe("printHashImpactBanner", () => {
  it("prints nothing without changes or a notice", () => {
    const { stdout, within } = capture();
    within(() => printHashImpactBanner({}));
    expect(stdout.text()).toBe("");
  });

  it("prints the changes with the default explanation", () => {
    const { stdout, within } = capture();
    within(() => printHashImpactBanner({ voice_hash: ["v1", "v2"], text_hash: [null, "t2"] }));
    expect(stdout.text()).toBe(
      [
        "=== Hash Impact Banner ===",
        "  voice_hash: v1 -> v2",
        "  text_hash: null -> t2",
        "  Score history will start a new definition series for changed hashes.",
        "==========================",
        "",
      ].join("\n"),
    );
  });

  it("prefers the server's notice", () => {
    const { stdout, within } = capture();
    within(() => printHashImpactBanner({}, "Heads up.\u001b[0m"));
    expect(stdout.text()).toContain("  Heads up. [0m\n");
    expect(stdout.text()).not.toContain("\u001b");
  });
});

describe("printValidationIssues", () => {
  it("prints errors, warnings and hints to stderr, marking unacknowledged warnings", () => {
    const { stdout, stderr, within } = capture();
    within(() => printValidationIssues({
      errors: [{ code: "missing-field", field: "title", message: "The title is required.", hint: "Add a title: line." }],
      warnings: [
        { code: "hash-change", message: "Hashes change." },
        { code: "long-text", field: "opening", message: "Very long." },
      ],
      unacked_warnings: [{ code: "long-text" }],
    }));
    expect(stdout.text()).toBe("");
    expect(stderr.text()).toBe(
      [
        "[ERROR] missing-field (title): The title is required.",
        "  hint: Add a title: line.",
        "[WARN] hash-change: Hashes change.",
        "[WARN-UNACKED] long-text (opening): Very long.",
        "",
      ].join("\n"),
    );
  });

  it("copes with a payload that has no issues", () => {
    const { stderr, within } = capture();
    within(() => {
      printValidationIssues({});
      printValidationIssues({ errors: "x", warnings: [null, 3] });
    });
    expect(stderr.text()).toBe("");
  });

  it("prints unacknowledged warnings that were not repeated in the warnings list", () => {
    const { stderr, within } = capture();
    within(() =>
      printValidationIssues({
        warnings: [{ code: "first-warn", message: "First." }],
        unacked_warnings: [{ code: "extra-warn", field: "opening", message: "Needs ack." }],
      }),
    );
    expect(stderr.text()).toBe(
      ["[WARN] first-warn: First.", "[WARN-UNACKED] extra-warn (opening): Needs ack.", ""].join("\n"),
    );
  });
});

describe("writers", () => {
  it("writes lines, raw text and JSON to the right streams", () => {
    const { stdout, stderr, within } = capture();
    within(() => {
      out("line");
      out();
      outRaw("raw");
      errOut("problem");
      emitJson({ a: [1, "\u00e9"] });
    });
    expect(stdout.text()).toBe(`line\n\nraw${JSON.stringify({ a: [1, "\u00e9"] }, null, 2)}\n`);
    expect(stderr.text()).toBe("problem\n");
  });

  it("drops control characters from raw text only when a terminal is reading", () => {
    const piped = capture(false);
    piped.within(() => outRaw("a\u001b[31mb\tc\n"));
    expect(piped.stdout.text()).toBe("a\u001b[31mb\tc\n");
    const terminal = capture(true);
    terminal.within(() => outRaw("a\u001b[31mb\tc\n"));
    expect(terminal.stdout.text()).toBe("a[31mb\tc\n");
  });

  it("keeps simultaneous runs apart", async () => {
    const first = capture();
    const second = capture();
    const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));
    await Promise.all([
      withOutputSinks({ stdout: first.stdout, stderr: first.stderr }, async () => {
        out("one-a");
        await pause();
        out("one-b");
      }),
      withOutputSinks({ stdout: second.stdout, stderr: second.stderr }, async () => {
        await pause();
        out("two-a");
      }),
    ]);
    expect(first.stdout.text()).toBe("one-a\none-b\n");
    expect(second.stdout.text()).toBe("two-a\n");
  });
});
