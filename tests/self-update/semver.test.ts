import { describe, expect, it } from "vitest";
import {
  compareSemver,
  isCanonicalStableVersion,
  isNewerStableRelease,
  MAX_SEMVER_LENGTH,
  parseSemver,
  type SemanticVersion,
} from "../../src/self-update/semver.js";

describe("semver constants", () => {
  it("caps semver input length at 128 characters", () => {
    expect(MAX_SEMVER_LENGTH).toBe(128);
  });
});

describe("parseSemver", () => {
  it("parses valid core, optional leading v, prerelease, and build metadata", () => {
    expect(parseSemver("0.0.0")).toEqual({ major: 0, minor: 0, patch: 0, prerelease: [] });
    expect(parseSemver("0.1.5")).toEqual({ major: 0, minor: 1, patch: 5, prerelease: [] });
    expect(parseSemver("v1.2.3")).toEqual({ major: 1, minor: 2, patch: 3, prerelease: [] });
    expect(parseSemver("999999999.999999999.999999999")).toEqual({
      major: 999999999,
      minor: 999999999,
      patch: 999999999,
      prerelease: [],
    });
    expect(parseSemver("1.0.0-alpha.1")).toEqual({ major: 1, minor: 0, patch: 0, prerelease: ["alpha", 1] });
    expect(parseSemver("1.0.0-0.3.7")).toEqual({ major: 1, minor: 0, patch: 0, prerelease: [0, 3, 7] });
    expect(parseSemver("1.0.0-x-y-z.--")).toEqual({ major: 1, minor: 0, patch: 0, prerelease: ["x-y-z", "--"] });
    expect(parseSemver("1.0.0-01a")).toEqual({ major: 1, minor: 0, patch: 0, prerelease: ["01a"] });
    expect(parseSemver("v1.2.3-rc.1+build.01.sha-5114f85")).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: ["rc", 1],
    });
    expect(parseSemver("1.0.0+20130313144700")).toEqual({ major: 1, minor: 0, patch: 0, prerelease: [] });
  });

  it("keeps huge numeric prerelease identifiers lossless as strings within MAX_SEMVER_LENGTH", () => {
    const huge = "999999999999999999999999999999";
    const parsed = parseSemver(`1.0.0-${huge}`);
    expect(parsed).toEqual({ major: 1, minor: 0, patch: 0, prerelease: [huge] });

    const maxValid = `1.0.0-${"a".repeat(MAX_SEMVER_LENGTH - 6)}`;
    expect(maxValid.length).toBe(MAX_SEMVER_LENGTH);
    expect(parseSemver(maxValid)).toBeDefined();
  });

  it.each([
    [""],
    ["1"],
    ["1.2"],
    ["V1.2.3"],
    ["vv1.2.3"],
    ["v1.2.3.4"],
    ["1.2.3.400"],
    ["01.2.3"],
    ["1.02.3"],
    ["1.2.03"],
    ["v00.1.0"],
    ["1000000000.0.0"],
    ["0.1000000000.0"],
    ["0.0.1000000000"],
    [" 1.2.3"],
    ["1.2.3 "],
    ["1.2.3\n"],
    ["v 1.2.3"],
    ["1.2.3foo"],
    ["1.0.0-"],
    ["1.0.0-."],
    ["1.0.0-.a"],
    ["1.0.0-a."],
    ["1.0.0-a..b"],
    ["1.0.0-01"],
    ["1.0.0-1.02"],
    ["1.0.0-a_b"],
    ["1.0.0-+build"],
    ["1.0.0+"],
    ["1.0.0+a..b"],
    ["1.0.0+a+b"],
    ["1.0.0+a_b"],
    [`1.0.0-${"a".repeat(MAX_SEMVER_LENGTH - 5)}`],
  ])("rejects invalid or oversized semver %j", (raw) => {
    expect(parseSemver(raw)).toBeUndefined();
  });
});

describe("isCanonicalStableVersion", () => {
  it("accepts canonical X.Y.Z versions", () => {
    expect(isCanonicalStableVersion("0.0.0")).toBe(true);
    expect(isCanonicalStableVersion("0.1.7")).toBe(true);
    expect(isCanonicalStableVersion("12.34.56")).toBe(true);
    expect(isCanonicalStableVersion("999999999.999999999.999999999")).toBe(true);
  });

  it.each([
    [""],
    ["v0.1.7"],
    ["0.1.7-rc.1"],
    ["0.1.7+build.1"],
    [" 0.1.7"],
    ["0.1.7 "],
    ["0.1.7\n"],
    ["01.2.3"],
    ["1.2"],
    ["v1.2.3.4"],
    ["1.2.3.400"],
    ["1000000000.0.0"],
    [`1.2.${"9".repeat(30)}`],
  ])("rejects non-canonical version %j", (raw) => {
    expect(isCanonicalStableVersion(raw)).toBe(false);
  });
});

