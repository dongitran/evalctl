import { describe, expect, it } from "vitest";
import { peekScenarioId, renderTemplateYaml, yamlScalar } from "../src/yaml-text.js";

describe("yamlScalar", () => {
  it.each([
    ["alpha", "alpha"],
    ["alpha-beta_2", "alpha-beta_2"],
    ["Hello world", "Hello world"],
    ["a.b/c", "a.b/c"],
    ["Example Agent", "Example Agent"],
  ])("leaves %j plain", (value, expected) => {
    expect(yamlScalar(value)).toBe(expected);
  });

  it.each([
    ["", '""'],
    [" padded", '" padded"'],
    ["padded ", '"padded "'],
    ["a: b", '"a: b"'],
    ["a # b", '"a # b"'],
    ["{x}", '"{x}"'],
    ["[x]", '"[x]"'],
    ["&anchor", '"&anchor"'],
    ["*alias", '"*alias"'],
    ["!tag", '"!tag"'],
    ["a|b", '"a|b"'],
    ["a>b", '"a>b"'],
    ["it's", `"it's"`],
    ['say "hi"', '"say \\"hi\\""'],
    ["50%", '"50%"'],
    ["a@b", '"a@b"'],
    ["-dash", '"-dash"'],
    ["?q", '"?q"'],
    [",comma", '",comma"'],
    ["`tick", '"`tick"'],
    ["back\\slash", '"back\\\\slash"'],
    ["two\nlines", '"two\\nlines"'],
    ["cr\rhere", '"cr\\rhere"'],
    ["tab\there", '"tab\\there"'],
  ])("quotes %j", (value, expected) => {
    expect(yamlScalar(value)).toBe(expected);
  });

  it.each(["y", "N", "Yes", "NO", "on", "Off", "true", "FALSE", "null", "~", "=", "<<", "..."])("quotes the YAML word %j", (word) => {
    expect(yamlScalar(word)).toBe(`"${word}"`);
  });

  it.each([
    ["a number", "123"],
    ["a signed number", "-1.5"],
    ["a leading-dot number", ".5"],
    ["an infinity", ".inf"],
    ["not-a-number", ".NaN"],
    ["a version-like value that starts with a digit", "1.2.3"],
  ])("quotes %s so it stays a string", (_label, value) => {
    expect(yamlScalar(value)).toBe(`"${value}"`);
  });

  it.each([
    ["DEL", "a\u007fb", '"a\\u007fb"'],
    ["a C1 control", "a\u0085b", '"a\\u0085b"'],
    ["the line separator", "a\u2028b", '"a\\u2028b"'],
    ["the paragraph separator", "a\u2029b", '"a\\u2029b"'],
    ["a byte order mark", "a\ufeffb", '"a\\ufeffb"'],
    ["a C0 control", "a\u0001b", '"a\\u0001b"'],
    ["a NUL", "a\u0000b", '"a\\u0000b"'],
  ])("quotes %s and writes it as an escape, never as the raw character", (_label, value, expected) => {
    const quoted = yamlScalar(value);
    expect(quoted).toBe(expected);
    // eslint-disable-next-line no-control-regex -- the point of the assertion is that no control character survives
    expect(quoted).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]/);
  });

  it("keeps printable non-ASCII text plain", () => {
    expect(yamlScalar("Café Zoë")).toBe("Café Zoë");
  });

  it("round-trips every quoted form through a JSON parser, which a double-quoted YAML scalar is a subset of", () => {
    for (const value of ["", " x ", "a: b", "tab\t", "a\u2028b", "q\"uote", "back\\slash", "nl\n", "\u0085"]) {
      expect(JSON.parse(yamlScalar(value))).toBe(value);
    }
  });
});

