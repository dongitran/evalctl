// A small line-based unified diff, so `diff --local` needs no external tool and prints the same shape on every platform.

type Tag = "equal" | "delete" | "insert";

interface Op {
  tag: Tag;
  line: string;
}

// The LCS table costs rows x columns cells; beyond this the changed region is reported as one replacement.
const MAX_TABLE_CELLS = 4_000_000;

/** Splits text into lines that keep their own line break, so a missing final newline stays visible. */
export function splitLinesKeepEnds(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function diffOps(from: readonly string[], to: readonly string[]): Op[] {
  let start = 0;
  while (start < from.length && start < to.length && from[start] === to[start]) {
    start += 1;
  }
  let endFrom = from.length;
  let endTo = to.length;
  while (endFrom > start && endTo > start && from[endFrom - 1] === to[endTo - 1]) {
    endFrom -= 1;
    endTo -= 1;
  }
  const ops: Op[] = from.slice(0, start).map((line) => ({ tag: "equal", line }));
  const a = from.slice(start, endFrom);
  const b = to.slice(start, endTo);
  const cols = b.length + 1;

  if ((a.length + 1) * cols > MAX_TABLE_CELLS) {
    ops.push(...a.map((line): Op => ({ tag: "delete", line })), ...b.map((line): Op => ({ tag: "insert", line })));
  } else {
    // table[i * cols + j] is the length of the longest common subsequence of a[i..] and b[j..].
    const table = new Uint32Array((a.length + 1) * cols);
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) {
        table[i * cols + j] =
          a[i] === b[j]
            ? (table[(i + 1) * cols + j + 1] ?? 0) + 1
            : Math.max(table[(i + 1) * cols + j] ?? 0, table[i * cols + j + 1] ?? 0);
      }
    }
    let i = 0;
    let j = 0;
    while (i < a.length && j < b.length) {
      const lineA = a[i] ?? "";
      if (lineA === b[j]) {
        ops.push({ tag: "equal", line: lineA });
        i += 1;
        j += 1;
      } else if ((table[(i + 1) * cols + j] ?? 0) >= (table[i * cols + j + 1] ?? 0)) {
        ops.push({ tag: "delete", line: lineA });
        i += 1;
      } else {
        ops.push({ tag: "insert", line: b[j] ?? "" });
        j += 1;
      }
    }
    for (const line of a.slice(i)) {
      ops.push({ tag: "delete", line });
    }
    for (const line of b.slice(j)) {
      ops.push({ tag: "insert", line });
    }
  }
  ops.push(...from.slice(endFrom).map((line): Op => ({ tag: "equal", line })));
  return ops;
}

function formatRange(start: number, length: number): string {
  const beginning = start + 1;
  if (length === 1) {
    return String(beginning);
  }
  return length === 0 ? `${beginning - 1},0` : `${beginning},${length}`;
}

function renderLine(prefix: string, line: string): string {
  return line.endsWith("\n") ? `${prefix}${line}` : `${prefix}${line}\n\\ No newline at end of file\n`;
}

/**
 * Unified diff of two line lists (each line with its own line break, see `splitLinesKeepEnds`),
 * `context` unchanged lines around each change. Returns "" when the two are identical.
 */
export function unifiedDiff(
  fromLines: readonly string[],
  toLines: readonly string[],
  fromLabel: string,
  toLabel: string,
  context = 3,
): string {
  const ops = diffOps(fromLines, toLines);
  const changed: number[] = [];
  ops.forEach((op, index) => {
    if (op.tag !== "equal") {
      changed.push(index);
    }
  });
  const first = changed[0];
  if (first === undefined) {
    return "";
  }

  const groups: Array<[number, number]> = [];
  let groupStart = first;
  let groupEnd = first;
  for (const index of changed.slice(1)) {
    if (index - groupEnd - 1 > 2 * context) {
      groups.push([groupStart, groupEnd]);
      groupStart = index;
    }
    groupEnd = index;
  }
  groups.push([groupStart, groupEnd]);

  let text = `--- ${fromLabel}\n+++ ${toLabel}\n`;
  let cursor = 0;
  let fromLine = 0;
  let toLine = 0;
  for (const [firstChange, lastChange] of groups) {
    const begin = Math.max(0, firstChange - context);
    const end = Math.min(ops.length, lastChange + context + 1);
    while (cursor < begin) {
      const op = ops[cursor];
      if (op !== undefined) {
        fromLine += op.tag === "insert" ? 0 : 1;
        toLine += op.tag === "delete" ? 0 : 1;
      }
      cursor += 1;
    }
    const slice = ops.slice(begin, end);
    const fromLength = slice.filter((op) => op.tag !== "insert").length;
    const toLength = slice.filter((op) => op.tag !== "delete").length;
    text += `@@ -${formatRange(fromLine, fromLength)} +${formatRange(toLine, toLength)} @@\n`;
    for (const op of slice) {
      text += renderLine(op.tag === "equal" ? " " : op.tag === "delete" ? "-" : "+", op.line);
    }
  }
  return text;
}