describe("compareSemver", () => {
  it("orders core versions and ignores build metadata", () => {
    const v = (raw: string): SemanticVersion => {
      const parsed = parseSemver(raw);
      if (parsed === undefined) {
        throw new Error(`Expected valid semver: ${raw}`);
      }
      return parsed;
    };

    expect(compareSemver(v("1.0.0"), v("2.0.0"))).toBe(-1);
    expect(compareSemver(v("2.1.0"), v("2.0.0"))).toBe(1);
    expect(compareSemver(v("2.1.0"), v("2.1.1"))).toBe(-1);
    expect(compareSemver(v("1.0.0+build.1"), v("1.0.0+build.2"))).toBe(0);
    expect(compareSemver(v("1.0.0"), v("1.0.0-alpha"))).toBe(1);
    expect(compareSemver(v("1.0.0-alpha"), v("1.0.0"))).toBe(-1);
  });

  it("implements the full SemVer 2.0.0 §11 prerelease ordering", () => {
    const chain = [
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
    ];
    for (let i = 0; i < chain.length; i += 1) {
      const left = parseSemver(chain[i] ?? "");
      expect(left).toBeDefined();
      for (let j = 0; j < chain.length; j += 1) {
        const right = parseSemver(chain[j] ?? "");
        expect(right).toBeDefined();
        if (left !== undefined && right !== undefined) {
          const expected = i < j ? -1 : i > j ? 1 : 0;
          expect(compareSemver(left, right)).toBe(expected);
        }
      }
    }
  });

  it("compares ASCII alphanumeric order and numeric < alphanumeric", () => {
    const a = parseSemver("1.0.0-A")!;
    const b = parseSemver("1.0.0-a")!;
    const num = parseSemver("1.0.0-999")!;
    expect(compareSemver(a, b)).toBe(-1);
    expect(compareSemver(b, a)).toBe(1);
    expect(compareSemver(num, a)).toBe(-1);
    expect(compareSemver(a, num)).toBe(1);
  });

  it("compares huge numeric prerelease digits via BigInt without overflow or NaN", () => {
    const smaller = parseSemver("1.0.0-99999999999999999998")!;
    const larger = parseSemver("1.0.0-99999999999999999999")!;
    const alpha = parseSemver("1.0.0-alpha")!;
    const maxDigitsA = parseSemver(`1.0.0-${"9".repeat(120)}8`)!;
    const maxDigitsB = parseSemver(`1.0.0-${"9".repeat(120)}9`)!;

    expect(compareSemver(smaller, larger)).toBe(-1);
    expect(compareSemver(larger, smaller)).toBe(1);
    expect(compareSemver(larger, larger)).toBe(0);
    expect(compareSemver(larger, alpha)).toBe(-1);
    expect(compareSemver(maxDigitsA, maxDigitsB)).toBe(-1);
    expect(compareSemver(maxDigitsB, maxDigitsA)).toBe(1);
  });

  it("handles manually constructed non-finite prerelease numbers safely without NaN or throws", () => {
    const inf: SemanticVersion = { major: 1, minor: 0, patch: 0, prerelease: [Number.POSITIVE_INFINITY] };
    const nan: SemanticVersion = { major: 1, minor: 0, patch: 0, prerelease: [Number.NaN] };
    const num: SemanticVersion = { major: 1, minor: 0, patch: 0, prerelease: [1] };
    const strNum: SemanticVersion = { major: 1, minor: 0, patch: 0, prerelease: ["1"] };

    expect(compareSemver(num, strNum)).toBe(0);
    expect(Number.isNaN(compareSemver(inf, inf))).toBe(false);
    expect(Number.isNaN(compareSemver(inf, nan))).toBe(false);
    expect(compareSemver(num, inf)).toBe(-1);
  });
});

describe("isNewerStableRelease", () => {
  it("accepts only canonical stable candidates strictly newer than the installed version", () => {
    expect(isNewerStableRelease("0.1.7", "0.1.6")).toBe(true);
    expect(isNewerStableRelease("0.1.7", "v0.1.6")).toBe(true);
    expect(isNewerStableRelease("0.1.7", "0.1.7-rc.1")).toBe(true);

    expect(isNewerStableRelease("0.1.7-rc.1", "0.1.6")).toBe(false);
    expect(isNewerStableRelease("v0.1.7", "0.1.6")).toBe(false);
    expect(isNewerStableRelease(" 0.1.7\n", "0.1.6")).toBe(false);
    expect(isNewerStableRelease("0.1.6", "0.1.6")).toBe(false);
    expect(isNewerStableRelease("0.1.5", "0.1.6")).toBe(false);
    expect(isNewerStableRelease("0.1.7", "invalid")).toBe(false);
    expect(isNewerStableRelease("invalid", "0.1.6")).toBe(false);
  });
});
