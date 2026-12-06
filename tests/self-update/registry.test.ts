import { execFileSync } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_CHECK_TIMEOUT_MS,
  DEFAULT_NPM_REGISTRY,
  ENV_NPM_REGISTRY,
  fetchLatestVersion,
  MANUAL_CHECK_TIMEOUT_MS,
  MAX_DIST_TAGS_BYTES,
  MAX_NPMRC_BYTES,
  MAX_PACKUMENT_BYTES,
  normalizeRegistryUrl,
  readUserNpmrc,
  registryFromNpmrc,
  resolveRegistryUrl,
  stripTrailingSlashes,
} from "../../src/self-update/registry.js";

const posix = process.platform !== "win32";

function makeJsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return new Response(text, {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function makeStreamingResponse(
  chunks: readonly Uint8Array[],
  status = 200,
  headers: Record<string, string> = {},
  onCancel?: () => void,
): Response {
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks[index];
      index += 1;
      if (next === undefined) {
        controller.close();
      } else {
        controller.enqueue(next);
      }
    },
    cancel() {
      onCancel?.();
    },
  });
  return new Response(stream, { status, headers });
}

describe("registry constants", () => {
  it("exports the exact registry configuration constants", () => {
    expect(ENV_NPM_REGISTRY).toBe("EVALCTL_NPM_REGISTRY");
    expect(DEFAULT_NPM_REGISTRY).toBe("https://registry.npmjs.org");
    expect(DEFAULT_CHECK_TIMEOUT_MS).toBe(3_000);
    expect(MANUAL_CHECK_TIMEOUT_MS).toBe(10_000);
    expect(MAX_DIST_TAGS_BYTES).toBe(64 * 1024);
    expect(MAX_PACKUMENT_BYTES).toBe(1024 * 1024);
    expect(MAX_NPMRC_BYTES).toBe(64 * 1024);
  });
});

describe("stripTrailingSlashes", () => {
  it("strips trailing slashes in linear time without touching internal slashes", () => {
    expect(stripTrailingSlashes("")).toBe("");
    expect(stripTrailingSlashes("/")).toBe("");
    expect(stripTrailingSlashes("///")).toBe("");
    expect(stripTrailingSlashes("/npm")).toBe("/npm");
    expect(stripTrailingSlashes("/npm/sub///")).toBe("/npm/sub");
    const longInput = `/prefix/${"/".repeat(50_000)}`;
    expect(stripTrailingSlashes(longInput)).toBe("/prefix");
  });
});

describe("normalizeRegistryUrl", () => {
  it.each([
    ["https://registry.npmjs.org", "https://registry.npmjs.org"],
    ["https://registry.npmjs.org/", "https://registry.npmjs.org"],
    ["  https://Mirror.Example.org:443/npm///  ", "https://mirror.example.org/npm"],
    ["https://mirror.example.org:8443/custom/", "https://mirror.example.org:8443/custom"],
    ["http://127.0.0.1:4873/", "http://127.0.0.1:4873"],
    ["http://127.0.0.1:80/", "http://127.0.0.1"],
    ["http://localhost:4873/npm///", "http://localhost:4873/npm"],
    ["http://LOCALHOST:3000", "http://localhost:3000"],
    ["http://[::1]:4873/", "http://[::1]:4873"],
    ["https://127.0.0.1/", "https://127.0.0.1"],
  ])("accepts and normalizes %s -> %s", (raw, expected) => {
    expect(normalizeRegistryUrl(raw)).toEqual({ ok: true, url: expected });
  });

  it("rejects non-loopback http:// URLs", () => {
    for (const url of [
      "http://registry.example.com",
      "http://mirror.example.org:8080/npm",
      "http://127.0.0.1.example.com",
      "http://localhost.example.com",
    ]) {
      const res = normalizeRegistryUrl(url);
      expect(res.ok).toBe(false);
    }
  });

  it.each([undefined, "", "   "])("rejects empty input %j", (raw) => {
    const res = normalizeRegistryUrl(raw);
    expect(res.ok).toBe(false);
  });

  it("rejects control characters including before @ without leaking credentials", () => {
    const httpsPrefix = "https:";
    for (const bad of [
      "https://registry.example.com/\nfoo",
      "https://registry.example.com/\rfoo",
      "https://registry.example.com/\tfoo",
      "https://registry.example.com/\u0000foo",
      "https://registry.example.com/\u007ffoo",
      "https://registry.example.com/\u009ffoo",
      `${httpsPrefix}//user:secret-token\t@registry.example.com`,
      `${httpsPrefix}//user:secret-token\n@registry.example.com`,
    ]) {
      const res = normalizeRegistryUrl(bad);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe("registry URL contains invalid control characters");
        expect(res.reason).not.toContain("secret-token");
        expect(res.reason).not.toContain("user:");
      }
    }
  });

  it("rejects userinfo, queries, fragments, invalid schemes, and invalid ports without echoing credentials", () => {
    const credentialCases = [
      "https://user:secret-token@registry.example.com",
      "https://secret-token@registry.example.com",
      "https://@registry.example.com",
      "http://user:secret-token@127.0.0.1:4873",
      "https:///user:secret-token@registry.example.com",
      "ftp://user:secret-token@registry.example.com",
      "user:secret-token@registry.example.com",
      `https://user:${"s".repeat(300)}secret-token@registry.example.com`,
    ];
    for (const raw of credentialCases) {
      const res = normalizeRegistryUrl(raw);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).not.toContain("secret-token");
        expect(res.reason).not.toContain("user:");
      }
    }

    for (const raw of [
      "https://registry.example.com?token=1",
      "https://registry.example.com/?",
      "https://registry.example.com#section",
      "https://registry.example.com/#",
      "ftp://registry.example.com",
      "registry.example.com",
      "https://",
      "https:///path",
      "https://[bad",
      "https://registry.example.com:0",
      "https://registry.example.com:00/",
      "https://registry.example.com:65536",
      "http://127.0.0.1:0",
    ]) {
      expect(normalizeRegistryUrl(raw).ok).toBe(false);
    }
  });
});

