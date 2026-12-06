import { describe, expect, it } from "vitest";
import type { InstallLocation } from "../../src/self-update/install-location.js";
import {
  CI_ENV_VARS,
  DEFAULT_CHECK_INTERVAL_MINUTES,
  ENV_AUTO_UPDATE,
  ENV_DEBUG,
  ENV_UPDATE_INTERVAL,
  EXCLUDED_AUTO_COMMANDS,
  isTruthyFlag,
  parsePolicy,
  REEXEC_MARKER_ENV,
  resolveCheckIntervalMs,
  resolveUpdatePolicy,
  SELF_UPDATE_COMMAND,
} from "../../src/self-update/policy.js";

const WRITABLE_NPM: InstallLocation = {
  kind: "npm-global",
  packageDirectory: "/usr/local/lib/node_modules/evalctl",
  prefix: "/usr/local",
  writable: true,
  detail: "npm global prefix /usr/local",
};

const READONLY_NPM: InstallLocation = {
  ...WRITABLE_NPM,
  writable: false,
};

describe("policy constants", () => {
  it("exports the exact environment variable names, command names, and sets", () => {
    expect(ENV_AUTO_UPDATE).toBe("EVALCTL_AUTO_UPDATE");
    expect(ENV_UPDATE_INTERVAL).toBe("EVALCTL_UPDATE_INTERVAL_MINUTES");
    expect(ENV_DEBUG).toBe("EVALCTL_DEBUG");
    expect(REEXEC_MARKER_ENV).toBe("EVALCTL_SELF_UPDATE_REEXEC");
    expect(SELF_UPDATE_COMMAND).toBe("self-update");
    expect(DEFAULT_CHECK_INTERVAL_MINUTES).toBe(60);
    expect([...EXCLUDED_AUTO_COMMANDS]).toEqual([
      "self-update",
      "skill sync",
      "login",
      "logout",
      "tokens revoke",
      "tokens revoke-all",
    ]);
    expect(CI_ENV_VARS).toEqual(["CI", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "TF_BUILD", "JENKINS_URL", "CIRCLECI"]);
  });
});

describe("parsePolicy", () => {
  it.each([
    ["on", "on"],
    ["1", "on"],
    ["true", "on"],
    ["yes", "on"],
    ["auto", "on"],
    ["always", "on"],
    ["  On ", "on"],
    ["notify", "notify"],
    ["check", "notify"],
    [" NOTIFY ", "notify"],
    ["off", "off"],
    ["0", "off"],
    ["false", "off"],
    ["no", "off"],
    ["never", "off"],
    ["disabled", "off"],
    ["  Disabled ", "off"],
  ] as const)("maps %j -> %j", (raw, expected) => {
    expect(parsePolicy(raw)).toBe(expected);
  });

  it.each([[undefined], [""], ["   "], ["unknown"], ["2"]])("returns undefined for %j", (raw) => {
    expect(parsePolicy(raw)).toBeUndefined();
  });
});

describe("isTruthyFlag", () => {
  it.each([[undefined], [""], ["   "], ["0"], ["false"], ["FALSE"], ["no"], ["off"], [" Off "]])(
    "returns false for %j",
    (raw) => {
      expect(isTruthyFlag(raw)).toBe(false);
    },
  );

  it.each([["1"], ["true"], ["yes"], ["on"], ["anything"]])("returns true for %j", (raw) => {
    expect(isTruthyFlag(raw)).toBe(true);
  });
});

describe("resolveCheckIntervalMs", () => {
  it("uses default 60 minutes when unset or empty/whitespace", () => {
    const defaultMs = DEFAULT_CHECK_INTERVAL_MINUTES * 60_000;
    expect(resolveCheckIntervalMs({})).toBe(defaultMs);
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL]: "" })).toBe(defaultMs);
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL]: "   " })).toBe(defaultMs);
  });

  it("parses valid non-negative minutes including 0 and fractional values", () => {
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL]: "0" })).toBe(0);
    expect(Object.is(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL]: "-0" }), 0)).toBe(true);
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL]: "15" })).toBe(900_000);
    expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL]: " 0.5 " })).toBe(30_000);
  });

  it("falls back to default for negative, non-numeric, infinite, or overflowing intervals", () => {
    const defaultMs = DEFAULT_CHECK_INTERVAL_MINUTES * 60_000;
    for (const bad of ["-1", "NaN", "Infinity", "abc", "1e20"]) {
      expect(resolveCheckIntervalMs({ [ENV_UPDATE_INTERVAL]: bad })).toBe(defaultMs);
    }
  });
});

