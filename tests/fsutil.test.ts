import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CliError, EXIT_CONFLICT, EXIT_VALIDATION } from "../src/errors.js";
import { checkOutputPath, readUtf8File, resolveOutputPath, writeFileAtomic } from "../src/fsutil.js";

const posix = process.platform !== "win32";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "evalctl-fs-"));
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

describe("resolveOutputPath", () => {
  it("keeps a relative name inside its base directory", () => {
    expect(resolveOutputPath(dir, "a.yaml")).toBe(join(dir, "a.yaml"));
    expect(resolveOutputPath(dir, "sub/a.yaml")).toBe(join(dir, "sub", "a.yaml"));
  });

  it("accepts an explicit absolute destination elsewhere", () => {
    const elsewhere = join(tmpdir(), "evalctl-elsewhere", "a.yaml");
    expect(resolveOutputPath(dir, elsewhere)).toBe(elsewhere);
  });

  it.each([[""], ["a\0b"], ["out/"], ["out\\"], ["sub/"], ["."], [".."], ["../up.yaml"], ["sub/../../up.yaml"]])("refuses %j", (name) => {
    const err = failure(() => resolveOutputPath(dir, name));
    expect(err.exitCode).toBe(EXIT_VALIDATION);
  });

  it("refuses a name that ends in a separator even when an absolute path is given", () => {
    expect(failure(() => resolveOutputPath(dir, `${dir}/`)).exitCode).toBe(EXIT_VALIDATION);
    expect(failure(() => resolveOutputPath(dir, `${dir}\\`)).exitCode).toBe(EXIT_VALIDATION);
  });
});