describe("peekScenarioId", () => {
  it.each([
    ["id: alpha\ntitle: x\n", "alpha"],
    ['id: "alpha-one"\n', "alpha-one"],
    ["id: 'alpha two'\n", "alpha two"],
    ["id:   alpha   # trailing comment\n", "alpha"],
    ["title: x\nid: beta\n", "beta"],
    ["id: alpha\r\ntitle: x\r\n", "alpha"],
    ["id:\talpha\n", "alpha"],
    ["id: alpha", "alpha"],
  ])("finds the id in %j", (text, expected) => {
    expect(peekScenarioId(text)).toBe(expected);
  });

  it.each([
    [""],
    ["title: x\n"],
    ["  id: indented\n"],
    ["reference:\n  id: nested\n"],
    ["identifier: alpha\n"],
    ["id:\n  child: 1\n"],
    ["id: \"\"\n"],
  ])("finds no id in %j", (text) => {
    expect(peekScenarioId(text)).toBeNull();
  });

  it("takes the first top-level id", () => {
    expect(peekScenarioId("id: first\nid: second\n")).toBe("first");
  });
});

const TEMPLATE = [
  "id: new-qa-scenario",
  "title: New QA scenario",
  "family: qa",
  "opening: Hi Example Agent, what is the rule for this workflow?",
  "scenario: A caller asks one focused question.",
  "",
].join("\n");