describe("readUserNpmrc", () => {
  let homeDir: string;
  let otherCwd: string;
  let prevCwd: string;

  beforeEach(() => {
    homeDir = mkdtempSync(join(tmpdir(), "evalctl-npmrc-home-"));
    otherCwd = mkdtempSync(join(tmpdir(), "evalctl-npmrc-cwd-"));
    prevCwd = process.cwd();
  });

  afterEach(() => {
    process.chdir(prevCwd);
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(otherCwd, { recursive: true, force: true });
  });

  it("reads only $HOME/.npmrc and ignores project ./.npmrc in cwd", () => {
    writeFileSync(join(otherCwd, ".npmrc"), "registry=https://evil.example.com\n");
    process.chdir(otherCwd);

    expect(readUserNpmrc(homeDir)).toBeUndefined();

    writeFileSync(join(homeDir, ".npmrc"), "registry=https://mirror.example.org\n");
    expect(readUserNpmrc(homeDir)).toBe("registry=https://mirror.example.org\n");
  });

  it("returns undefined on empty homeDir, directory, or invalid UTF-8", () => {
    expect(readUserNpmrc("")).toBeUndefined();
    expect(readUserNpmrc("   ")).toBeUndefined();

    mkdirSync(join(homeDir, ".npmrc"));
    expect(readUserNpmrc(homeDir)).toBeUndefined();

    const badUtf8Home = mkdtempSync(join(tmpdir(), "evalctl-npmrc-badutf8-"));
    try {
      writeFileSync(join(badUtf8Home, ".npmrc"), Buffer.from([0xff, 0xfe, 0x00]));
      expect(readUserNpmrc(badUtf8Home)).toBeUndefined();
    } finally {
      rmSync(badUtf8Home, { recursive: true, force: true });
    }
  });

  it("enforces MAX_NPMRC_BYTES cap", () => {
    const exactContent = `# ${"a".repeat(MAX_NPMRC_BYTES - 2)}`;
    expect(Buffer.byteLength(exactContent, "utf8")).toBe(MAX_NPMRC_BYTES);
    writeFileSync(join(homeDir, ".npmrc"), exactContent);
    expect(readUserNpmrc(homeDir)).toBe(exactContent);

    writeFileSync(join(homeDir, ".npmrc"), `${exactContent}x`);
    expect(readUserNpmrc(homeDir)).toBeUndefined();
  });

  it.skipIf(!posix)("refuses symlinked .npmrc", () => {
    const target = join(otherCwd, "real.npmrc");
    writeFileSync(target, "registry=https://mirror.example.org\n");
    symlinkSync(target, join(homeDir, ".npmrc"));
    expect(readUserNpmrc(homeDir)).toBeUndefined();
  });

  it.skipIf(!posix)("refuses FIFO .npmrc without blocking", () => {
    const fifoPath = join(homeDir, ".npmrc");
    try {
      execFileSync("mkfifo", [fifoPath], { stdio: "ignore" });
    } catch {
      return;
    }
    expect(readUserNpmrc(homeDir)).toBeUndefined();
  });
});

