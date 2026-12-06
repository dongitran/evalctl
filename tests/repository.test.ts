import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { GLOBAL_OPTIONS } from "../src/cli.js";
import { isReservedScenarioId } from "../src/commands/common.js";
import { buildRegistry } from "../src/commands/index.js";
import { ENV_CONFIG, ENV_SERVER, ENV_TOKEN } from "../src/config.js";
import { EXIT_AUTH, EXIT_CONFLICT, EXIT_OK, EXIT_RUN_FAILED, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";
import { ENV_AUTO_UPDATE, ENV_UPDATE_INTERVAL } from "../src/self-update/policy.js";
import { ENV_NPM_REGISTRY } from "../src/self-update/registry.js";
import { ENV_SKILL_SYNC } from "../src/skills/sync.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8");
const manifest = JSON.parse(read("package.json")) as {
  dependencies?: Record<string, string>;
  scripts: Record<string, string>;
};

describe("package.json", () => {
  it("has no runtime dependencies", () => {
    expect(manifest.dependencies ?? {}).toEqual({});
  });

  it("installs the git hooks on a developer's machine, and runs every guard before a release", () => {
    expect(manifest.scripts["prepare"]).toBe("husky");
    const release = manifest.scripts["prepublishOnly"] ?? "";
    for (const step of ["typecheck", "lint", "test:ci", "verify:package", "neutrality -- --history", "neutrality -- --tarball"]) {
      expect(release, step).toContain(step);
    }
  });
});

describe("git hooks", () => {
  it.each([
    ["pre-commit", "check-neutrality.mjs --staged"],
    ["commit-msg", 'check-neutrality.mjs --message-file "$1"'],
    ["pre-push", "check-neutrality.mjs --history"],
  ])("%s runs the neutrality guard", (hook, command) => {
    expect(read(`.husky/${hook}`)).toContain(command);
  });

  it.skipIf(process.platform === "win32")("are executable", () => {
    for (const hook of ["pre-commit", "commit-msg", "pre-push"]) {
      expect(statSync(join(root, ".husky", hook)).mode & 0o111, hook).not.toBe(0);
    }
  });

  it("fall back to the structural rules, loudly, when the private denylist is not on the machine", () => {
    for (const hook of ["pre-commit", "commit-msg", "pre-push"]) {
      const text = read(`.husky/${hook}`);
      expect(text, hook).toContain("--structural-only");
      expect(text, hook).toContain(">&2");
    }
  });

  it("keeps lint-staged in the pre-commit hook", () => {
    expect(read(".husky/pre-commit")).toContain("npx lint-staged");
  });
});

describe(".gitignore", () => {
  const lines = read(".gitignore").split("\n");

  it.each(["node_modules/", "dist/", "coverage/", "*.tgz", ".env", ".evalctl-state.json", "*.local.yaml"])("ignores %s", (entry) => {
    expect(lines).toContain(entry);
  });

  it("keeps the configuration of editors and coding assistants out of the repository", () => {
    for (const entry of [[".cla", "ude/"], ["CLA", "UDE.md"], [".cur", "sor/"], [".co", "dex/"], [".gem", "ini/"], ["AGE", "NTS.md"]]) {
      expect(lines, entry.join("")).toContain(entry.join(""));
    }
  });
});

describe("workflows", () => {
  const names = ["ci", "neutrality", "audit", "codeql"];

  it.each(names)("%s pins every action to a full commit SHA and grants no permission by default", (name) => {
    const text = read(`.github/workflows/${name}.yml`);
    const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((match) => match[1] ?? "");
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) {
      expect(action, action).toMatch(/@[0-9a-f]{40}$/);
    }
    expect(text).toMatch(/^permissions: \{\}$/m);
    expect(text).toContain("persist-credentials: false");
  });

  it("installs dependencies without running their scripts, in every workflow that installs", () => {
    for (const name of names) {
      const installs = [...read(`.github/workflows/${name}.yml`).matchAll(/npm (?:ci|install)[^\n]*/g)].map((match) => match[0]);
      for (const install of installs) {
        expect(install, `${name}: ${install}`).toContain("--ignore-scripts");
      }
    }
  });

  it("reads the whole history for the neutrality guard", () => {
    for (const name of ["ci", "neutrality"]) {
      const text = read(`.github/workflows/${name}.yml`);
      expect(text, name).toContain("fetch-depth: 0");
      expect(text, name).toContain("--history");
    }
  });

  it("checks the tarball and runs the tests on Windows too", () => {
    const ci = read(".github/workflows/ci.yml");
    expect(ci).toContain("--tarball");
    expect(ci).toContain("windows-latest");
  });

  it("never prints the private denylist: it is only read from the secret, into one step's environment", () => {
    for (const name of names) {
      const text = read(`.github/workflows/${name}.yml`);
      for (const line of text.split("\n").filter((candidate) => candidate.includes("NEUTRALITY_DENYLIST"))) {
        expect(line, `${name}: ${line}`).toMatch(/^\s*(NEUTRALITY_DENYLIST: \$\{\{ secrets\.NEUTRALITY_DENYLIST \}\}|if \[\[ -n "\$NEUTRALITY_DENYLIST" \]\]; then|echo "::error::The required NEUTRALITY_DENYLIST secret is missing on main\.")$/);
      }
    }
  });
});

