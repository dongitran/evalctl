import { describe, expect, it } from "vitest";
import { splitLinesKeepEnds, unifiedDiff } from "../src/diff.js";

const lines = (text: string): string[] => splitLinesKeepEnds(text);
const diff = (from: string, to: string, context?: number): string => unifiedDiff(lines(from), lines(to), "a.yaml", "b.yaml", context);

describe("splitLinesKeepEnds", () => {
  it("keeps each line break and a final line without one", () => {
    expect(splitLinesKeepEnds("a\nb\n")).toEqual(["a\n", "b\n"]);
    expect(splitLinesKeepEnds("a\nb")).toEqual(["a\n", "b"]);
    expect(splitLinesKeepEnds("\n\n")).toEqual(["\n", "\n"]);
    expect(splitLinesKeepEnds("")).toEqual([]);
  });
});

describe("unifiedDiff", () => {
  it("is empty for identical text", () => {
    expect(diff("a\nb\n", "a\nb\n")).toBe("");
    expect(diff("", "")).toBe("");
  });

  it("shows a changed line with context and difflib-style headers", () => {
    const from = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
    const to = "one\ntwo\nthree\nFOUR\nfive\nsix\nseven\n";
    expect(diff(from, to)).toBe(
      ["--- a.yaml", "+++ b.yaml", "@@ -1,7 +1,7 @@", " one", " two", " three", "-four", "+FOUR", " five", " six", " seven", ""].join("\n"),
    );
  });

  it("limits context to the requested number of lines", () => {
    const from = "1\n2\n3\n4\n5\n6\n7\n8\n9\n";
    const to = "1\n2\n3\n4\nFIVE\n6\n7\n8\n9\n";
    expect(diff(from, to, 1)).toBe(["--- a.yaml", "+++ b.yaml", "@@ -4,3 +4,3 @@", " 4", "-5", "+FIVE", " 6", ""].join("\n"));
    expect(diff(from, to, 0)).toBe(["--- a.yaml", "+++ b.yaml", "@@ -5 +5 @@", "-5", "+FIVE", ""].join("\n"));
  });

  it("describes pure additions and deletions with the right ranges", () => {
    expect(diff("a\n", "a\nb\nc\n", 0)).toBe(["--- a.yaml", "+++ b.yaml", "@@ -1,0 +2,2 @@", "+b", "+c", ""].join("\n"));
    expect(diff("a\nb\nc\n", "a\n", 0)).toBe(["--- a.yaml", "+++ b.yaml", "@@ -2,2 +1,0 @@", "-b", "-c", ""].join("\n"));
    expect(diff("", "a\n")).toBe(["--- a.yaml", "+++ b.yaml", "@@ -0,0 +1 @@", "+a", ""].join("\n"));
    expect(diff("a\n", "")).toBe(["--- a.yaml", "+++ b.yaml", "@@ -1 +0,0 @@", "-a", ""].join("\n"));
  });

  it("splits distant changes into separate hunks and merges near ones", () => {
    const base = Array.from({ length: 30 }, (_, i) => `line ${i + 1}\n`).join("");
    const far = base.replace("line 3\n", "LINE 3\n").replace("line 28\n", "LINE 28\n");
    expect(diff(base, far).match(/^@@/gm)).toHaveLength(2);
    const near = base.replace("line 3\n", "LINE 3\n").replace("line 8\n", "LINE 8\n");
    expect(diff(base, near).match(/^@@/gm)).toHaveLength(1);
  });

  it("marks a missing newline at the end of a file", () => {
    expect(diff("a\nb", "a\nb\n")).toBe(
      ["--- a.yaml", "+++ b.yaml", "@@ -1,2 +1,2 @@", " a", "-b", "\\ No newline at end of file", "+b", ""].join("\n"),
    );
  });

  it("finds the shortest edit when lines move around", () => {
    const text = diff("a\nb\nc\nd\n", "a\nc\nd\ne\n");
    const removed = text.split("\n").filter((line) => line.startsWith("-") && !line.startsWith("---"));
    const added = text.split("\n").filter((line) => line.startsWith("+") && !line.startsWith("+++"));
    expect(removed).toEqual(["-b"]);
    expect(added).toEqual(["+e"]);
  });

  it("rebuilds the target when its hunks are applied to the source", () => {
    const from = Array.from({ length: 40 }, (_, i) => `row ${i}\n`);
    const to = [...from.slice(0, 5), "inserted\n", ...from.slice(5, 20), ...from.slice(22), "tail\n"];
    const text = unifiedDiff(from, to, "a", "b");
    const rebuilt: string[] = [];
    let cursor = 0;
    const body = text.split("\n").slice(2);
    for (const line of body) {
      const header = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@$/.exec(line);
      if (header !== null) {
        const start = Math.max(0, Number(header[1]) - 1);
        rebuilt.push(...from.slice(cursor, start));
        cursor = start;
      } else if (line.startsWith(" ")) {
        rebuilt.push(`${line.slice(1)}\n`);
        cursor += 1;
      } else if (line.startsWith("-")) {
        cursor += 1;
      } else if (line.startsWith("+")) {
        rebuilt.push(`${line.slice(1)}\n`);
      }
    }
    rebuilt.push(...from.slice(cursor));
    expect(rebuilt).toEqual(to);
  });

  it("falls back to a whole replacement for inputs too large to table", () => {
    const from = Array.from({ length: 2200 }, (_, i) => `a${i}\n`);
    const to = Array.from({ length: 2200 }, (_, i) => `b${i}\n`);
    const text = unifiedDiff(from, to, "a", "b", 0);
    expect(text.split("\n").filter((line) => line.startsWith("-a"))).toHaveLength(2200);
    expect(text.split("\n").filter((line) => line.startsWith("+b"))).toHaveLength(2200);
  });
});
