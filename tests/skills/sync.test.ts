import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ENV_SKILL_SYNC,
  isSkillSyncDisabled,
  isSudoRoot,
  isWithinDir,
  MAX_SKILL_BYTES,
  readBundledSkill,
  readSkillSyncState,
  resolveBundledSkillPath,
  resolveSkillSyncStateDir,
  resolveSkillSyncStatePath,
  SKILL_DIR_NAME,
  SKILL_FILENAME,
  SKILL_SYNC_STATE_FILENAME,
  syncGlobalSkills,
  writeSkillSyncState,
  type SkillSyncState,
} from "../../src/skills/sync.js";
import type { SkillTargetCandidate } from "../../src/skills/targets.js";

const posix = process.platform !== "win32";
const canEnforceReadOnly = posix && (typeof process.getuid !== "function" || process.getuid() !== 0);

const SAMPLE_SKILL_LF = [
  "---",
  "name: evalctl",
  "description: Example bundled skill for testing.",
  "---",
  "",
  "# evalctl",
  "",
  "Use `evalctl doctor --json` first.",
  "",
].join("\n");

const SAMPLE_SKILL_SHA256 = createHash("sha256").update(Buffer.from(SAMPLE_SKILL_LF, "utf8")).digest("hex");

function makePackageDir(root: string, content: string | Buffer = SAMPLE_SKILL_LF): string {
  const pkgDir = join(root, "pkg");
  const skillDir = join(pkgDir, "skills", SKILL_DIR_NAME);
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, SKILL_FILENAME), content);
  return pkgDir;
}

function tryCreateSymlink(target: string, linkPath: string, kind: "file" | "dir"): boolean {
  try {
    symlinkSync(target, linkPath, kind);
    return true;
  } catch (err) {
    const code = typeof err === "object" && err !== null && "code" in err ? err.code : undefined;
    if (process.platform === "win32" && kind === "dir" && (code === "EPERM" || code === "EACCES")) {
      try {
        symlinkSync(target, linkPath, "junction");
        return true;
      } catch {
        return false;
      }
    }
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      return false;
    }
    throw err;
  }
}

describe("policy helpers and containment math", () => {
  it("evaluates isSkillSyncDisabled for opt-out values and ignores others", () => {
    expect(isSkillSyncDisabled({})).toBe(false);
    expect(isSkillSyncDisabled({ [ENV_SKILL_SYNC]: "" })).toBe(false);
    expect(isSkillSyncDisabled({ [ENV_SKILL_SYNC]: "on" })).toBe(false);
    expect(isSkillSyncDisabled({ [ENV_SKILL_SYNC]: "1" })).toBe(false);
    expect(isSkillSyncDisabled({ [ENV_SKILL_SYNC]: "true" })).toBe(false);

    for (const value of ["off", "0", "false", "no", "never", "disabled", " OFF ", "False", "\tNo\n"]) {
      expect(isSkillSyncDisabled({ [ENV_SKILL_SYNC]: value })).toBe(true);
    }
  });

  it("detects sudo root on POSIX only", () => {
    expect(isSudoRoot({})).toBe(false);
    expect(isSudoRoot({ SUDO_UID: "1000" }, "win32", () => 0)).toBe(false);
    expect(isSudoRoot({ SUDO_UID: "1000" }, "linux", () => 1000)).toBe(false);
    expect(isSudoRoot({}, "linux", () => 0)).toBe(false);
    expect(isSudoRoot({ SUDO_UID: "  ", SUDO_USER: "" }, "linux", () => 0)).toBe(false);
    expect(isSudoRoot({ SUDO_UID: "1000" }, "linux", () => 0)).toBe(true);
    expect(isSudoRoot({ SUDO_USER: "operator" }, "darwin", () => 0)).toBe(true);
  });

  it("checks directory containment safely across POSIX and win32", () => {
    expect(isWithinDir("/srv/profile", "/srv/profile", "linux")).toBe(true);
    expect(isWithinDir("/srv/profile", "/srv/profile/.agents/skills", "linux")).toBe(true);
    expect(isWithinDir("/srv/profile", "/srv/profile/..hidden", "linux")).toBe(true);
    expect(isWithinDir("/srv/profile", "/srv/profile-other/.agents", "linux")).toBe(false);
    expect(isWithinDir("/srv/profile", "/srv", "linux")).toBe(false);

    expect(isWithinDir("D:\\Profiles\\Tester", "d:\\profiles\\tester\\.agents\\skills", "win32")).toBe(true);
    expect(isWithinDir("D:\\Profiles\\Tester", "D:\\Profiles\\Tester2\\.agents", "win32")).toBe(false);
    expect(isWithinDir("D:\\Profiles\\Tester", "C:\\Profiles\\Tester\\.agents", "win32")).toBe(false);
  });
});