describe("registryFromNpmrc", () => {
  it("parses plain, quoted, spaced, and commented lines with last-wins semantics", () => {
    const content = [
      "",
      "# comment line",
      "; semicolon comment",
      "not-a-kv-line",
      "@scope:registry=https://scoped.example.com",
      "always-auth=true",
      "registry=https://first.example.com",
      'registry = "https://second.example.org" # double quoted with comment',
      "registry = 'https://mirror.example.org/npm' ; single quoted with comment",
    ].join("\r\n");

    expect(registryFromNpmrc(content)).toBe("https://mirror.example.org/npm");
  });

  it("strips unquoted inline # and ; comments while preserving characters inside matching quotes", () => {
    expect(registryFromNpmrc("registry=https://mirror.example.org # inline comment")).toBe("https://mirror.example.org");
    expect(registryFromNpmrc("registry=https://mirror.example.org/;inline comment")).toBe("https://mirror.example.org/");
    expect(registryFromNpmrc("registry=https://mirror.example.org ;inline comment")).toBe("https://mirror.example.org");
    expect(registryFromNpmrc('registry="https://mirror.example.org#frag" # comment')).toBe("https://mirror.example.org#frag");
    expect(registryFromNpmrc("registry='https://mirror.example.org/;semi' ; comment")).toBe("https://mirror.example.org/;semi");
    // Mismatched quotes are not stripped
    expect(registryFromNpmrc(`registry="https://mirror.example.org'`)).toBe(`"https://mirror.example.org'`);
  });

  it("ignores empty registry assignments and commented-out lines", () => {
    expect(registryFromNpmrc("# registry=https://mirror.example.org\n; registry=https://mirror.example.org\n")).toBeUndefined();
    expect(registryFromNpmrc('registry=\nregistry=""\nregistry=   # comment\n')).toBeUndefined();
    expect(registryFromNpmrc("registry=https://mirror.example.org\nregistry=\n")).toBe("https://mirror.example.org");
  });
});

describe("resolveRegistryUrl", () => {
  it("follows precedence EVALCTL_NPM_REGISTRY > $HOME/.npmrc > default and ignores ambient npm_config_registry", () => {
    expect(
      resolveRegistryUrl(
        {
          npm_config_registry: "https://evil.example.com",
          NPM_CONFIG_REGISTRY: "https://evil.example.com",
        },
        undefined,
      ),
    ).toEqual({
      url: DEFAULT_NPM_REGISTRY,
      source: "default",
    });

    expect(
      resolveRegistryUrl(
        {
          npm_config_registry: "https://evil.example.com",
          [ENV_NPM_REGISTRY]: "",
        },
        "registry=https://mirror.example.org/",
      ),
    ).toEqual({
      url: "https://mirror.example.org",
      source: "npmrc",
    });

    expect(
      resolveRegistryUrl(
        {
          [ENV_NPM_REGISTRY]: "https://registry.example.com/custom/",
          npm_config_registry: "https://evil.example.com",
        },
        "registry=https://mirror.example.org/",
      ),
    ).toEqual({
      url: "https://registry.example.com/custom",
      source: "env",
    });
  });

  it("signals an explicit error and falls back to default when EVALCTL_NPM_REGISTRY is invalid", () => {
    const res = resolveRegistryUrl(
      { [ENV_NPM_REGISTRY]: "http://user:secret-pw@mirror.example.org" },
      "registry=https://mirror.example.org/",
    );
    expect(res.url).toBe(DEFAULT_NPM_REGISTRY);
    expect(res.source).toBe("env");
    expect(res.error).toBeDefined();
    expect(res.error).not.toContain("secret-pw");
  });

  it("signals an explicit error and falls back to default when $HOME/.npmrc registry is invalid", () => {
    const res = resolveRegistryUrl({}, "registry=http://mirror.example.org");
    expect(res.url).toBe(DEFAULT_NPM_REGISTRY);
    expect(res.source).toBe("npmrc");
    expect(res.error).toBeDefined();
    expect(res.error).toContain("HTTPS");
  });
});

