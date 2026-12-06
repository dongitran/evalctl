// Just enough YAML text handling for scaffolding a scenario file: no parser, so no runtime dependency.
// The server owns validation; this only has to produce a document it will accept.

// Words a YAML reader turns into something else, or refuses: booleans, null, the merge key `<<`, the value marker `=`
// and the document end marker `...`.
const YAML_WORDS: ReadonlySet<string> = new Set(["y", "n", "yes", "no", "on", "off", "true", "false", "null", "~", "=", "<<", "..."]);
const YAML_LEAD = "-?:,[]{}#&*!|>'\"%@`";
const YAML_SPECIAL = [":", "#", "{", "}", "[", "]", "&", "*", "!", "|", ">", "'", '"', "%", "@", "\n", "\r", "\t", "\\"];

// C0 and C1 controls, DEL, the line and paragraph separators and the byte order mark: not safe in a plain scalar,
// and `JSON.stringify` leaves all but the C0 ones as they are, so they are escaped by hand below.
// eslint-disable-next-line no-control-regex -- matching control characters is the whole point
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]/;
const NEEDS_ESCAPE = /[\u007f-\u009f\u2028\u2029\ufeff]/g;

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
    /^(?:[+-]?(?:\d|\.\d|\.inf)|\.nan)/i.test(value);
  if (!needsQuotes) {
    return value;
  }
  return JSON.stringify(value).replace(NEEDS_ESCAPE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function replaceGreeting(line: string, defaultTwin: string, targetTwin: string): string {
  const opening = line.slice("opening:".length).trimStart();
  const oldGreeting = `Hi ${defaultTwin},`;
  const greeting = `Hi ${targetTwin},`;
  const quoted = (text: string): string => JSON.stringify(text).slice(1, -1);
  if (opening.startsWith(`"${quoted(oldGreeting)}`)) {
    return `opening: "${quoted(greeting)}${opening.slice(1 + quoted(oldGreeting).length)}`;
  }
  const singleQuoted = /^'((?:[^']|'')*)'(\s+#.*)?$/.exec(opening);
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

// A top-level `id:` line, bare or quoted, optionally followed by a comment. Only spaces and tabs may separate
// the key from its value, so an `id:` with a nested mapping below it is not mistaken for the next line's key.
const ID_LINE = /^id:[ \t]*(?:"([^"]+)"|'([^']+)'|([^\s#"'][^\s#]*))[ \t]*(?:#.*)?$/m;

/** The scenario id written in a YAML document's first top-level `id:` line, or null. */
export function peekScenarioId(text: string): string | null {
  const match = ID_LINE.exec(text);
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

  const lines = template.split(/\r\n|\n|\r/);
  // The final line break leaves one empty entry behind; the result gets its own single trailing newline below.
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  for (const line of lines) {
    if (line.startsWith("id:")) {
      result.push(`id: ${yamlScalar(scenarioId)}`);
    } else if (line.startsWith("title:")) {
      result.push(typeof options.title === "string" ? `title: ${yamlScalar(options.title)}` : line);
      if (twinLine !== null && !twinWritten) {
        result.push(twinLine);
        twinWritten = true;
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
    result.splice(1, 0, twinLine);
  }
  return `${result.join("\n")}\n`;
}