describe("readBundledSkill", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "evalctl-skill-read-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("reads, normalizes CRLF/CR to LF, validates frontmatter, and hashes bundled SKILL.md", () => {
    const pkgLf = makePackageDir(join(root, "lf"), SAMPLE_SKILL_LF);
    const lfResult = readBundledSkill(pkgLf);
    expect(lfResult.ok).toBe(true);
    if (lfResult.ok) {
      expect(lfResult.path).toBe(resolveBundledSkillPath(pkgLf));
      expect(lfResult.content).toBe(SAMPLE_SKILL_LF);
      expect(lfResult.bytes.equals(Buffer.from(SAMPLE_SKILL_LF, "utf8"))).toBe(true);
      expect(lfResult.sha256).toBe(SAMPLE_SKILL_SHA256);
    }

    const crlfSkill = SAMPLE_SKILL_LF.replaceAll("\n", "\r\n");
    const pkgCrlf = makePackageDir(join(root, "crlf"), crlfSkill);
    const crlfResult = readBundledSkill(pkgCrlf);
    expect(crlfResult.ok).toBe(true);
    if (crlfResult.ok) {
      expect(crlfResult.content).toBe(SAMPLE_SKILL_LF);
      expect(crlfResult.sha256).toBe(SAMPLE_SKILL_SHA256);
    }

    const quotedName = '---\nname: "evalctl"\ndescription: quoted\n---\n\nbody\n';
    const pkgQuoted = makePackageDir(join(root, "quoted"), quotedName);
    expect(readBundledSkill(pkgQuoted).ok).toBe(true);
  });

  it("refuses missing, empty, non-file, oversized, invalid UTF-8, and invalid frontmatter files", () => {
    expect(readBundledSkill(join(root, "missing")).ok).toBe(false);

    const pkgEmpty = makePackageDir(join(root, "empty"), "");
    expect(readBundledSkill(pkgEmpty).ok).toBe(false);

    const pkgDirAsFile = join(root, "dir-as-file");
    mkdirSync(join(pkgDirAsFile, "skills", SKILL_DIR_NAME, SKILL_FILENAME), { recursive: true });
    expect(readBundledSkill(pkgDirAsFile).ok).toBe(false);

    const oversized = `${SAMPLE_SKILL_LF}${"x".repeat(MAX_SKILL_BYTES + 16)}`;
    const pkgLarge = makePackageDir(join(root, "large"), oversized);
    expect(readBundledSkill(pkgLarge).ok).toBe(false);

    const pkgBadUtf8 = makePackageDir(join(root, "bad-utf8"), Buffer.from([0xff, 0xfe, 0x00, 0x01]));
    expect(readBundledSkill(pkgBadUtf8).ok).toBe(false);

    const pkgWrongName = makePackageDir(join(root, "wrong-name"), "---\nname: other-tool\n---\n\nbody\n");
    expect(readBundledSkill(pkgWrongName).ok).toBe(false);

    const pkgNoFrontmatter = makePackageDir(join(root, "no-fm"), "# evalctl\n\nname: evalctl\n");
    expect(readBundledSkill(pkgNoFrontmatter).ok).toBe(false);

    const pkgUnclosedFm = makePackageDir(join(root, "unclosed-fm"), "---\nname: evalctl\n# missing closing fence\n");
    expect(readBundledSkill(pkgUnclosedFm).ok).toBe(false);

    const pkgIndentedName = makePackageDir(
      join(root, "indented"),
      "---\n# comment line\nmeta:\n  name: evalctl\n---\n\nbody\n",
    );
    expect(readBundledSkill(pkgIndentedName).ok).toBe(false);
  });

  it("refuses symlinked bundled SKILL.md and symlinked bundled skill directory", () => {
    const outsideFile = join(root, "real-skill.md");
    writeFileSync(outsideFile, SAMPLE_SKILL_LF, "utf8");

    const pkgLinkedFile = join(root, "linked-file");
    mkdirSync(join(pkgLinkedFile, "skills", SKILL_DIR_NAME), { recursive: true });
    if (tryCreateSymlink(outsideFile, join(pkgLinkedFile, "skills", SKILL_DIR_NAME, SKILL_FILENAME), "file")) {
      const result = readBundledSkill(pkgLinkedFile);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain("symbolic link");
      }
    }

    const realSkillDir = join(root, "real-skill-dir");
    mkdirSync(realSkillDir, { recursive: true });
    writeFileSync(join(realSkillDir, SKILL_FILENAME), SAMPLE_SKILL_LF, "utf8");
    const pkgLinkedDir = join(root, "linked-dir");
    mkdirSync(join(pkgLinkedDir, "skills"), { recursive: true });
    if (tryCreateSymlink(realSkillDir, join(pkgLinkedDir, "skills", SKILL_DIR_NAME), "dir")) {
      const result = readBundledSkill(pkgLinkedDir);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain("symbolic link");
      }
    }

    // Even when SKILL.md is absent, symlinked skills/ or skills/evalctl/ must be rejected as a symbolic link first.
    const emptyTargetDir = join(root, "empty-skill-dir");
    mkdirSync(emptyTargetDir, { recursive: true });

    const pkgLinkedSkillsRoot = join(root, "linked-skills-root-empty");
    mkdirSync(pkgLinkedSkillsRoot, { recursive: true });
    if (tryCreateSymlink(emptyTargetDir, join(pkgLinkedSkillsRoot, "skills"), "dir")) {
      const result = readBundledSkill(pkgLinkedSkillsRoot);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain("symbolic link");
      }
    }

    const pkgLinkedSubDirEmpty = join(root, "linked-subdir-empty");
    mkdirSync(join(pkgLinkedSubDirEmpty, "skills"), { recursive: true });
    if (tryCreateSymlink(emptyTargetDir, join(pkgLinkedSubDirEmpty, "skills", SKILL_DIR_NAME), "dir")) {
      const result = readBundledSkill(pkgLinkedSubDirEmpty);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain("symbolic link");
      }
    }

    const pkgDanglingSkillsRoot = join(root, "dangling-skills-root");
    mkdirSync(pkgDanglingSkillsRoot, { recursive: true });
    if (tryCreateSymlink(join(root, "does-not-exist-dir"), join(pkgDanglingSkillsRoot, "skills"), "dir")) {
      const result = readBundledSkill(pkgDanglingSkillsRoot);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toContain("symbolic link");
      }
    }
  });
});

