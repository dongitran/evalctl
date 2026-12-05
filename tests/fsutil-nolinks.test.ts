import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CliError, EXIT_CONFLICT } from "../src/errors.js";
import { writeFileAtomic } from "../src/fsutil.js";

// A filesystem that cannot make hard links (FAT, exFAT, some network mounts): every link attempt fails with the given code.
const linkFailure = vi.hoisted(() => ({ code: "EPERM" }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    linkSync: () => {
      throw Object.assign(new Error(`link refused: ${linkFailure.code}`), { code: linkFailure.code });
    },
  };
});

const posix = process.platform !== "win32";
const options = { fileMode: 0o600, label: "test file", exclusive: true };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "evalctl-nolink-"));
  linkFailure.code = "EPERM";
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function failure(action: () => unknown): CliError {
  try {
    action();
  } catch (err) {
    expect(err).toBeInstanceOf(CliError);
    return err as CliError;
  }
  throw new Error("expected the call to fail");
}

describe("an exclusive write on a filesystem without hard links", () => {
  it.each([["EPERM"], ["ENOTSUP"], ["EOPNOTSUPP"], ["ENOSYS"], ["EXDEV"], ["EMLINK"]])("falls back to creating the file directly after %s", (code) => {
    linkFailure.code = code;
    const path = join(dir, "a.txt");
    writeFileAtomic(path, "hello", options);
    expect(readFileSync(path, "utf8")).toBe("hello");
    expect(readdirSync(dir)).toEqual(["a.txt"]);
    if (posix) {
      expect(statSync(path).mode & 0o777).toBe(0o600);
    }
  });

  it("still refuses to replace a file that is there, with the same conflict", () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "first");
    const err = failure(() => writeFileAtomic(path, "second", options));
    expect(err.exitCode).toBe(EXIT_CONFLICT);
    expect(err.message).toContain("--force");
    expect(readFileSync(path, "utf8")).toBe("first");
    expect(readdirSync(dir)).toEqual(["a.txt"]);
  });

  it.skipIf(!posix)("never writes through a symbolic link planted at the destination", () => {
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "keep");
    symlinkSync(victim, join(dir, "a.txt"));
    expect(failure(() => writeFileAtomic(join(dir, "a.txt"), "new", options)).exitCode).toBe(EXIT_CONFLICT);
    expect(readFileSync(victim, "utf8")).toBe("keep");
  });

  it("does not hide a failure that has nothing to do with links", () => {
    linkFailure.code = "EACCES";
    mkdirSync(join(dir, "sub"));
    const err = failure(() => writeFileAtomic(join(dir, "sub", "a.txt"), "x", options));
    expect(err.message).toContain("Could not save test file");
    expect(err.message).toContain("EACCES");
    expect(readdirSync(join(dir, "sub"))).toEqual([]);
  });
});
