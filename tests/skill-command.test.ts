import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli, type RunOverrides } from "../src/cli.js";
import type { SkillSyncRuntime } from "../src/skills/postinstall.js";
import {
  readSkillSyncState,
  resolveSkillSyncStatePath,
  SKILL_DIR_NAME,
  SKILL_FILENAME,
  syncGlobalSkills,
} from "../src/skills/sync.js";
import { CaptureStream } from "./helpers/run-cli.js";

const SAMPLE_SKILL = [
  "---",
  "name: evalctl",
  "description: Bundled evalctl skill for CLI tests.",
  "---",
  "",
  "# evalctl",
  "",
  "Use `evalctl doctor --json` first.",
  "",
].join("\n");

const SAMPLE_SKILL_SHA = createHash("sha256").update(Buffer.from(SAMPLE_SKILL, "utf8")).digest("hex");

function makePackageDir(root: string, content: string | null = SAMPLE_SKILL): string {
  const pkgDir = join(root, "pkg");
  mkdirSync(pkgDir, { recursive: true });
  if (content !== null) {
    const skillDir = join(pkgDir, "skills", SKILL_DIR_NAME);
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, SKILL_FILENAME), content, "utf8");
  }
  return pkgDir;
}

async function runSkillCli(
  argv: readonly string[],
  overrides: Omit<RunOverrides, "stdout" | "stderr"> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdout = new CaptureStream();
  const stderr = new CaptureStream();
  const code = await runCli(argv, {
    stdout,
    stderr,
    env: {},
    platform: process.platform,
    ...overrides,
  });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

let tempDir: string;
let homeDir: string;
let stateDir: string;
let pkgDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), "evalctl-skill-cmd-"));
  homeDir = join(tempDir, "home");
  stateDir = join(tempDir, "state");
  mkdirSync(homeDir, { recursive: true });
  pkgDir = makePackageDir(tempDir);
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function baseSkillOverrides(extra: Partial<SkillSyncRuntime> = {}): Partial<SkillSyncRuntime> {
  return {
    homeDirectory: homeDir,
    stateDir,
    packageDirectory: pkgDir,
    currentVersion: "0.1.8",
    now: () => new Date("2026-12-06T14:00:00Z"),
    ...extra,
  };
}