describe("syncGlobalSkills", () => {
  let root: string;
  let pkgDir: string;
  const restoreModes: string[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "evalctl-skill-sync-"));
    pkgDir = makePackageDir(root);
  });

  afterEach(() => {
    while (restoreModes.length > 0) {
      const target = restoreModes.pop();
      if (target !== undefined) {
        try {
          chmodSync(target, 0o755);
        } catch {
          // Best-effort permission restoration before cleanup.
        }
      }
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("returns ok: false cleanly when bundled SKILL.md is missing", () => {
    const home = join(root, "home");
    mkdirSync(join(home, ".agents"), { recursive: true });

    const report = syncGlobalSkills({
      packageDirectory: join(root, "no-pkg"),
      version: "0.2.0",
      homeDirectory: home,
      env: {},
    });

    expect(report.ok).toBe(false);
    expect(report.skippedReason).toBeDefined();
    expect(report.results).toEqual([]);
    expect(existsSync(join(home, ".agents", "skills"))).toBe(false);
  });

  it("skips cleanly with ok: true when home directory is unavailable or points to a regular file", () => {
    const missingReport = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: join(root, "does-not-exist"),
      env: {},
    });

    const expectedSkipped = {
      ok: true,
      version: "0.2.0",
      sourcePath: resolveBundledSkillPath(pkgDir),
      sha256: SAMPLE_SKILL_SHA256,
      dryRun: false,
      skippedReason: "home directory unavailable",
      results: [],
    };
    expect(missingReport).toEqual(expectedSkipped);

    const fileHome = join(root, "home-as-file");
    writeFileSync(fileHome, "regular file\n", "utf8");
    const fileReport = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: fileHome,
      env: {},
    });
    expect(fileReport).toEqual(expectedSkipped);
  });

  it("creates nothing inside an empty home directory", () => {
    const home = join(root, "empty-home");
    mkdirSync(home, { recursive: true });

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
    });

    expect(report.ok).toBe(true);
    expect(report.sha256).toBe(SAMPLE_SKILL_SHA256);
    expect(report.results).toEqual([]);
    expect(readdirSync(home)).toEqual([]);
  });

  it("creates, preserves mtime when unchanged, and atomically updates outdated skills", () => {
    const home = join(root, "home");
    mkdirSync(join(home, ".agents"), { recursive: true });
    mkdirSync(join(home, ".cline"), { recursive: true });
    mkdirSync(join(home, ".factory"), { recursive: true });

    const first = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
    });

    expect(first.ok).toBe(true);
    expect(first.results.map((r) => [r.agents, r.status])).toEqual([
      [["agents"], "created"],
      [["cline"], "created"],
      [["factory"], "created"],
    ]);

    const agentSkillPath = join(realpathSync(home), ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME);
    expect(readFileSync(agentSkillPath, "utf8")).toBe(SAMPLE_SKILL_LF);

    if (posix) {
      expect(statSync(agentSkillPath).mode & 0o777).toBe(0o644);
      const dirMode = statSync(join(realpathSync(home), ".agents", "skills", SKILL_DIR_NAME)).mode & 0o777;
      expect(dirMode & 0o700).toBe(0o700);
      expect(dirMode & 0o022).toBe(0);
    }

    // Backdate mtime and re-run: unchanged targets must NOT rewrite or touch mtime.
    const oldTime = new Date("2025-01-02T03:04:05.000Z");
    utimesSync(agentSkillPath, oldTime, oldTime);
    const mtimeBefore = statSync(agentSkillPath).mtimeMs;

    const second = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
    });

    expect(second.ok).toBe(true);
    expect(second.results.map((r) => r.status)).toEqual(["unchanged", "unchanged", "unchanged"]);
    expect(statSync(agentSkillPath).mtimeMs).toBe(mtimeBefore);

    // Modify one target to simulate larger outdated content -> updates atomically while siblings stay unchanged.
    const clineSkillPath = join(realpathSync(home), ".cline", "skills", SKILL_DIR_NAME, SKILL_FILENAME);
    writeFileSync(clineSkillPath, `${SAMPLE_SKILL_LF}${"extra\n".repeat(40)}`, "utf8");

    const third = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.1",
      homeDirectory: home,
      env: {},
    });

    expect(third.ok).toBe(true);
    expect(third.results.map((r) => [r.agents, r.status])).toEqual([
      [["agents"], "unchanged"],
      [["cline"], "updated"],
      [["factory"], "unchanged"],
    ]);
    expect(readFileSync(clineSkillPath, "utf8")).toBe(SAMPLE_SKILL_LF);
  });

  it("reports would_create, would_update, and unchanged during dryRun without modifying disk", () => {
    const home = join(root, "dry-home");
    mkdirSync(join(home, ".agents", "skills", SKILL_DIR_NAME), { recursive: true });
    writeFileSync(join(home, ".agents", "skills", SKILL_DIR_NAME, SKILL_FILENAME), SAMPLE_SKILL_LF, "utf8");

    mkdirSync(join(home, ".cline", "skills", SKILL_DIR_NAME), { recursive: true });
    const outdatedContent = "---\nname: evalctl\n---\n\noutdated\n";
    writeFileSync(join(home, ".cline", "skills", SKILL_DIR_NAME, SKILL_FILENAME), outdatedContent, "utf8");

    mkdirSync(join(home, ".roo"), { recursive: true });

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
      dryRun: true,
    });

    expect(report.ok).toBe(true);
    expect(report.dryRun).toBe(true);
    expect(report.results.map((r) => [r.agents, r.status])).toEqual([
      [["agents"], "unchanged"],
      [["cline"], "would_update"],
      [["roo"], "would_create"],
    ]);
    expect(readFileSync(join(home, ".cline", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(outdatedContent);
    expect(existsSync(join(home, ".roo", "skills"))).toBe(false);
  });

  it("deduplicates shared skills/ symlink inside home into one write with merged agents", () => {
    const home = join(root, "shared-home");
    const sharedSkills = join(home, ".agents", "skills");
    mkdirSync(sharedSkills, { recursive: true });
    mkdirSync(join(home, ".cline"), { recursive: true });

    if (!tryCreateSymlink(sharedSkills, join(home, ".cline", "skills"), "dir")) {
      return;
    }

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
    });

    expect(report.ok).toBe(true);
    expect(report.results).toHaveLength(1);
    expect(report.results[0]?.agents).toEqual(["agents", "cline"]);
    expect(report.results[0]?.status).toBe("created");
    expect(readFileSync(join(sharedSkills, SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL_LF);
  });

  it("refuses symlinked skills/ or detectRoot escaping outside home without touching external target", () => {
    const home = join(root, "escape-home");
    const outside = join(root, "outside-dir");
    mkdirSync(home, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(join(home, ".agents"), { recursive: true });

    const linkedSkills = tryCreateSymlink(outside, join(home, ".agents", "skills"), "dir");
    const linkedRoot = tryCreateSymlink(outside, join(home, ".cline"), "dir");
    if (!linkedSkills || !linkedRoot) {
      return;
    }

    // Also test a symlinked ancestor directory escaping home for a non-env candidate
    const outsideNested = join(outside, "nested-root");
    mkdirSync(outsideNested, { recursive: true });
    const ancestorLink = join(home, ".parent-link");
    if (!tryCreateSymlink(outside, ancestorLink, "dir")) {
      return;
    }

    const candidates: SkillTargetCandidate[] = [
      {
        agent: "agents",
        detectRoot: join(home, ".agents"),
        skillsDir: join(home, ".agents", "skills"),
        fromEnv: false,
      },
      {
        agent: "cline",
        detectRoot: join(home, ".cline"),
        skillsDir: join(home, ".cline", "skills"),
        fromEnv: false,
      },
      {
        agent: "nested",
        detectRoot: join(ancestorLink, "nested-root"),
        skillsDir: join(ancestorLink, "nested-root", "skills"),
        fromEnv: false,
      },
    ];

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
      candidates,
    });

    expect(report.ok).toBe(true);
    expect(report.results.map((r) => [r.agents, r.status])).toEqual([
      [["agents"], "skipped_unsafe_symlink"],
      [["cline"], "skipped_unsafe_symlink"],
      [["nested"], "skipped_unsafe_symlink"],
    ]);
    expect(existsSync(join(outside, SKILL_DIR_NAME))).toBe(false);
    expect(existsSync(join(outside, "skills"))).toBe(false);
    expect(existsSync(join(outsideNested, "skills"))).toBe(false);
  });

  it("allows real env-overridden detectRoot outside home while keeping its skillsDir contained", () => {
    const home = join(root, "env-home");
    const externalRoot = join(root, "external-root");
    mkdirSync(home, { recursive: true });
    mkdirSync(externalRoot, { recursive: true });

    const candidates: SkillTargetCandidate[] = [
      {
        agent: "custom-env",
        detectRoot: externalRoot,
        skillsDir: join(externalRoot, "skills"),
        fromEnv: true,
      },
    ];

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
      candidates,
    });

    expect(report.ok).toBe(true);
    expect(report.results).toHaveLength(1);
    expect(report.results[0]?.status).toBe("created");
    expect(readFileSync(join(externalRoot, "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL_LF);
  });

  it("rejects escaping symlinks on fromEnv detectRoot, fromEnv skillsDir, and envRoot while permitting contained envRoot children", () => {
    const home = join(root, "env-sec-home");
    const outsideTarget = join(root, "outside-env-target");
    const externalRealRoot = join(root, "external-real-root");
    const externalEnvParent = join(root, "external-env-parent");
    const outsideForSkills = join(root, "outside-skills-escape");
    const outsideForEnvChild = join(root, "outside-env-child");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(outsideTarget, "tool"), { recursive: true });
    mkdirSync(externalRealRoot, { recursive: true });
    mkdirSync(join(externalEnvParent, "good-tool"), { recursive: true });
    mkdirSync(outsideForSkills, { recursive: true });
    mkdirSync(outsideForEnvChild, { recursive: true });

    const linkedEnvDetectRoot = join(root, "linked-env-detect");
    const linkedEnvSkills = join(externalRealRoot, "skills");
    const linkedEnvRoot = join(root, "linked-env-root");
    const linkedEnvChild = join(externalEnvParent, "escaped-tool");

    const ok1 = tryCreateSymlink(outsideTarget, linkedEnvDetectRoot, "dir");
    const ok2 = tryCreateSymlink(outsideForSkills, linkedEnvSkills, "dir");
    const ok3 = tryCreateSymlink(outsideTarget, linkedEnvRoot, "dir");
    const ok4 = tryCreateSymlink(outsideForEnvChild, linkedEnvChild, "dir");
    if (!ok1 || !ok2 || !ok3 || !ok4) {
      return;
    }

    const candidates: SkillTargetCandidate[] = [
      {
        agent: "env-symlink-root",
        detectRoot: linkedEnvDetectRoot,
        skillsDir: join(linkedEnvDetectRoot, "skills"),
        fromEnv: true,
      },
      {
        agent: "env-escaped-skills",
        detectRoot: externalRealRoot,
        skillsDir: linkedEnvSkills,
        fromEnv: true,
      },
      {
        agent: "env-parent-symlink",
        detectRoot: join(linkedEnvRoot, "tool"),
        skillsDir: join(linkedEnvRoot, "tool", "skills"),
        fromEnv: true,
        envRoot: linkedEnvRoot,
      },
      {
        agent: "env-child-escape",
        detectRoot: linkedEnvChild,
        skillsDir: join(linkedEnvChild, "skills"),
        fromEnv: true,
        envRoot: externalEnvParent,
      },
      {
        agent: "env-parent-missing",
        detectRoot: join(root, "missing-env-parent", "tool"),
        skillsDir: join(root, "missing-env-parent", "tool", "skills"),
        fromEnv: true,
        envRoot: join(root, "missing-env-parent"),
      },
      {
        agent: "env-parent-valid",
        detectRoot: join(externalEnvParent, "good-tool"),
        skillsDir: join(externalEnvParent, "good-tool", "skills"),
        fromEnv: true,
        envRoot: externalEnvParent,
      },
    ];

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
      candidates,
    });

    expect(report.ok).toBe(true);
    expect(report.results.map((r) => [r.agents, r.status])).toEqual([
      [["env-symlink-root"], "skipped_unsafe_symlink"],
      [["env-escaped-skills"], "skipped_unsafe_symlink"],
      [["env-parent-symlink"], "skipped_unsafe_symlink"],
      [["env-child-escape"], "skipped_unsafe_symlink"],
      [["env-parent-valid"], "created"],
    ]);
    expect(existsSync(join(outsideTarget, "skills"))).toBe(false);
    expect(existsSync(join(outsideTarget, "tool", "skills"))).toBe(false);
    expect(existsSync(join(outsideForSkills, SKILL_DIR_NAME))).toBe(false);
    expect(existsSync(join(outsideForEnvChild, "skills"))).toBe(false);
    expect(
      readFileSync(join(externalEnvParent, "good-tool", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8"),
    ).toBe(SAMPLE_SKILL_LF);
  });

  it("blocks escaping parent symlinks for non-underRoot missing skillsDir and canonicalizes multi-segment underRoot paths", () => {
    const home = join(root, "ancestor-check-home");
    const outside = join(root, "outside-ancestor");
    const inHomeCanonical = join(home, "canonical-sub");
    mkdirSync(join(home, ".agents"), { recursive: true });
    mkdirSync(join(home, ".cline"), { recursive: true });
    mkdirSync(join(home, ".roo"), { recursive: true });
    mkdirSync(inHomeCanonical, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const evilLink = join(home, ".evil-link");
    const inHomeSubLink = join(home, ".cline", "sub");
    const escapingSubLink = join(home, ".roo", "sub");
    const ok1 = tryCreateSymlink(outside, evilLink, "dir");
    const ok2 = tryCreateSymlink(inHomeCanonical, inHomeSubLink, "dir");
    const ok3 = tryCreateSymlink(outside, escapingSubLink, "dir");
    if (!ok1 || !ok2 || !ok3) {
      return;
    }

    const candidates: SkillTargetCandidate[] = [
      {
        agent: "escape-direct",
        detectRoot: join(home, ".agents"),
        skillsDir: join(evilLink, "new-skills"),
        fromEnv: false,
      },
      {
        agent: "escape-deep",
        detectRoot: join(home, ".agents"),
        skillsDir: join(evilLink, "deep", "new-skills"),
        fromEnv: false,
      },
      {
        agent: "valid-sibling",
        detectRoot: join(home, ".agents"),
        skillsDir: join(home, "alt-skills-root", "new-skills"),
        fromEnv: false,
      },
      {
        agent: "multi-seg-in-home",
        detectRoot: join(home, ".cline"),
        skillsDir: join(home, ".cline", "sub", "nested", "skills"),
        fromEnv: false,
      },
      {
        agent: "multi-seg-escape",
        detectRoot: join(home, ".roo"),
        skillsDir: join(home, ".roo", "sub", "nested", "skills"),
        fromEnv: false,
      },
    ];

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
      candidates,
    });

    expect(report.ok).toBe(true);
    expect(report.results.map((r) => [r.agents, r.status])).toEqual([
      [["escape-direct"], "skipped_unsafe_symlink"],
      [["escape-deep"], "skipped_unsafe_symlink"],
      [["valid-sibling"], "created"],
      [["multi-seg-in-home"], "created"],
      [["multi-seg-escape"], "skipped_unsafe_symlink"],
    ]);
    expect(existsSync(join(outside, "new-skills"))).toBe(false);
    expect(existsSync(join(outside, "deep"))).toBe(false);
    expect(existsSync(join(outside, "nested"))).toBe(false);
    expect(
      readFileSync(join(home, "alt-skills-root", "new-skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8"),
    ).toBe(SAMPLE_SKILL_LF);
    expect(
      readFileSync(join(inHomeCanonical, "nested", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8"),
    ).toBe(SAMPLE_SKILL_LF);
  });

  it("classifies symbolic link loops (ELOOP) as skipped_unsafe_symlink instead of error", () => {
    const home = join(root, "eloop-home");
    mkdirSync(join(home, ".agents"), { recursive: true });
    const loopA = join(home, "loop-a");
    const loopB = join(home, "loop-b");
    if (!tryCreateSymlink(loopB, loopA, "dir") || !tryCreateSymlink(loopA, loopB, "dir")) {
      return;
    }
    if (!tryCreateSymlink(loopA, join(home, ".agents", "skills"), "dir")) {
      return;
    }

    const candidates: SkillTargetCandidate[] = [
      { agent: "loop-root", detectRoot: loopA, skillsDir: join(loopA, "skills"), fromEnv: false },
      { agent: "loop-nested", detectRoot: join(loopA, "child"), skillsDir: join(loopA, "child", "skills"), fromEnv: false },
      { agent: "loop-skills", detectRoot: join(home, ".agents"), skillsDir: join(home, ".agents", "skills"), fromEnv: false },
    ];

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
      candidates,
    });

    expect(report.ok).toBe(true);
    // On POSIX, lstat on a child under a symlink loop throws ELOOP; on Windows, libuv surfaces ENOENT so the
    // nested candidate is safely treated as missing while direct loop targets still report skipped_unsafe_symlink.
    expect(report.results.map((r) => [r.agents, r.status])).toEqual(
      process.platform === "win32"
        ? [
            [["loop-root"], "skipped_unsafe_symlink"],
            [["loop-skills"], "skipped_unsafe_symlink"],
          ]
        : [
            [["loop-root"], "skipped_unsafe_symlink"],
            [["loop-nested"], "skipped_unsafe_symlink"],
            [["loop-skills"], "skipped_unsafe_symlink"],
          ],
    );
  });

  it("preserves leaf evalctl/ directory symlinks and leaf SKILL.md file symlinks untouched", () => {
    const home = join(root, "leaf-home");
    const managedDir = join(home, "managed-skill");
    mkdirSync(managedDir, { recursive: true });
    const managedContent = "---\nname: evalctl\n---\n\nmanaged externally\n";
    writeFileSync(join(managedDir, SKILL_FILENAME), managedContent, "utf8");

    mkdirSync(join(home, ".agents", "skills"), { recursive: true });
    const linkedDirOk = tryCreateSymlink(managedDir, join(home, ".agents", "skills", SKILL_DIR_NAME), "dir");

    const externalFile = join(home, "external-skill.md");
    writeFileSync(externalFile, managedContent, "utf8");
    mkdirSync(join(home, ".cline", "skills", SKILL_DIR_NAME), { recursive: true });
    const linkedFileOk = tryCreateSymlink(
      externalFile,
      join(home, ".cline", "skills", SKILL_DIR_NAME, SKILL_FILENAME),
      "file",
    );

    if (!linkedDirOk && !linkedFileOk) {
      return;
    }

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
    });

    expect(report.ok).toBe(true);
    if (linkedDirOk) {
      const agentsRes = report.results.find((r) => r.agents.includes("agents"));
      expect(agentsRes?.status).toBe("skipped_symlink");
      expect(lstatSync(join(home, ".agents", "skills", SKILL_DIR_NAME)).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(managedDir, SKILL_FILENAME), "utf8")).toBe(managedContent);
    }
    if (linkedFileOk) {
      const clineRes = report.results.find((r) => r.agents.includes("cline"));
      expect(clineRes?.status).toBe("skipped_symlink");
      expect(lstatSync(join(home, ".cline", "skills", SKILL_DIR_NAME, SKILL_FILENAME)).isSymbolicLink()).toBe(true);
      expect(readFileSync(externalFile, "utf8")).toBe(managedContent);
    }
  });

  it("preserves dangling leaf evalctl/ directory symlinks and dangling leaf SKILL.md symlinks untouched", () => {
    const home = join(root, "dangling-leaf-home");
    const missingDirTarget = join(home, "nonexistent-skill-dir");
    const missingFileTarget = join(home, "nonexistent-skill.md");

    mkdirSync(join(home, ".agents", "skills"), { recursive: true });
    const danglingDirOk = tryCreateSymlink(missingDirTarget, join(home, ".agents", "skills", SKILL_DIR_NAME), "dir");

    mkdirSync(join(home, ".cline", "skills", SKILL_DIR_NAME), { recursive: true });
    const danglingFileOk = tryCreateSymlink(
      missingFileTarget,
      join(home, ".cline", "skills", SKILL_DIR_NAME, SKILL_FILENAME),
      "file",
    );

    if (!danglingDirOk && !danglingFileOk) {
      return;
    }

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
    });

    expect(report.ok).toBe(true);
    if (danglingDirOk) {
      const agentsRes = report.results.find((r) => r.agents.includes("agents"));
      expect(agentsRes?.status).toBe("skipped_symlink");
      expect(lstatSync(join(home, ".agents", "skills", SKILL_DIR_NAME)).isSymbolicLink()).toBe(true);
      expect(existsSync(missingDirTarget)).toBe(false);
    }
    if (danglingFileOk) {
      const clineRes = report.results.find((r) => r.agents.includes("cline"));
      expect(clineRes?.status).toBe("skipped_symlink");
      expect(lstatSync(join(home, ".cline", "skills", SKILL_DIR_NAME, SKILL_FILENAME)).isSymbolicLink()).toBe(true);
      expect(existsSync(missingFileTarget)).toBe(false);
    }
  });

  it("handles non-directory skills, non-directory evalctl, directory SKILL.md, and non-directory detectRoot without throwing", () => {
    const home = join(root, "type-mismatch-home");
    mkdirSync(join(home, ".agents"), { recursive: true });
    writeFileSync(join(home, ".agents", "skills"), "file not dir\n", "utf8");

    mkdirSync(join(home, ".cline", "skills"), { recursive: true });
    writeFileSync(join(home, ".cline", "skills", SKILL_DIR_NAME), "file not dir\n", "utf8");

    mkdirSync(join(home, ".roo", "skills", SKILL_DIR_NAME, SKILL_FILENAME), { recursive: true });

    const fileAsRoot = join(home, ".fake-root");
    writeFileSync(fileAsRoot, "not a dir\n", "utf8");

    const candidates: SkillTargetCandidate[] = [
      { agent: "agents", detectRoot: join(home, ".agents"), skillsDir: join(home, ".agents", "skills"), fromEnv: false },
      { agent: "cline", detectRoot: join(home, ".cline"), skillsDir: join(home, ".cline", "skills"), fromEnv: false },
      { agent: "roo", detectRoot: join(home, ".roo"), skillsDir: join(home, ".roo", "skills"), fromEnv: false },
      { agent: "fake", detectRoot: fileAsRoot, skillsDir: join(fileAsRoot, "skills"), fromEnv: false },
    ];

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
      candidates,
    });

    expect(report.ok).toBe(true);
    expect(report.results.map((r) => [r.agents, r.status])).toEqual([
      [["agents"], "skipped_not_directory"],
      [["cline"], "skipped_not_directory"],
      [["roo"], "skipped_not_file"],
      [["fake"], "skipped_not_directory"],
    ]);
  });

  it.skipIf(!canEnforceReadOnly)("isolates read-only target errors on POSIX while syncing sibling targets", () => {
    const home = join(root, "ro-home");
    const roSkills = join(home, ".agents", "skills");
    mkdirSync(roSkills, { recursive: true });
    mkdirSync(join(home, ".cline"), { recursive: true });

    chmodSync(roSkills, 0o555);
    restoreModes.push(roSkills);

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
    });

    expect(report.ok).toBe(false);
    expect(report.results.map((r) => [r.agents, r.status])).toEqual([
      [["agents"], "error"],
      [["cline"], "created"],
    ]);
    expect(readFileSync(join(home, ".cline", "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL_LF);
  });

  it("handles direct skillsDir === detectRoot, missing candidates, in-home symlinked roots, dangling symlinks, and file-target symlinks", () => {
    const home = join(root, "edge-candidates-home");
    const directRoot = join(home, "direct-skills");
    const sharedRoo = join(home, "shared-roo");
    const regularFile = join(home, "regular-file.txt");
    mkdirSync(directRoot, { recursive: true });
    mkdirSync(sharedRoo, { recursive: true });
    writeFileSync(regularFile, "not a directory\n", "utf8");

    const candidates: SkillTargetCandidate[] = [
      { agent: "missing", detectRoot: join(home, ".absent"), skillsDir: join(home, ".absent", "skills"), fromEnv: false },
      { agent: "direct", detectRoot: directRoot, skillsDir: directRoot, fromEnv: false },
    ];

    const linkedInHome = tryCreateSymlink(sharedRoo, join(home, ".roo"), "dir");
    if (linkedInHome) {
      candidates.push({
        agent: "roo",
        detectRoot: join(home, ".roo"),
        skillsDir: join(home, ".roo", "skills"),
        fromEnv: false,
      });
    }

    const danglingLink = tryCreateSymlink(join(home, "does-not-exist"), join(home, ".dangling"), "dir");
    if (danglingLink) {
      candidates.push({
        agent: "dangling",
        detectRoot: join(home, ".dangling"),
        skillsDir: join(home, ".dangling", "skills"),
        fromEnv: false,
      });
    }

    const fileLink = tryCreateSymlink(regularFile, join(home, ".file-link"), "file");
    if (fileLink) {
      candidates.push({
        agent: "file-link",
        detectRoot: join(home, ".file-link"),
        skillsDir: join(home, ".file-link", "skills"),
        fromEnv: false,
      });
    }

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
      candidates,
    });

    expect(report.ok).toBe(true);
    expect(report.results.find((r) => r.agents.includes("missing"))).toBeUndefined();
    expect(report.results.find((r) => r.agents.includes("direct"))?.status).toBe("created");
    expect(readFileSync(join(directRoot, SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL_LF);

    if (linkedInHome) {
      expect(report.results.find((r) => r.agents.includes("roo"))?.status).toBe("created");
      expect(readFileSync(join(sharedRoo, "skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL_LF);
    }
    if (danglingLink) {
      expect(report.results.find((r) => r.agents.includes("dangling"))?.status).toBe("skipped_unsafe_symlink");
    }
    if (fileLink) {
      expect(report.results.find((r) => r.agents.includes("file-link"))?.status).toBe("skipped_not_directory");
    }
  });

  it("supports explicitDirs, skips auto-detection, rejects invalid/traversal dirs, and enforces leaf symlink refusal", () => {
    const home = join(root, "explicit-home");
    mkdirSync(join(home, ".agents"), { recursive: true });

    const explicitExisting = join(root, "custom-skills");
    mkdirSync(explicitExisting, { recursive: true });
    const explicitNewChild = join(root, "new-skills-dir");
    const explicitMissingParent = join(root, "missing-parent", "skills");
    const explicitFilePath = join(root, "not-a-dir-file");
    writeFileSync(explicitFilePath, "file\n", "utf8");
    const explicitUnderFile = join(explicitFilePath, "child-skills");

    const report = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      homeDirectory: home,
      env: {},
      explicitDirs: [
        explicitExisting,
        explicitExisting,
        explicitNewChild,
        "",
        `${explicitExisting}/../escape`,
        "../escape",
        `${explicitExisting}\0bad`,
        explicitMissingParent,
        explicitFilePath,
        explicitUnderFile,
      ],
    });

    expect(report.ok).toBe(false);
    expect(report.results.map((r) => r.status)).toEqual([
      "created",
      "created",
      "error",
      "error",
      "error",
      "error",
      "error",
      "skipped_not_directory",
      "skipped_not_directory",
    ]);
    // Auto-detected home root was NOT touched when explicitDirs was supplied.
    expect(existsSync(join(home, ".agents", "skills"))).toBe(false);
    expect(readFileSync(join(explicitExisting, SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL_LF);
    expect(readFileSync(join(explicitNewChild, SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL_LF);

    // Leaf symlink refusal still applies inside explicitDirs.
    const linkedExplicit = join(root, "explicit-linked");
    mkdirSync(linkedExplicit, { recursive: true });
    const targetDir = join(root, "symlink-target");
    mkdirSync(targetDir, { recursive: true });
    if (tryCreateSymlink(targetDir, join(linkedExplicit, SKILL_DIR_NAME), "dir")) {
      const symReport = syncGlobalSkills({
        packageDirectory: pkgDir,
        version: "0.2.0",
        explicitDirs: [linkedExplicit],
      });
      expect(symReport.ok).toBe(true);
      expect(symReport.results[0]?.status).toBe("skipped_symlink");
      expect(existsSync(join(targetDir, SKILL_FILENAME))).toBe(false);
    }
  });

  it("resolves relative explicitDirs against cwd and handles symlinked-parent explicitDirs safely", () => {
    const workBase = join(root, "explicit-cwd");
    const relExisting = join(workBase, "rel-existing");
    mkdirSync(relExisting, { recursive: true });

    const prevCwd = process.cwd();
    try {
      process.chdir(workBase);
      const relReport = syncGlobalSkills({
        packageDirectory: pkgDir,
        version: "0.2.0",
        explicitDirs: ["rel-existing", "rel-new"],
      });
      expect(relReport.ok).toBe(true);
      expect(relReport.results.map((r) => r.status)).toEqual(["created", "created"]);
      expect(readFileSync(join(relExisting, SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL_LF);
      expect(readFileSync(join(workBase, "rel-new", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL_LF);
    } finally {
      process.chdir(prevCwd);
    }

    const realParent = join(root, "real-explicit-parent");
    mkdirSync(realParent, { recursive: true });
    const linkedParent = join(root, "linked-explicit-parent");
    const danglingParent = join(root, "dangling-explicit-parent");
    const okValid = tryCreateSymlink(realParent, linkedParent, "dir");
    const okDangling = tryCreateSymlink(join(root, "missing-explicit-target"), danglingParent, "dir");
    if (!okValid || !okDangling) {
      return;
    }

    const parentReport = syncGlobalSkills({
      packageDirectory: pkgDir,
      version: "0.2.0",
      explicitDirs: [join(linkedParent, "child-skills"), join(danglingParent, "child-skills")],
    });
    expect(parentReport.ok).toBe(true);
    expect(parentReport.results.map((r) => r.status)).toEqual(["created", "skipped_unsafe_symlink"]);
    expect(readFileSync(join(realParent, "child-skills", SKILL_DIR_NAME, SKILL_FILENAME), "utf8")).toBe(SAMPLE_SKILL_LF);
  });
});

describe("skill sync state persistence", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "evalctl-skill-state-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("resolves state directory and skill-sync-state.json path", () => {
    const fakeHome = join(root, "fake-home");
    const stateDir = resolveSkillSyncStateDir({ env: {}, platform: process.platform, home: fakeHome });
    expect(stateDir).toBe(join(fakeHome, ".config", "evalctl"));
    expect(resolveSkillSyncStatePath(stateDir)).toBe(join(stateDir, SKILL_SYNC_STATE_FILENAME));
  });

  it("round-trips valid state and enforces strict 0600/0700 permissions on POSIX", () => {
    const stateDir = join(root, "private-state", "evalctl");
    const statePath = resolveSkillSyncStatePath(stateDir);
    const state: SkillSyncState = {
      version: 1,
      packageVersion: "0.2.0",
      sha256: SAMPLE_SKILL_SHA256,
      syncedAt: "2026-12-06T12:00:00Z",
    };

    writeSkillSyncState(statePath, state);
    expect(readSkillSyncState(statePath)).toEqual(state);

    if (posix) {
      expect(statSync(statePath).mode & 0o777).toBe(0o600);
      expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    }
  });

  it("returns undefined for missing, corrupt, invalid schema, or oversized state files", () => {
    const stateDir = join(root, "bad-states");
    mkdirSync(stateDir, { recursive: true });
    const statePath = resolveSkillSyncStatePath(stateDir);

    expect(readSkillSyncState(statePath)).toBeUndefined();

    writeFileSync(statePath, "", "utf8");
    expect(readSkillSyncState(statePath)).toBeUndefined();

    writeFileSync(statePath, "{not valid json", "utf8");
    expect(readSkillSyncState(statePath)).toBeUndefined();

    writeFileSync(
      statePath,
      JSON.stringify({ version: 2, packageVersion: "0.2.0", sha256: SAMPLE_SKILL_SHA256, syncedAt: "2026-12-06T00:00:00Z" }),
      "utf8",
    );
    expect(readSkillSyncState(statePath)).toBeUndefined();

    writeFileSync(
      statePath,
      JSON.stringify({ version: 1, packageVersion: "0.2.0", sha256: "not-a-sha", syncedAt: "2026-12-06T00:00:00Z" }),
      "utf8",
    );
    expect(readSkillSyncState(statePath)).toBeUndefined();

    writeFileSync(
      statePath,
      JSON.stringify({ version: 1, packageVersion: "   ", sha256: SAMPLE_SKILL_SHA256, syncedAt: "2026-12-06T00:00:00Z" }),
      "utf8",
    );
    expect(readSkillSyncState(statePath)).toBeUndefined();

    writeFileSync(
      statePath,
      JSON.stringify({
        version: 1,
        packageVersion: "0.2.0",
        sha256: SAMPLE_SKILL_SHA256,
        syncedAt: "2026-12-06T00:00:00Z",
        padding: "a".repeat(20 * 1024),
      }),
      "utf8",
    );
    expect(readSkillSyncState(statePath)).toBeUndefined();
  });

  it("refuses symlinked state directory and symlinked state file on both read and write", () => {
    const realDir = join(root, "real-dir");
    mkdirSync(realDir, { recursive: true });
    const validState: SkillSyncState = {
      version: 1,
      packageVersion: "0.2.0",
      sha256: SAMPLE_SKILL_SHA256,
      syncedAt: "2026-12-06T12:00:00Z",
    };

    const linkedDir = join(root, "linked-state-dir");
    if (tryCreateSymlink(realDir, linkedDir, "dir")) {
      const linkedStatePath = resolveSkillSyncStatePath(linkedDir);
      writeFileSync(join(realDir, SKILL_SYNC_STATE_FILENAME), JSON.stringify(validState), "utf8");
      expect(readSkillSyncState(linkedStatePath)).toBeUndefined();
      expect(() => writeSkillSyncState(linkedStatePath, validState)).toThrow(/symbolic link/i);

      // Existing child directory under a symlinked parent and non-existent nested dir under symlinked ancestor
      const nestedExisting = join(realDir, "nested-existing");
      mkdirSync(nestedExisting, { recursive: true });
      writeFileSync(join(nestedExisting, SKILL_SYNC_STATE_FILENAME), JSON.stringify(validState), "utf8");
      expect(readSkillSyncState(resolveSkillSyncStatePath(join(linkedDir, "nested-existing")))).toBeUndefined();
      expect(readSkillSyncState(resolveSkillSyncStatePath(join(linkedDir, "missing-a", "missing-b")))).toBeUndefined();
    }

    const fileAsDir = join(root, "file-as-state-dir");
    writeFileSync(fileAsDir, "not a dir\n", "utf8");
    expect(() => writeSkillSyncState(resolveSkillSyncStatePath(fileAsDir), validState)).toThrow();

    const dirForLinkedFile = join(root, "dir-for-linked-file");
    mkdirSync(dirForLinkedFile, { recursive: true });
    const outsideStateFile = join(root, "outside-state.json");
    writeFileSync(outsideStateFile, JSON.stringify(validState), "utf8");
    const linkedFilePath = resolveSkillSyncStatePath(dirForLinkedFile);
    if (tryCreateSymlink(outsideStateFile, linkedFilePath, "file")) {
      expect(readSkillSyncState(linkedFilePath)).toBeUndefined();
      expect(() => writeSkillSyncState(linkedFilePath, validState)).toThrow(/symbolic link/i);
    }
  });
});