describe("resolveUpdatePolicy", () => {
  it("enforces REEXEC_MARKER_ENV even when EVALCTL_AUTO_UPDATE=on", () => {
    expect(
      resolveUpdatePolicy({
        env: { [REEXEC_MARKER_ENV]: "1", [ENV_AUTO_UPDATE]: "on" },
        location: WRITABLE_NPM,
      }),
    ).toEqual({
      policy: "off",
      reason: "already re-executed after an update",
      explicit: false,
    });
  });

  it("skips during --dry-run unless manual", () => {
    expect(
      resolveUpdatePolicy({
        env: { [ENV_AUTO_UPDATE]: "on" },
        location: WRITABLE_NPM,
        dryRun: true,
      }),
    ).toEqual({
      policy: "off",
      reason: "skipped during --dry-run",
      explicit: false,
    });
  });

  it("skips excluded commands in automatic mode even with EVALCTL_AUTO_UPDATE=on, but allows manual", () => {
    for (const cmd of EXCLUDED_AUTO_COMMANDS) {
      expect(
        resolveUpdatePolicy({
          env: { [ENV_AUTO_UPDATE]: "on" },
          location: WRITABLE_NPM,
          commandPath: cmd,
        }),
      ).toEqual({
        policy: "off",
        reason: "excluded command",
        explicit: false,
      });
    }

    expect(
      resolveUpdatePolicy({
        env: { [REEXEC_MARKER_ENV]: "1" },
        location: WRITABLE_NPM,
        commandPath: SELF_UPDATE_COMMAND,
        dryRun: true,
        manual: true,
      }),
    ).toEqual({
      policy: "on",
      reason: "requested explicitly",
      explicit: true,
    });
  });

  it("honors explicit EVALCTL_AUTO_UPDATE=off in auto mode, while manual ignores it", () => {
    expect(
      resolveUpdatePolicy({
        env: { [ENV_AUTO_UPDATE]: "never" },
        location: WRITABLE_NPM,
      }),
    ).toEqual({
      policy: "off",
      reason: "disabled by EVALCTL_AUTO_UPDATE",
      explicit: true,
    });

    expect(
      resolveUpdatePolicy({
        env: { [ENV_AUTO_UPDATE]: "off" },
        location: WRITABLE_NPM,
        manual: true,
      }),
    ).toEqual({
      policy: "on",
      reason: "requested explicitly",
      explicit: true,
    });
  });

  it("disables implicitly on NO_UPDATE_NOTIFIER, CI vars, NODE_ENV=test, and VITEST unless overridden", () => {
    expect(resolveUpdatePolicy({ env: { NO_UPDATE_NOTIFIER: "1" }, location: WRITABLE_NPM }).policy).toBe("off");
    expect(resolveUpdatePolicy({ env: { NO_UPDATE_NOTIFIER: "0" }, location: WRITABLE_NPM }).policy).toBe("on");

    for (const ciVar of CI_ENV_VARS) {
      expect(resolveUpdatePolicy({ env: { [ciVar]: "1" }, location: WRITABLE_NPM })).toMatchObject({
        policy: "off",
        explicit: false,
      });
      expect(resolveUpdatePolicy({ env: { [ciVar]: "false" }, location: WRITABLE_NPM }).policy).toBe("on");
    }

    expect(resolveUpdatePolicy({ env: { NODE_ENV: "test" }, location: WRITABLE_NPM }).policy).toBe("off");
    expect(resolveUpdatePolicy({ env: { NODE_ENV: "production" }, location: WRITABLE_NPM }).policy).toBe("on");
    expect(resolveUpdatePolicy({ env: { VITEST: "true" }, location: WRITABLE_NPM }).policy).toBe("off");
    expect(resolveUpdatePolicy({ env: { VITEST: "0" }, location: WRITABLE_NPM }).policy).toBe("on");

    // Explicit opt-in overrides implicit CI/test opt-outs
    expect(
      resolveUpdatePolicy({
        env: { CI: "1", VITEST: "true", NO_UPDATE_NOTIFIER: "1", [ENV_AUTO_UPDATE]: "on" },
        location: WRITABLE_NPM,
      }),
    ).toEqual({
      policy: "on",
      reason: "set by EVALCTL_AUTO_UPDATE",
      explicit: true,
    });

    expect(
      resolveUpdatePolicy({
        env: { CI: "1", VITEST: "true", NO_UPDATE_NOTIFIER: "1", [ENV_AUTO_UPDATE]: "notify" },
        location: WRITABLE_NPM,
      }),
    ).toEqual({
      policy: "notify",
      reason: "set by EVALCTL_AUTO_UPDATE",
      explicit: true,
    });
  });

  it("forces off for local, npx, and unknown locations in both auto and manual modes", () => {
    const blocked: InstallLocation[] = [
      { kind: "local", writable: false, detail: "running from source checkout" },
      { kind: "npx", writable: false, detail: "ephemeral runner" },
      { kind: "unknown", writable: false, detail: "binary path is unavailable" },
    ];
    for (const loc of blocked) {
      for (const manual of [false, true]) {
        expect(
          resolveUpdatePolicy({
            env: { [ENV_AUTO_UPDATE]: "on" },
            location: loc,
            manual,
          }),
        ).toEqual({
          policy: "off",
          reason: loc.detail,
          explicit: false,
        });
      }
    }
  });

  it("downgrades non-writable upgradable locations to notify in both auto and manual modes", () => {
    for (const manual of [false, true]) {
      expect(
        resolveUpdatePolicy({
          env: { [ENV_AUTO_UPDATE]: "on" },
          location: READONLY_NPM,
          manual,
        }),
      ).toEqual({
        policy: "notify",
        reason: "install directory is not writable by this user",
        explicit: false,
      });
    }
  });

  it("honors explicit notify/on and defaults to on for writable upgradable locations", () => {
    expect(
      resolveUpdatePolicy({
        env: { [ENV_AUTO_UPDATE]: "check" },
        location: WRITABLE_NPM,
        commandPath: "runs list",
      }),
    ).toEqual({
      policy: "notify",
      reason: "set by EVALCTL_AUTO_UPDATE",
      explicit: true,
    });

    expect(
      resolveUpdatePolicy({
        env: {},
        location: WRITABLE_NPM,
        commandPath: "runs list",
      }),
    ).toEqual({
      policy: "on",
      reason: "default",
      explicit: false,
    });
  });
});