describe("evalctl skill sync", () => {
  it("syncs into existing global agent dirs without creating missing ones, and updates state cache", async () => {
    mkdirSync(join(homeDir, ".agents"), { recursive: true });
    mkdirSync(join(homeDir, ".cline"), { recursive: true });

    const res = await runSkillCli(["skill", "sync"], {
      skillSync: baseSkillOverrides(),
    });

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.stdout).toContain("created:");
    expect(res.stdout).toContain("Synced skill (0.1.8): 2 created.");
    expect(readFileSync(join(homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL);
    expect(readFileSync(join(homeDir, ".cline", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL);
    expect(existsSync(join(homeDir, ".roo"))).toBe(false);
    expect(readSkillSyncState(resolveSkillSyncStatePath(stateDir))).toEqual({
      version: 1,
      packageVersion: "0.1.8",
      sha256: SAMPLE_SKILL_SHA,
      syncedAt: "2026-12-06T14:00:00Z",
    });
  });

  it("supports --dry-run in JSON and plain text without modifying disk or writing state cache", async () => {
    mkdirSync(join(homeDir, ".agents"), { recursive: true });
    const clineSkillDir = join(homeDir, ".cline", "skills", SKILL_DIR_NAME);
    mkdirSync(clineSkillDir, { recursive: true });
    writeFileSync(join(clineSkillDir, SKILL_FILENAME), "stale content\n", "utf8");

    const jsonRes = await runSkillCli(["skill", "sync", "--dry-run", "--json"], {
      skillSync: baseSkillOverrides(),
    });

    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe("");
    const parsed = JSON.parse(jsonRes.stdout) as {
      ok: boolean;
      version: string;
      sha256: string;
      dry_run: boolean;
      summary: Record<string, number>;
      results: Array<{ skills_dir: string; agents: string[]; path: string; status: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.version).toBe("0.1.8");
    expect(parsed.sha256).toBe(SAMPLE_SKILL_SHA);
    expect(parsed.dry_run).toBe(true);
    expect(parsed.summary).toEqual({
      created: 0,
      updated: 0,
      unchanged: 0,
      would_create: 1,
      would_update: 1,
      skipped: 0,
      errors: 0,
    });
    expect(parsed.results.map((r) => r.status).sort()).toEqual(["would_create", "would_update"]);
    expect(existsSync(join(homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME))).toBe(false);
    expect(readFileSync(join(clineSkillDir, SKILL_FILENAME), "utf8")).toBe("stale content\n");
    expect(existsSync(resolveSkillSyncStatePath(stateDir))).toBe(false);

    const textRes = await runSkillCli(["skill", "sync", "--dry-run"], {
      skillSync: baseSkillOverrides(),
    });
    expect(textRes.code).toBe(0);
    expect(textRes.stderr).toBe("");
    expect(textRes.stdout).toContain("would_create:");
    expect(textRes.stdout).toContain("would_update:");
    expect(textRes.stdout).toContain("Dry run summary (0.1.8): 1 would create, 1 would update.");
  });

  it("emits structured snake_case JSON, reports unchanged on second sync, and updates state", async () => {
    mkdirSync(join(homeDir, ".continue"), { recursive: true });

    const first = await runSkillCli(["skill", "sync", "--json"], {
      skillSync: baseSkillOverrides(),
    });
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    const firstJson = JSON.parse(first.stdout) as {
      ok: boolean;
      version: string;
      source_path: string;
      sha256: string;
      dry_run: boolean;
      summary: Record<string, number>;
      results: Array<{ skills_dir: string; agents: string[]; path: string; status: string }>;
    };
    expect(firstJson).toMatchObject({
      ok: true,
      version: "0.1.8",
      source_path: join(pkgDir, "skills", SKILL_DIR_NAME, SKILL_FILENAME),
      sha256: SAMPLE_SKILL_SHA,
      dry_run: false,
      summary: {
        created: 1,
        updated: 0,
        unchanged: 0,
        would_create: 0,
        would_update: 0,
        skipped: 0,
        errors: 0,
      },
    });
    expect(firstJson.results).toHaveLength(1);
    expect(firstJson.results[0]).toMatchObject({
      agents: ["continue"],
      status: "created",
    });
    expect(firstJson.results[0]?.skills_dir).toBeTruthy();
    expect(firstJson.results[0]?.path).toContain(SKILL_FILENAME);
    expect(readSkillSyncState(resolveSkillSyncStatePath(stateDir))?.sha256).toBe(SAMPLE_SKILL_SHA);

    const second = await runSkillCli(["skill", "sync", "--json"], {
      skillSync: baseSkillOverrides(),
    });
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({
      ok: true,
      summary: { created: 0, updated: 0, unchanged: 1, errors: 0 },
    });
  });

  it("supports repeatable --dir PATH while skipping global auto-detection and not mutating global cache", async () => {
    mkdirSync(join(homeDir, ".agents"), { recursive: true });
    const dirA = join(tempDir, "custom-a");
    const dirB = join(tempDir, "custom-b");
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const res = await runSkillCli(["skill", "sync", "--dir", dirA, "--dir", dirB, "--json"], {
      skillSync: baseSkillOverrides(),
    });

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      summary: Record<string, number>;
      results: Array<{ agents: string[]; status: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.summary["created"]).toBe(2);
    expect(parsed.results.every((r) => r.agents.includes("explicit"))).toBe(true);
    expect(readFileSync(join(dirA, SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL);
    expect(readFileSync(join(dirB, SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL);
    expect(existsSync(join(homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME))).toBe(false);
    expect(existsSync(resolveSkillSyncStatePath(stateDir))).toBe(false);
  });

  it("resolves relative --dir paths against ctx.io.cwd rather than process.cwd()", async () => {
    const customCwd = join(tempDir, "custom-cwd");
    const relA = join(customCwd, "rel-skills");
    const relNestedParent = join(customCwd, "nested");
    mkdirSync(relA, { recursive: true });
    mkdirSync(relNestedParent, { recursive: true });

    const res = await runSkillCli(["skill", "sync", "--dir", "./rel-skills", "--dir", "nested/skills", "--json"], {
      cwd: customCwd,
      skillSync: baseSkillOverrides(),
    });

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    const parsed = JSON.parse(res.stdout) as {
      ok: boolean;
      summary: Record<string, number>;
      results: Array<{ status: string }>;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.summary["created"]).toBe(2);
    expect(readFileSync(join(relA, SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL);
    expect(readFileSync(join(relNestedParent, "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL);
    expect(existsSync(join(process.cwd(), "rel-skills"))).toBe(false);
  });

  it("resolves Windows drive-less rooted --dir paths against ctx.io.cwd drive while preserving drive-qualified and UNC paths", async () => {
    let capturedExplicitDirs: readonly string[] | undefined;
    const res = await runSkillCli(
      [
        "skill",
        "sync",
        "--dir",
        "\\skills",
        "--dir",
        "/alt-skills",
        "--dir",
        "C:\\other\\skills",
        "--dir",
        "\\\\srv\\share\\skills",
        "--json",
      ],
      {
        platform: "win32",
        cwd: "D:\\workspace\\repo",
        skillSync: baseSkillOverrides({
          syncImpl: (opts) => {
            capturedExplicitDirs = opts.explicitDirs;
            return {
              ok: true,
              version: opts.version,
              sourcePath: "D:\\pkg\\skills\\evalctl\\SKILL.md",
              sha256: SAMPLE_SKILL_SHA,
              dryRun: opts.dryRun === true,
              results: [],
            };
          },
        }),
      },
    );

    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(capturedExplicitDirs).toEqual([
      "D:\\skills",
      "D:\\alt-skills",
      "C:\\other\\skills",
      "\\\\srv\\share\\skills",
    ]);
  });

  it("still runs manual skill sync (default and --dir) when EVALCTL_SKILL_SYNC=off and CI=1 are set", async () => {
    mkdirSync(join(homeDir, ".agents"), { recursive: true });
    const explicitDir = join(tempDir, "manual-ci-explicit");
    mkdirSync(explicitDir, { recursive: true });
    const env = { EVALCTL_SKILL_SYNC: "off", CI: "1", NODE_ENV: "test", VITEST: "1" };

    const defaultRes = await runSkillCli(["skill", "sync"], {
      env,
      skillSync: baseSkillOverrides(),
    });
    expect(defaultRes.code).toBe(0);
    expect(defaultRes.stderr).toBe("");
    expect(defaultRes.stdout).toContain("Synced skill (0.1.8): 1 created.");
    expect(readFileSync(join(homeDir, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL);

    const dirRes = await runSkillCli(["skill", "sync", "--dir", explicitDir], {
      env,
      skillSync: baseSkillOverrides(),
    });
    expect(dirRes.code).toBe(0);
    expect(dirRes.stderr).toBe("");
    expect(dirRes.stdout).toContain("Synced skill (0.1.8): 1 created.");
    expect(readFileSync(join(explicitDir, SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL);
  });

  it("rejects invalid --dir values with exit 2 in plain and --json modes", async () => {
    const badDirs = ["", "   ", "../escape", "sub/../escape", "bad\npath", "bad\u0000path"];
    for (const bad of badDirs) {
      const plain = await runSkillCli(["skill", "sync", "--dir", bad], {
        skillSync: baseSkillOverrides(),
      });
      expect(plain.code).toBe(2);
      expect(plain.stdout).toBe("");
      expect(plain.stderr).toContain("Invalid --dir path:");

      const jsonRes = await runSkillCli(["skill", "sync", "--dir", bad, "--json"], {
        skillSync: baseSkillOverrides(),
      });
      expect(jsonRes.code).toBe(2);
      expect(jsonRes.stderr).toBe("");
      expect(JSON.parse(jsonRes.stdout)).toMatchObject({
        ok: false,
        error: "cli_error",
        exit_code: 2,
      });
    }
  });

  it("exits 1 when bundled SKILL.md is missing or corrupt, or when an explicit target fails", async () => {
    const missingPkg = makePackageDir(join(tempDir, "missing"), null);
    const plainMissing = await runSkillCli(["skill", "sync"], {
      skillSync: baseSkillOverrides({ packageDirectory: missingPkg }),
    });
    expect(plainMissing.code).toBe(1);
    expect(plainMissing.stderr).toContain("Skill sync failed:");

    const jsonMissing = await runSkillCli(["skill", "sync", "--json"], {
      skillSync: baseSkillOverrides({ packageDirectory: missingPkg }),
    });
    expect(jsonMissing.code).toBe(1);
    expect(jsonMissing.stderr).toBe("");
    expect(JSON.parse(jsonMissing.stdout)).toMatchObject({
      ok: false,
      results: [],
    });
    expect((JSON.parse(jsonMissing.stdout) as { skipped_reason?: string }).skipped_reason).toContain("SKILL.md");

    const corruptPkg = makePackageDir(join(tempDir, "corrupt"), "# missing frontmatter\n");
    const jsonCorrupt = await runSkillCli(["skill", "sync", "--json"], {
      skillSync: baseSkillOverrides({ packageDirectory: corruptPkg }),
    });
    expect(jsonCorrupt.code).toBe(1);
    expect(JSON.parse(jsonCorrupt.stdout)).toMatchObject({ ok: false });

    // Explicit dir whose parent does not exist causes a target-level error -> exit 1.
    const missingParentDir = join(tempDir, "no-such-parent", "skills");
    const targetErr = await runSkillCli(["skill", "sync", "--dir", missingParentDir, "--json"], {
      skillSync: baseSkillOverrides(),
    });
    expect(targetErr.code).toBe(1);
    expect(targetErr.stderr).toBe("");
    const errJson = JSON.parse(targetErr.stdout) as {
      ok: boolean;
      summary: { errors: number };
      results: Array<{ status: string; reason?: string }>;
    };
    expect(errJson.ok).toBe(false);
    expect(errJson.summary.errors).toBe(1);
    expect(errJson.results[0]?.status).toBe("error");
    expect(errJson.results[0]?.reason).toContain("parent directory does not exist");

    // Plain summary uses singular "1 error" and plural "2 errors".
    const singleErrPlain = await runSkillCli(["skill", "sync", "--dir", missingParentDir], {
      skillSync: baseSkillOverrides(),
    });
    expect(singleErrPlain.code).toBe(1);
    expect(singleErrPlain.stderr).toBe("");
    expect(singleErrPlain.stdout).toContain("Synced skill (0.1.8): 1 error.");
    expect(singleErrPlain.stdout).not.toContain("1 errors");

    const secondMissingParentDir = join(tempDir, "no-such-parent-two", "skills");
    const multiErrPlain = await runSkillCli(
      ["skill", "sync", "--dir", missingParentDir, "--dir", secondMissingParentDir],
      { skillSync: baseSkillOverrides() },
    );
    expect(multiErrPlain.code).toBe(1);
    expect(multiErrPlain.stderr).toBe("");
    expect(multiErrPlain.stdout).toContain("Synced skill (0.1.8): 2 errors.");
  });

  it("exits 0 with clear guidance when no global agent directories are detected", async () => {
    const plain = await runSkillCli(["skill", "sync"], {
      skillSync: baseSkillOverrides(),
    });
    expect(plain.code).toBe(0);
    expect(plain.stderr).toBe("");
    expect(plain.stdout).toContain("No existing global agent directories detected.");
    expect(plain.stdout).toContain("--dir PATH");

    const jsonRes = await runSkillCli(["skill", "sync", "--json"], {
      skillSync: baseSkillOverrides(),
    });
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe("");
    expect(JSON.parse(jsonRes.stdout)).toMatchObject({
      ok: true,
      results: [],
      summary: { created: 0, updated: 0, unchanged: 0, skipped: 0, errors: 0 },
    });
  });

  it("handles help, missing subcommand, unknown subcommand, extra positionals, and skips redundant autoSkillSync", async () => {
    const nsHelp = await runSkillCli(["skill", "--help"]);
    expect(nsHelp.code).toBe(0);
    expect(nsHelp.stdout).toContain("Subcommands:");
    expect(nsHelp.stdout).toContain("sync");

    const syncHelp = await runSkillCli(["skill", "sync", "--help"]);
    expect(syncHelp.code).toBe(0);
    expect(syncHelp.stdout).toContain("Usage: evalctl [global options] skill sync [--dir PATH]");
    expect(syncHelp.stdout).toContain("--dir PATH");

    expect((await runSkillCli(["skill"])).code).toBe(2);
    expect((await runSkillCli(["skill", "bogus"])).code).toBe(2);
    expect((await runSkillCli(["skill", "sync", "extra"])).code).toBe(2);

    // Ensure autoSkillSync skips `skill sync` so syncImpl runs only once.
    mkdirSync(join(homeDir, ".kiro"), { recursive: true });
    let syncCalls = 0;
    const res = await runSkillCli(["skill", "sync"], {
      autoSkillSync: true,
      skillSync: baseSkillOverrides({
        syncImpl: (opts) => {
          syncCalls += 1;
          return syncGlobalSkills(opts);
        },
      }),
    });
    expect(res.code).toBe(0);
    expect(syncCalls).toBe(1);
  });

  it("reports skipped targets cleanly in JSON and plain text with exit 0", async () => {
    mkdirSync(join(homeDir, ".agents"), { recursive: true });
    mkdirSync(join(homeDir, ".roo"), { recursive: true });
    // Regular file at .roo/skills triggers skipped_not_directory on every OS without symlink privileges.
    writeFileSync(join(homeDir, ".roo", "skills"), "not a directory\n", "utf8");

    const plain = await runSkillCli(["skill", "sync"], {
      skillSync: baseSkillOverrides(),
    });
    expect(plain.code).toBe(0);
    expect(plain.stderr).toBe("");
    expect(plain.stdout).toContain("created:");
    expect(plain.stdout).toContain("skipped_not_directory:");
    expect(plain.stdout).toContain("Synced skill (0.1.8): 1 created, 1 skipped.");

    const jsonRes = await runSkillCli(["skill", "sync", "--json"], {
      skillSync: baseSkillOverrides(),
    });
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe("");
    expect(JSON.parse(jsonRes.stdout)).toMatchObject({
      ok: true,
      summary: { created: 0, updated: 0, unchanged: 1, skipped: 1, errors: 0 },
    });
  });
});
