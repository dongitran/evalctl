export const MAX_SEMVER_LENGTH = 128;
const MAX_CANONICAL_LENGTH = 32;

export interface SemanticVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly (number | string)[];
}

const CORE_AND_TAIL_RE = /^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(.*)$/;
const CANONICAL_STABLE_RE = /^(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})\.(?:0|[1-9]\d{0,8})$/;
const IDENTIFIER_RE = /^[0-9A-Za-z-]+$/;
const DIGITS_ONLY_RE = /^\d+$/;
const CANONICAL_NUMERIC_RE = /^(?:0|[1-9]\d*)$/;

function isValidBuildMetadata(build: string): boolean {
  if (build === "") {
    return false;
  }
  return build.split(".").every((segment) => IDENTIFIER_RE.test(segment));
}

function parsePrerelease(raw: string): readonly (number | string)[] | undefined {
  if (raw === "") {
    return undefined;
  }
  const tokens: (number | string)[] = [];
  for (const segment of raw.split(".")) {
    if (!IDENTIFIER_RE.test(segment)) {
      return undefined;
    }
    if (DIGITS_ONLY_RE.test(segment)) {
      if (segment.length > 1 && segment.startsWith("0")) {
        return undefined;
      }
      const numeric = Number(segment);
      // Store safe integers as numbers and huge numeric identifiers losslessly as strings for BigInt comparison.
      tokens.push(Number.isSafeInteger(numeric) ? numeric : segment);
    } else {
      tokens.push(segment);
    }
  }
  return tokens;
}

/** Parses a SemVer 2.0.0 string with optional leading `v`, bounded to `MAX_SEMVER_LENGTH`. */
export function parseSemver(raw: string): SemanticVersion | undefined {
  if (raw.length > MAX_SEMVER_LENGTH) {
    return undefined;
  }
  const match = CORE_AND_TAIL_RE.exec(raw);
  if (match === null) {
    return undefined;
  }
  const [, majorStr, minorStr, patchStr, tailRaw] = match;
  if (majorStr === undefined || minorStr === undefined || patchStr === undefined || tailRaw === undefined) {
    return undefined;
  }

  let rest = tailRaw;
  const plusIndex = rest.indexOf("+");
  if (plusIndex !== -1) {
    if (!isValidBuildMetadata(rest.slice(plusIndex + 1))) {
      return undefined;
    }
    rest = rest.slice(0, plusIndex);
  }

  let prerelease: readonly (number | string)[] = [];
  if (rest !== "") {
    if (!rest.startsWith("-")) {
      return undefined;
    }
    const parsedPre = parsePrerelease(rest.slice(1));
    if (parsedPre === undefined) {
      return undefined;
    }
    prerelease = parsedPre;
  }

  return {
    major: Number(majorStr),
    minor: Number(minorStr),
    patch: Number(patchStr),
    prerelease,
  };
}

/** Strict canonical `X.Y.Z` validation used for all self-update install targets. */
export function isCanonicalStableVersion(raw: string): boolean {
  return raw.length <= MAX_CANONICAL_LENGTH && CANONICAL_STABLE_RE.test(raw);
}

type PrereleasePart =
  | { readonly kind: "numeric"; readonly value: bigint }
  | { readonly kind: "alphanumeric"; readonly value: string };

function classifyPrerelease(item: number | string): PrereleasePart {
  if (typeof item === "number") {
    if (Number.isFinite(item) && Number.isInteger(item) && item >= 0) {
      return { kind: "numeric", value: BigInt(item) };
    }
    return { kind: "alphanumeric", value: String(item) };
  }
  if (CANONICAL_NUMERIC_RE.test(item)) {
    return { kind: "numeric", value: BigInt(item) };
  }
  return { kind: "alphanumeric", value: item };
}

function compareCoreNumber(left: number, right: number): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Compares two parsed semantic versions according to SemVer 2.0.0 §11 precedence. */
export function compareSemver(left: SemanticVersion, right: SemanticVersion): number {
  const majorCmp = compareCoreNumber(left.major, right.major);
  if (majorCmp !== 0) {
    return majorCmp;
  }
  const minorCmp = compareCoreNumber(left.minor, right.minor);
  if (minorCmp !== 0) {
    return minorCmp;
  }
  const patchCmp = compareCoreNumber(left.patch, right.patch);
  if (patchCmp !== 0) {
    return patchCmp;
  }

  const leftLen = left.prerelease.length;
  const rightLen = right.prerelease.length;
  if (leftLen === 0 && rightLen === 0) {
    return 0;
  }
  if (leftLen === 0) {
    return 1;
  }
  if (rightLen === 0) {
    return -1;
  }

  const limit = Math.min(leftLen, rightLen);
  for (let i = 0; i < limit; i += 1) {
    const leftRaw = left.prerelease[i];
    const rightRaw = right.prerelease[i];
    if (leftRaw === undefined || rightRaw === undefined) {
      break;
    }
    const leftPart = classifyPrerelease(leftRaw);
    const rightPart = classifyPrerelease(rightRaw);

    if (leftPart.kind === "numeric" && rightPart.kind === "numeric") {
      if (leftPart.value !== rightPart.value) {
        return leftPart.value < rightPart.value ? -1 : 1;
      }
      continue;
    }
    if (leftPart.kind !== rightPart.kind) {
      return leftPart.kind === "numeric" ? -1 : 1;
    }
    if (leftPart.value !== rightPart.value) {
      return leftPart.value < rightPart.value ? -1 : 1;
    }
  }

  return leftLen < rightLen ? -1 : leftLen > rightLen ? 1 : 0;
}

/** Returns `true` iff `candidate` is a canonical stable release strictly newer than `installed`. */
export function isNewerStableRelease(candidate: string, installed: string): boolean {
  if (!isCanonicalStableVersion(candidate)) {
    return false;
  }
  const next = parseSemver(candidate);
  const current = parseSemver(installed);
  if (next === undefined || current === undefined) {
    return false;
  }
  return compareSemver(next, current) > 0;
}