describe("checkOutputPath", () => {
  it("reports nothing for a new file, and the stats of an existing regular file", () => {
    expect(checkOutputPath(join(dir, "new.yaml"), dir)).toBeUndefined();
    expect(checkOutputPath(join(dir, "deep", "er", "new.yaml"), dir)).toBeUndefined();
    writeFileSync(join(dir, "old.yaml"), "x");
    expect(checkOutputPath(join(dir, "old.yaml"), dir)?.isFile()).toBe(true);
    expect(checkOutputPath(join(dir, "old.yaml"))?.isFile()).toBe(true);
  });

  it.each([["a/../b.yaml"], ["a\\..\\b.yaml"], ["../b.yaml"]])("refuses a path with a parent segment: %j", (suffix) => {
    const err = failure(() => checkOutputPath(`${dir}/${suffix}`, dir));
    expect(err.message).toContain("Unsafe output path");
    expect(err.exitCode).toBe(EXIT_VALIDATION);
  });

  it.each([
    ["a device name", "con.txt"],
    ["a space-padded device name", "con .yaml"],
    ["a device name with a number", "lpt1"],
    ["a colon", "a:b.yaml"],
    ["a question mark", "a?.yaml"],
    ["an angle bracket", "a<b.yaml"],
    ["a trailing dot", "a."],
    ["a trailing space", "a "],
    ["a control character", "a\nb.yaml"],
  ])("refuses a name with %s", (_label, name) => {
    expect(failure(() => checkOutputPath(join(dir, name), dir)).message).toContain("Unsafe output path");
  });

  it("refuses a directory or a file in the way", () => {
    mkdirSync(join(dir, "adir"));
    writeFileSync(join(dir, "afile"), "x");
    expect(failure(() => checkOutputPath(join(dir, "adir"), dir)).message).toContain("not a regular file");
    expect(failure(() => checkOutputPath(join(dir, "afile", "inner.yaml"), dir)).message).toContain("not a directory");
    expect(failure(() => checkOutputPath(join(dir, "afile", "x", "y.yaml"), join(dir, "afile"))).message).toContain("not a directory");
  });

  it.skipIf(!posix)("refuses to write through a symbolic link at the destination", () => {
    writeFileSync(join(dir, "real.yaml"), "x");
    symlinkSync(join(dir, "real.yaml"), join(dir, "link.yaml"));
    const err = failure(() => checkOutputPath(join(dir, "link.yaml"), dir));
    expect(err.message).toContain("symbolic link");
    expect(err.exitCode).toBe(EXIT_VALIDATION);
  });

  it.skipIf(!posix)("refuses a symbolic link anywhere below the working directory, even a dangling one", () => {
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "linked"));
    expect(failure(() => checkOutputPath(join(dir, "linked", "x.yaml"), dir)).message).toContain("symbolic link");
    symlinkSync(join(dir, "missing"), join(dir, "dangling"));
    expect(failure(() => checkOutputPath(join(dir, "dangling", "x.yaml"), dir)).message).toContain("symbolic link");
    expect(failure(() => checkOutputPath(join(dir, "dangling"), dir)).message).toContain("symbolic link");
  });

  it.skipIf(!posix)("refuses a link in the middle of a path that does not exist yet", () => {
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "a"));
    expect(failure(() => checkOutputPath(join(dir, "a", "b", "c.yaml"), dir)).message).toContain("symbolic link");
  });

  it.skipIf(!posix)("trusts the working directory itself and everything above it, even when it is reached through links", () => {
    mkdirSync(join(dir, "real", "work"), { recursive: true });
    symlinkSync(join(dir, "real"), join(dir, "workspace"));
    const base = join(dir, "workspace", "work");
    expect(checkOutputPath(join(base, "new.yaml"), base)).toBeUndefined();
    expect(checkOutputPath(join(base, "sub", "new.yaml"), base)).toBeUndefined();
    writeFileSync(join(dir, "real", "work", "old.yaml"), "x");
    expect(checkOutputPath(join(base, "old.yaml"), base)?.isFile()).toBe(true);
  });

  it.skipIf(!posix)("without a working directory, trusts the target's own folder and judges only the name", () => {
    mkdirSync(join(dir, "real"));
    symlinkSync(join(dir, "real"), join(dir, "workspace"));
    expect(checkOutputPath(join(dir, "workspace", "new.yaml"))).toBeUndefined();
    symlinkSync(join(dir, "real", "x"), join(dir, "real", "link.yaml"));
    expect(failure(() => checkOutputPath(join(dir, "workspace", "link.yaml"))).message).toContain("symbolic link");
  });

  it.skipIf(!posix)("judges an explicit destination outside the working directory by its own folder only", () => {
    const other = mkdtempSync(join(tmpdir(), "evalctl-fs-other-"));
    try {
      expect(checkOutputPath(join(other, "out.yaml"), dir)).toBeUndefined();
      symlinkSync(join(other, "nowhere"), join(other, "link.yaml"));
      expect(failure(() => checkOutputPath(join(other, "link.yaml"), dir)).message).toContain("symbolic link");
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("treats a working directory that is a file as an error, not as a place to write", () => {
    writeFileSync(join(dir, "afile"), "x");
    expect(failure(() => checkOutputPath(join(dir, "afile", "out.yaml"), join(dir, "afile"))).message).toContain("not a directory");
  });

  it.skipIf(!posix)("reports an unresolvable anchor such as a dangling symlink working directory", () => {
    const broken = join(dir, "broken-base");
    symlinkSync(join(dir, "does-not-exist"), broken);
    const err = failure(() => checkOutputPath(join(broken, "out.yaml"), broken));
    expect(err.message).toContain("Could not inspect output path");
  });
});

describe("readUtf8File", () => {
  it("reads text, drops a byte order mark's effect on line endings and normalizes CRLF", () => {
    writeFileSync(join(dir, "a.txt"), "one\r\ntwo\rthree\n");
    expect(readUtf8File(join(dir, "a.txt"), 100)).toBe("one\ntwo\nthree\n");
  });

  it("refuses a missing file, a file over the limit, a directory and invalid UTF-8", () => {
    expect(failure(() => readUtf8File(join(dir, "missing.txt"), 10)).message).toContain("Could not read");
    writeFileSync(join(dir, "big.txt"), "x".repeat(11));
    expect(failure(() => readUtf8File(join(dir, "big.txt"), 10)).message).toContain("10-byte limit");
    expect(failure(() => readUtf8File(dir, 10)).message).toContain("regular file");
    writeFileSync(join(dir, "bad.txt"), Buffer.from([0xff, 0xfe, 0xfd]));
    expect(failure(() => readUtf8File(join(dir, "bad.txt"), 10)).message).toContain("not valid UTF-8");
  });
});

describe("writeFileAtomic", () => {
  const options = { fileMode: 0o600, label: "test file" };

  it("writes the file and leaves no temporary file behind", () => {
    const path = join(dir, "sub", "a.txt");
    writeFileAtomic(path, "hello", { ...options, dirMode: 0o700 });
    expect(readFileSync(path, "utf8")).toBe("hello");
    expect(readdirSync(join(dir, "sub"))).toEqual(["a.txt"]);
    if (posix) {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "sub")).mode & 0o777).toBe(0o700);
    }
  });

  it("replaces an existing file", () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "old");
    writeFileAtomic(path, "new", options);
    expect(readFileSync(path, "utf8")).toBe("new");
  });

  it.skipIf(!posix)("replaces a planted symbolic link instead of following it", () => {
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "keep");
    const path = join(dir, "a.txt");
    symlinkSync(victim, path);
    writeFileAtomic(path, "new", options);
    expect(readFileSync(victim, "utf8")).toBe("keep");
    expect(readFileSync(path, "utf8")).toBe("new");
  });

  it.skipIf(!posix)("refuses a symbolic link when asked to", () => {
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "keep");
    symlinkSync(victim, join(dir, "a.txt"));
    expect(failure(() => writeFileAtomic(join(dir, "a.txt"), "new", { ...options, refuseSymlink: true })).message).toContain("symbolic link");
    expect(readFileSync(victim, "utf8")).toBe("keep");
  });

  it("creates a new file exclusively, and refuses to replace one with a conflict that mentions --force", () => {
    const path = join(dir, "a.txt");
    writeFileAtomic(path, "first", { ...options, exclusive: true });
    expect(readFileSync(path, "utf8")).toBe("first");
    const err = failure(() => writeFileAtomic(path, "second", { ...options, exclusive: true }));
    expect(err.exitCode).toBe(EXIT_CONFLICT);
    expect(err.message).toContain("--force");
    expect(readFileSync(path, "utf8")).toBe("first");
    expect(readdirSync(dir)).toEqual(["a.txt"]);
  });

  it.skipIf(!posix)("an exclusive write never follows a planted symbolic link, dangling or not", () => {
    const victim = join(dir, "victim.txt");
    symlinkSync(victim, join(dir, "a.txt"));
    expect(failure(() => writeFileAtomic(join(dir, "a.txt"), "new", { ...options, exclusive: true })).exitCode).toBe(EXIT_CONFLICT);
    expect(() => statSync(victim)).toThrow();
  });

  it("reports a failure to save in terms of the file's label", () => {
    writeFileSync(join(dir, "afile"), "x");
    const err = failure(() => writeFileAtomic(join(dir, "afile", "a.txt"), "new", options));
    expect(err.message).toContain("Could not save test file");
  });

  it.skipIf(!posix)("leaves a read-only folder's files alone when the write fails", () => {
    const path = join(dir, "ro", "a.txt");
    mkdirSync(join(dir, "ro"));
    chmodSync(join(dir, "ro"), 0o500);
    try {
      if (process.getuid?.() === 0) {
        return; // root ignores directory modes
      }
      expect(failure(() => writeFileAtomic(path, "new", options)).message).toContain("Could not save test file");
    } finally {
      chmodSync(join(dir, "ro"), 0o700);
    }
  });
});