describe("fetchLatestVersion", () => {
  it("rejects empty or dot-segment package names and invalid registry URLs before making network requests", async () => {
    let called = false;
    const fetchImpl: typeof fetch = () => {
      called = true;
      return Promise.resolve(makeJsonResponse({ latest: "1.0.0" }));
    };

    for (const badName of ["   ", ".", "..", " .. "]) {
      const badPkg = await fetchLatestVersion(badName, "https://registry.npmjs.org", { fetchImpl });
      expect(badPkg).toEqual({ ok: false, reason: "package name is invalid" });
      expect(called).toBe(false);
    }

    const badReg = await fetchLatestVersion("evalctl", "http://user:pw@mirror.example.org", { fetchImpl });
    expect(badReg.ok).toBe(false);
    if (!badReg.ok) {
      expect(badReg.reason).not.toContain("pw");
    }
    expect(called).toBe(false);
  });

  it("fetches dist-tags in Stage 1 with manual redirects, Accept, and User-Agent headers", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;

    const fetchImpl: typeof fetch = (input, init) => {
      capturedUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      capturedInit = init;
      return Promise.resolve(makeJsonResponse({ latest: "0.2.0", next: "0.3.0-beta.1" }));
    };

    const res = await fetchLatestVersion("evalctl", "https://registry.example.com/npm/", {
      fetchImpl,
      userAgent: "evalctl-test/1.0",
    });

    expect(res).toEqual({ ok: true, version: "0.2.0" });
    expect(capturedUrl).toBe("https://registry.example.com/npm/-/package/evalctl/dist-tags");
    expect(capturedInit?.method).toBe("GET");
    expect(capturedInit?.redirect).toBe("manual");
    expect(capturedInit?.signal).toBeInstanceOf(AbortSignal);
    expect(capturedInit?.headers).toEqual({
      Accept: "application/json",
      "User-Agent": "evalctl-test/1.0",
    });
  });

  it("encodes scoped package names in registry URLs", async () => {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = (input) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      urls.push(u);
      if (u.endsWith("/dist-tags")) {
        return Promise.resolve(new Response("not found", { status: 404 }));
      }
      return Promise.resolve(makeJsonResponse({ "dist-tags": { latest: "1.2.3" } }));
    };

    const res = await fetchLatestVersion("@scope/pkg", "https://registry.example.com", { fetchImpl });
    expect(res).toEqual({ ok: true, version: "1.2.3" });
    expect(urls).toEqual([
      "https://registry.example.com/-/package/%40scope%2Fpkg/dist-tags",
      "https://registry.example.com/%40scope%2Fpkg",
    ]);
  });

  it("refuses 3xx redirects, cancels body, and never falls back to Stage 2", async () => {
    for (const status of [301, 302, 307, 308]) {
      let canceled = false;
      let calls = 0;
      const fetchImpl: typeof fetch = () => {
        calls += 1;
        return Promise.resolve(
          makeStreamingResponse([Buffer.from("redirect body")], status, { Location: "https://evil.example.com" }, () => {
            canceled = true;
          }),
        );
      };

      const res = await fetchLatestVersion("evalctl", "https://registry.example.com", { fetchImpl });
      expect(calls).toBe(1);
      expect(canceled).toBe(true);
      expect(res).toEqual({
        ok: false,
        status,
        reason: "registry redirected (redirects are refused)",
      });
    }
  });

  it("refuses 3xx redirects on Stage 2 packument fallback and cancels body", async () => {
    let stage2Canceled = false;
    let stage = 0;
    const fetchImpl: typeof fetch = () => {
      stage += 1;
      if (stage === 1) {
        return Promise.resolve(new Response(null, { status: 404 }));
      }
      return Promise.resolve(
        makeStreamingResponse([Buffer.from("redirect")], 302, { Location: "https://evil.example.com" }, () => {
          stage2Canceled = true;
        }),
      );
    };

    const res = await fetchLatestVersion("evalctl", "https://registry.example.com", { fetchImpl });
    expect(stage).toBe(2);
    expect(stage2Canceled).toBe(true);
    expect(res).toEqual({
      ok: false,
      status: 302,
      reason: "registry redirected (redirects are refused)",
    });
  });

  it("falls back to Stage 2 packument on non-2xx/non-3xx (e.g. 404) using the exact same shared signal", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const accepts: string[] = [];

    const fetchImpl: typeof fetch = (_input, init) => {
      signals.push(init?.signal ?? undefined);
      const headers = init?.headers as Record<string, string> | undefined;
      accepts.push(headers?.["Accept"] ?? "");
      if (signals.length === 1) {
        return Promise.resolve(new Response("<html>Not Found</html>", { status: 404 }));
      }
      return Promise.resolve(makeJsonResponse({ name: "evalctl", "dist-tags": { latest: "2.3.4" } }));
    };

    const res = await fetchLatestVersion("evalctl", "https://mirror.example.org", { fetchImpl });
    expect(res).toEqual({ ok: true, version: "2.3.4" });
    expect(signals).toHaveLength(2);
    expect(signals[0]).toBeDefined();
    expect(signals[0]).toBe(signals[1]);
    expect(accepts).toEqual(["application/json", "application/vnd.npm.install-v1+json"]);
  });

  it("rejects Stage 1 Content-Length over cap, cancels body early, and skips Stage 2", async () => {
    let calls = 0;
    let canceled = false;
    const fetchImpl: typeof fetch = () => {
      calls += 1;
      return Promise.resolve(
        makeStreamingResponse(
          [Buffer.from('{"latest":"1.0.0"}')],
          200,
          { "Content-Length": String(MAX_DIST_TAGS_BYTES + 1) },
          () => {
            canceled = true;
          },
        ),
      );
    };

    const res = await fetchLatestVersion("evalctl", "https://registry.example.com", { fetchImpl });
    expect(calls).toBe(1);
    expect(canceled).toBe(true);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBeUndefined();
      expect(res.reason).toContain("exceeded");
    }
  });

  it("cancels streamed response immediately when chunks exceed cap even if Content-Length is missing or lies", async () => {
    let canceled = false;
    let pulls = 0;
    const chunk = Buffer.alloc(1024, 97); // "a" * 1024
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(chunk);
      },
      cancel() {
        canceled = true;
      },
    });
    let calls = 0;
    const fetchImpl: typeof fetch = () => {
      calls += 1;
      return Promise.resolve(new Response(stream, { status: 200, headers: { "Content-Length": "16" } }));
    };

    const res = await fetchLatestVersion("evalctl", "https://registry.example.com", {
      fetchImpl,
      maxDistTagsBytes: 2048,
    });
    expect(calls).toBe(1);
    expect(canceled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(4);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBeUndefined();
      expect(res.reason).toContain("2048");
    }
  });

  it("enforces Stage 2 packument byte cap", async () => {
    let stage = 0;
    let canceled = false;
    const fetchImpl: typeof fetch = () => {
      stage += 1;
      if (stage === 1) {
        return Promise.resolve(new Response(null, { status: 404 }));
      }
      return Promise.resolve(
        makeStreamingResponse(
          [Buffer.alloc(2048, 120), Buffer.alloc(2048, 120)],
          200,
          {},
          () => {
            canceled = true;
          },
        ),
      );
    };

    const res = await fetchLatestVersion("evalctl", "https://registry.example.com", {
      fetchImpl,
      maxPackumentBytes: 1024,
    });
    expect(stage).toBe(2);
    expect(canceled).toBe(true);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBeUndefined();
    }
  });

  it("does not fall back to Stage 2 when Stage 1 fails on invalid JSON, invalid UTF-8, empty body, or network error", async () => {
    for (const response of [
      makeJsonResponse("{invalid-json", 200),
      new Response(Buffer.from([0xff, 0xfe, 0xfd]), { status: 200 }),
      makeJsonResponse("[]", 200),
      new Response(null, { status: 200 }),
    ]) {
      let calls = 0;
      const res = await fetchLatestVersion("evalctl", "https://registry.example.com", {
        fetchImpl: () => {
          calls += 1;
          return Promise.resolve(response);
        },
      });
      expect(calls).toBe(1);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.status).toBeUndefined();
      }
    }

    let netCalls = 0;
    const netRes = await fetchLatestVersion("evalctl", "https://registry.example.com", {
      fetchImpl: () => {
        netCalls += 1;
        return Promise.reject(
          new Error("connect failed to https://user:pw@registry.example.com\nline2", {
            cause: new Error("ECONNREFUSED"),
          }),
        );
      },
    });
    expect(netCalls).toBe(1);
    expect(netRes.ok).toBe(false);
    if (!netRes.ok) {
      expect(netRes.status).toBeUndefined();
      expect(netRes.reason).not.toContain("pw");
      expect(netRes.reason).not.toContain("user:");
      expect(netRes.reason).not.toContain("\n");
      expect(netRes.reason).toContain("***@registry.example.com");
      expect(netRes.reason).toContain("ECONNREFUSED");
    }
  });

  it("returns HTTP status when Stage 2 packument also returns non-2xx", async () => {
    let calls = 0;
    const res = await fetchLatestVersion("evalctl", "https://registry.example.com", {
      fetchImpl: () => {
        calls += 1;
        return Promise.resolve(new Response(null, { status: calls === 1 ? 404 : 503 }));
      },
    });
    expect(calls).toBe(2);
    expect(res).toEqual({
      ok: false,
      status: 503,
      reason: "registry returned HTTP 503",
    });
  });

  it("rejects non-canonical or missing latest versions in Stage 1 and Stage 2 and checks Object.hasOwn", async () => {
    const badStage1Payloads: unknown[] = [
      {},
      { latest: "1.2.3-beta.1" },
      { latest: "v1.2.3" },
      { latest: "1.2.3+build.1" },
      { latest: " 1.2.3 " },
      { latest: 123 },
      JSON.parse('{"__proto__":{"latest":"9.9.9"}}'),
    ];
    for (const payload of badStage1Payloads) {
      let calls = 0;
      const res = await fetchLatestVersion("evalctl", "https://registry.example.com", {
        fetchImpl: () => {
          calls += 1;
          return Promise.resolve(makeJsonResponse(payload));
        },
      });
      expect(calls).toBe(1);
      expect(res.ok).toBe(false);
    }

    const badStage2Payloads: unknown[] = [
      {},
      { "dist-tags": {} },
      { "dist-tags": { latest: "2.0.0-rc.1" } },
      JSON.parse('{"dist-tags":{"__proto__":{"latest":"9.9.9"}}}'),
    ];
    for (const payload of badStage2Payloads) {
      let calls = 0;
      const res = await fetchLatestVersion("evalctl", "https://registry.example.com", {
        fetchImpl: () => {
          calls += 1;
          if (calls === 1) {
            return Promise.resolve(new Response(null, { status: 404 }));
          }
          return Promise.resolve(makeJsonResponse(payload));
        },
      });
      expect(calls).toBe(2);
      expect(res.ok).toBe(false);
    }
  });

  it("shares a single timeout across Stage 1 -> Stage 2 fallback", async () => {
    let calls = 0;
    const fetchImpl: typeof fetch = (_input, init) => {
      calls += 1;
      return new Promise((resolve, reject) => {
        const delayMs = calls === 1 ? 40 : 120;
        const timer = setTimeout(() => {
          resolve(calls === 1 ? new Response(null, { status: 404 }) : makeJsonResponse({ "dist-tags": { latest: "1.0.0" } }));
        }, delayMs);
        init?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(init.signal?.reason ?? new Error("aborted"));
          },
          { once: true },
        );
      });
    };

    const res = await fetchLatestVersion("evalctl", "https://registry.example.com", {
      fetchImpl,
      timeoutMs: 75,
    });
    expect(calls).toBe(2);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.status).toBeUndefined();
    }
  });

  it("sanitizes long and credential-bearing failure reasons to <= 240 chars on one line", async () => {
    const longSecretUrl = `https://user:${"s".repeat(260)}@registry.example.com`;
    const res = await fetchLatestVersion("evalctl", "https://registry.example.com", {
      fetchImpl: () => Promise.reject(new Error(`error\n\tfor ${longSecretUrl} ${"z".repeat(260)}`)),
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(Array.from(res.reason).length).toBeLessThanOrEqual(240);
      expect(res.reason).not.toMatch(/[\r\n\t]/);
      expect(res.reason).not.toContain("sssss");
      expect(res.reason).not.toContain("user:");
      expect(res.reason).toContain("***@registry.example.com");
    }
  });

  it("works end-to-end against a real loopback HTTP server", async () => {
    let mode: "dist-tags" | "fallback" | "redirect" = "dist-tags";
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (mode === "redirect") {
        res.writeHead(302, { Location: "https://registry.example.com/other" });
        res.end("redirect");
        return;
      }
      if (req.url === "/-/package/evalctl/dist-tags") {
        if (mode === "dist-tags") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ latest: "0.1.6" }));
          return;
        }
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      if (req.url === "/evalctl") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ name: "evalctl", "dist-tags": { latest: "0.1.7" } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    try {
      const addr = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      mode = "dist-tags";
      expect(await fetchLatestVersion("evalctl", baseUrl)).toEqual({ ok: true, version: "0.1.6" });

      mode = "fallback";
      expect(await fetchLatestVersion("evalctl", baseUrl)).toEqual({ ok: true, version: "0.1.7" });

      mode = "redirect";
      expect(await fetchLatestVersion("evalctl", baseUrl)).toEqual({
        ok: false,
        status: 302,
        reason: "registry redirected (redirects are refused)",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
