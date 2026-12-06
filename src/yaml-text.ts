// Just enough YAML text handling for scaffolding a scenario file: no parser, so no runtime dependency.
// The server owns validation; this only has to produce a document it will accept.

// Words a YAML reader turns into something else, or refuses: booleans, null, the merge key `<<`, the value marker `=`
// and the document end marker `...`.
const YAML_WORDS: ReadonlySet<string> = new Set(["y", "n", "yes", "no", "on", "off", "true", "false", "null", "~", "=", "<<", "..."]);
const YAML_LEAD = "-?:,[]{}#&*!|>'\"%@`";
const YAML_SPECIAL = [":", "#", "{", "}", "[", "]", "&", "*", "!", "|", ">", "'", '"', "%", "@", "\n", "\r", "\t", "\\"];

// C0 and C1 controls, DEL, the line and paragraph separators, the byte order mark and Unicode non-characters:
// not safe in a plain scalar, and `JSON.stringify` leaves all but the C0 ones as they are, so they are escaped by hand below.
// eslint-disable-next-line no-control-regex -- matching control characters is the whole point
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/;
const NEEDS_ESCAPE = /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g;

function escapeDoubleQuoted(value: string): string {
  return JSON.stringify(value).replace(NEEDS_ESCAPE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** A scalar safe to write after `key: `: plain when that is unambiguous, otherwise double-quoted with escapes. */
export function yamlScalar(value: string): string {
  const first = value.charAt(0);
  const needsQuotes =
    value === "" ||
    value !== value.trim() ||
    YAML_LEAD.includes(first) ||
    YAML_SPECIAL.some((ch) => value.includes(ch)) ||
    UNSAFE_CHARS.test(value) ||
    YAML_WORDS.has(value.toLowerCase()) ||
    /^[+-]?(?:\d|\.\d|\.(?:inf|nan))/i.test(value);
  if (!needsQuotes) {
    return value;
  }
  return escapeDoubleQuoted(value);
}

function replaceGreeting(line: string, defaultTwin: string, targetTwin: string): string {
  const opening = line.slice("opening:".length).trimStart();
  const oldGreeting = `Hi ${defaultTwin},`;
  const greeting = `Hi ${targetTwin},`;
  const quoted = (text: string): string => escapeDoubleQuoted(text).slice(1, -1);
  if (opening.startsWith(`"${quoted(oldGreeting)}`)) {
    return `opening: "${quoted(greeting)}${opening.slice(1 + quoted(oldGreeting).length)}`;
  }
  const singleQuoted = /^'((?:[^']|'')*)'([ \t]*(?:#.*)?)?$/.exec(opening);
  const content = singleQuoted?.[1]?.replaceAll("''", "'");
  if (content?.startsWith(oldGreeting)) {
    return `opening: ${yamlScalar(greeting + content.slice(oldGreeting.length))}${singleQuoted?.[2] ?? ""}`;
  }
  if (opening.startsWith(oldGreeting)) {
    const comment = opening.search(/\s+#/);
    const end = comment === -1 ? opening.length : comment;
    return `opening: ${yamlScalar(greeting + opening.slice(oldGreeting.length, end))}${opening.slice(end)}`;
  }
  return line;
}

// A top-level `id:` line, bare or quoted, optionally followed by a whitespace-prefixed comment. At least one space or tab
// must separate the key from its value, matching YAML mapping syntax so `id:alpha` and `id: alpha#foo` are not misread.
const ID_LINE = /^id:[ \t]+(?:"([^"]+)"|'([^']+)'|([^\s#"']\S*))(?:[ \t]+#.*)?[ \t]*$/m;

/** The scenario id written in a YAML document's first top-level `id:` line, or null. */
export function peekScenarioId(text: string): string | null {
  const match = ID_LINE.exec(text.replace(/^\uFEFF/, ""));
  if (match === null) {
    return null;
  }
  return match[1] ?? match[2] ?? match[3] ?? null;
}

export interface TemplateOptions {
  /** The twin the server's templates are written for; the document leaves its `twin:` key out for it. */
  defaultTwin: string;
  twin?: string | null;
  title?: string | null;
}

/**
 * Fills a server template for a new scenario: sets `id` and, when given, `title` and `twin`.
 * A twin other than the default is written once as a `twin:` line and greeted in the `opening:` line.
 */
export function renderTemplateYaml(template: string, scenarioId: string, options: TemplateOptions): string {
  const { defaultTwin } = options;
  const twin = options.twin !== undefined && options.twin !== null && options.twin !== "" ? options.twin : null;
  const overrideTwin = twin !== null && twin !== defaultTwin ? twin : null;
  const targetTwin = twin ?? defaultTwin;
  const result: string[] = [];
  const twinLine = overrideTwin === null ? null : `twin: ${yamlScalar(overrideTwin)}`;
  let twinWritten = false;
  let idLineIndex = -1;
  let skippingTitleBlock = false;

  const lines = template.split(/\r\n|\n|\r/);
  // The final line break leaves one empty entry behind; the result gets its own single trailing newline below.
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  for (const line of lines) {
    if (skippingTitleBlock) {
      if (line.trim() === "" || /^[ \t]/.test(line)) {
        continue;
      }
      skippingTitleBlock = false;
    }
    if (line.startsWith("id:")) {
      idLineIndex = result.length;
      result.push(`id: ${yamlScalar(scenarioId)}`);
    } else if (line.startsWith("title:")) {
      const rest = line.slice("title:".length).trimStart();
      const isBlockScalar = /^[|>](\d*[+-]?|[+-]?\d*)(?:[ \t]+#.*)?$/.test(rest);
      if (typeof options.title === "string") {
        if (isBlockScalar) {
          skippingTitleBlock = true;
        }
        result.push(`title: ${yamlScalar(options.title)}`);
        if (twinLine !== null && !twinWritten) {
          result.push(twinLine);
          twinWritten = true;
        }
      } else {
        result.push(line);
        // Never insert `twin:` immediately after a block-scalar header; fallback inserts it cleanly after `id:`.
        if (!isBlockScalar && twinLine !== null && !twinWritten) {
          result.push(twinLine);
          twinWritten = true;
        }
      }
    } else if (line.startsWith("twin:")) {
      if (twinLine !== null && !twinWritten) {
        result.push(twinLine);
        twinWritten = true;
      }
    } else if (line.startsWith("opening:") && defaultTwin !== "" && targetTwin !== defaultTwin) {
      result.push(replaceGreeting(line, defaultTwin, targetTwin));
    } else {
      result.push(line);
    }
  }
  if (twinLine !== null && !twinWritten) {
    result.splice(idLineIndex === -1 ? 0 : idLineIndex + 1, 0, twinLine);
  }
  return `${result.join("\n")}\n`;
}