describe("documentation", () => {
  it("explains which words are the server's own vocabulary and which are forbidden", () => {
    const text = read("CONTRIBUTING.md");
    for (const word of ["twin", "lane", "voice", "text", "hub", "scenario", "screen"]) {
      expect(text, word).toContain(`\`${word}\``);
    }
    expect(text).toContain("Wire vocabulary and neutrality");
    expect(text).toContain("never the matched text");
  });

  it("documents the token, auto-update, and skill-sync rules where a security reader looks", () => {
    const text = read("SECURITY.md");
    expect(text).toContain("EVALCTL_TOKEN");
    expect(text).toContain("bound to the server origin");
    expect(text).toContain("EVALCTL_AUTO_UPDATE");
    expect(text).toContain("--ignore-scripts");
    expect(text).toContain(ENV_SKILL_SYNC);
    expect(text).toContain("bin/postinstall.mjs");
  });
});

describe("agent skill", () => {
  const skill = read("skills/evalctl/SKILL.md");

  it("declares valid Agent Skills YAML frontmatter with a concise trigger description", () => {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(skill);
    expect(match).not.toBeNull();
    const frontmatter = match?.[1] ?? "";
    expect(frontmatter.length).toBeLessThanOrEqual(1024);

    const fields = new Map<string, string>();
    for (const rawLine of frontmatter.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line === "") {
        continue;
      }
      const sep = line.indexOf(":");
      expect(sep, line).toBeGreaterThan(0);
      fields.set(line.slice(0, sep).trim(), line.slice(sep + 1).trim());
    }
    expect([...fields.keys()].sort()).toEqual(["description", "name"]);
    expect(fields.get("name")).toBe("evalctl");

    const rawDesc = fields.get("description") ?? "";
    const quoted = (rawDesc.startsWith('"') && rawDesc.endsWith('"')) || (rawDesc.startsWith("'") && rawDesc.endsWith("'"));
    if (!quoted) {
      expect(rawDesc).not.toContain(": ");
    }
    const description = quoted ? rawDesc.slice(1, -1) : rawDesc;
    expect(description.startsWith("Use when ")).toBe(true);
    expect(description.length).toBeLessThanOrEqual(500);
  });

  it("covers every registered CLI command and subcommand without prefix or prose false positives", () => {
    for (const command of buildRegistry()) {
      if (command.subcommands === undefined) {
        expect(skill, command.name).toMatch(new RegExp(`(?:\\bevalctl |\\\`)\\b${command.name}(?:\\s|\\\`)`));
      } else {
        for (const sub of command.subcommands) {
          expect(skill, `${command.name} ${sub.name}`).toMatch(
            new RegExp(`(?:\\bevalctl |\\\`)\\b${command.name}\\s+${sub.name}(?:\\s|\\\`)`),
          );
        }
      }
    }
  });

  it("documents every global option, environment variable, exit code, and reserved scenario ID", () => {
    for (const opt of Object.keys(GLOBAL_OPTIONS)) {
      expect(skill, `--${opt}`).toContain(`--${opt}`);
    }
    for (const envVar of [
      ENV_SERVER,
      ENV_TOKEN,
      ENV_CONFIG,
      "EVALCTL_DEBUG",
      ENV_AUTO_UPDATE,
      ENV_UPDATE_INTERVAL,
      ENV_NPM_REGISTRY,
      ENV_SKILL_SYNC,
    ]) {
      expect(skill, envVar).toContain(envVar);
    }
    for (const code of [EXIT_OK, EXIT_RUNTIME, EXIT_VALIDATION, EXIT_AUTH, EXIT_CONFLICT, EXIT_RUN_FAILED]) {
      expect(skill, `exit ${code}`).toContain(`| \`${code}\` |`);
    }
    for (const word of ["all", "concurrent", "meta", "export", "validate"]) {
      expect(isReservedScenarioId(word), word).toBe(true);
      expect(skill, `reserved ${word}`).toContain(`\`${word}\``);
    }
  });

  it("documents confirmation (--yes) and warning acknowledgement (--ack) commands from the registry", () => {
    const yesCommands: string[] = [];
    const ackCommands: string[] = [];
    for (const command of buildRegistry()) {
      const specs = command.subcommands
        ? command.subcommands.map((sub) => ({ label: `${command.name} ${sub.name}`, options: sub.options }))
        : [{ label: command.name, options: command.options }];
      for (const spec of specs) {
        if (spec.options?.["yes"]) {
          yesCommands.push(spec.label);
        }
        if (spec.options?.["ack"]) {
          ackCommands.push(spec.label);
        }
      }
    }
    const rulesMatch = /^## Core Operating Rules\r?\n([\s\S]*?)(?=\r?\n## )/m.exec(skill);
    expect(rulesMatch).not.toBeNull();
    const rulesSection = rulesMatch?.[1] ?? "";
    for (const label of yesCommands) {
      expect(rulesSection, `--yes command ${label}`).toContain(`\`${label}\``);
    }
    const ackMatch = /^### [^\r\n]*`--ack`[^\r\n]*\r?\n([\s\S]*?)(?=\r?\n### |\r?\n## )/m.exec(skill);
    expect(ackMatch).not.toBeNull();
    const ackSection = ackMatch?.[1] ?? "";
    for (const label of ackCommands) {
      expect(ackSection, `--ack command ${label}`).toContain(`\`${label}\``);
    }
  });

  it("is linked from README.md with the install command", () => {
    const readme = read("README.md");
    expect(readme).toContain("skills/evalctl/SKILL.md");
    expect(readme).toContain("npx skills add dongitran/evalctl");
  });
});