describe("renderTemplateYaml", () => {
  it("sets the id and keeps the rest of the template", () => {
    const text = renderTemplateYaml(TEMPLATE, "alpha-one", { defaultTwin: "Example Agent" });
    expect(text).toBe(
      [
        "id: alpha-one",
        "title: New QA scenario",
        "family: qa",
        "opening: Hi Example Agent, what is the rule for this workflow?",
        "scenario: A caller asks one focused question.",
        "",
      ].join("\n"),
    );
  });

  it("sets a title, quoting it when needed", () => {
    expect(renderTemplateYaml(TEMPLATE, "alpha", { defaultTwin: "Example Agent", title: "Rules: part 1" })).toContain('title: "Rules: part 1"');
    expect(renderTemplateYaml(TEMPLATE, "alpha", { defaultTwin: "Example Agent", title: "Plain title" })).toContain("title: Plain title");
  });

  it("quotes an id that would be read as another YAML type", () => {
    expect(renderTemplateYaml(TEMPLATE, "true", { defaultTwin: "Example Agent" }).startsWith('id: "true"\n')).toBe(true);
  });

  it("writes a different twin once, after the title, and greets it", () => {
    const text = renderTemplateYaml(TEMPLATE, "alpha", { defaultTwin: "Example Agent", twin: "Beta Agent" });
    const lines = text.split("\n");
    expect(lines.slice(0, 3)).toEqual(["id: alpha", "title: New QA scenario", "twin: Beta Agent"]);
    expect(text.match(/^twin:/gm)).toHaveLength(1);
    expect(text).toContain("opening: Hi Beta Agent, what is the rule for this workflow?");
  });

  it("writes the twin once even when the template has its own twin line, before or after the title", () => {
    const after = renderTemplateYaml("id: x\ntitle: T\ntwin: Old\n", "alpha", { defaultTwin: "Example Agent", twin: "Beta Agent" });
    expect(after.match(/^twin:/gm)).toHaveLength(1);
    const before = renderTemplateYaml("id: x\ntwin: Old\ntitle: T\n", "alpha", { defaultTwin: "Example Agent", twin: "Beta Agent" });
    expect(before.match(/^twin:/gm)).toHaveLength(1);
    expect(before).toContain("twin: Beta Agent");
  });

  it("inserts the twin after the first line when there is no title line", () => {
    expect(renderTemplateYaml("id: x\nfamily: qa\n", "alpha", { defaultTwin: "Example Agent", twin: "Beta Agent" })).toBe(
      "id: alpha\ntwin: Beta Agent\nfamily: qa\n",
    );
  });

  it("leaves the twin out for the default twin, and drops a template twin line", () => {
    const text = renderTemplateYaml("id: x\ntwin: Example Agent\ntitle: T\n", "alpha", { defaultTwin: "Example Agent", twin: "Example Agent" });
    expect(text).toBe("id: alpha\ntitle: T\n");
  });

  it("does not interpret replacement patterns in a twin name", () => {
    const text = renderTemplateYaml(TEMPLATE, "alpha", { defaultTwin: "Example Agent", twin: "Pa$&ir" });
    expect(text).toContain('opening: "Hi Pa$&ir, what is the rule');
  });

  it("skips the greeting rewrite when no default twin is known", () => {
    const text = renderTemplateYaml(TEMPLATE, "alpha", { defaultTwin: "", twin: "Beta Agent" });
    expect(text).toContain("opening: Hi Example Agent,");
  });

  it("rewrites single-quoted and commented openings, and leaves non-matching openings untouched", () => {
    const single = renderTemplateYaml(
      "id: x\ntitle: T\nopening: 'Hi Example Agent, it''s working.' # note\n",
      "alpha",
      { defaultTwin: "Example Agent", twin: "Beta Agent" },
    );
    expect(single).toContain('opening: "Hi Beta Agent, it\'s working." # note\n');

    const plainWithComment = renderTemplateYaml(
      "id: x\ntitle: T\nopening: Hi Example Agent, hello # trailing\n",
      "alpha",
      { defaultTwin: "Example Agent", twin: "Beta Agent" },
    );
    expect(plainWithComment).toContain("opening: Hi Beta Agent, hello # trailing\n");

    const unmatched = renderTemplateYaml(
      "id: x\ntitle: T\nopening: Good morning, can you help?\n",
      "alpha",
      { defaultTwin: "Example Agent", twin: "Beta Agent" },
    );
    expect(unmatched).toContain("opening: Good morning, can you help?\n");
  });

  it("normalizes line endings and ends with exactly one newline", () => {
    expect(renderTemplateYaml("id: x\r\ntitle: T\r\n", "alpha", { defaultTwin: "Example Agent" })).toBe("id: alpha\ntitle: T\n");
    expect(renderTemplateYaml("id: x\ntitle: T", "alpha", { defaultTwin: "Example Agent" })).toBe("id: alpha\ntitle: T\n");
    expect(renderTemplateYaml("id: x\n\n", "alpha", { defaultTwin: "Example Agent" })).toBe("id: alpha\n\n");
  });

  it("handles +.nan, Unicode non-characters, strict peekScenarioId, document headers and block-scalar titles", () => {
    expect(yamlScalar("+.nan")).toBe('"+.nan"');
    expect(yamlScalar("a\ufffeb")).toBe('"a\\ufffeb"');
    expect(peekScenarioId("\uFEFFid: alpha\n")).toBe("alpha");
    expect(peekScenarioId("id:alpha\n")).toBeNull();
    expect(peekScenarioId("id: alpha#foo\n")).toBe("alpha#foo");

    const withHeader = renderTemplateYaml("---\n# header\nid: x\nfamily: qa\n", "alpha", {
      defaultTwin: "Example Agent",
      twin: "Beta Agent",
    });
    expect(withHeader).toBe("---\n# header\nid: alpha\ntwin: Beta Agent\nfamily: qa\n");

    const withBlockTitle = renderTemplateYaml("id: x\ntitle: |-\n  Line one\n  Line two\nfamily: qa\n", "alpha", {
      defaultTwin: "Example Agent",
      title: "Short Title",
    });
    expect(withBlockTitle).toBe("id: alpha\ntitle: Short Title\nfamily: qa\n");

    const blockTitleWithTwin = renderTemplateYaml("id: x\ntitle: |2-\n  Line one\n  Line two\nfamily: qa\n", "alpha", {
      defaultTwin: "Example Agent",
      twin: "Beta Agent",
    });
    expect(blockTitleWithTwin).toBe("id: alpha\ntwin: Beta Agent\ntitle: |2-\n  Line one\n  Line two\nfamily: qa\n");

    const singleTrailingWs = renderTemplateYaml("id: x\ntitle: T\nopening: 'Hi Example Agent, hi'   \n", "alpha", {
      defaultTwin: "Example Agent",
      twin: "Beta Agent",
    });
    expect(singleTrailingWs).toContain("opening: Hi Beta Agent, hi   \n");
  });
});
