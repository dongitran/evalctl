import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALLOWED_EMAIL_DOMAINS,
  ALLOWED_EMAILS,
  ALLOWED_HOSTS,
  decodeText,
  fold,
  isAiToolPath,
  loadDenylist,
  main,
  maskPath,
  parseDenylist,
  readTarball,
  scanDenylist,
  scanGitLog,
  scanLockfile,
  scanPath,
  scanText,
  tarballFiles,
} from "../scripts/check-neutrality.mjs";

// Every string the guard must flag is assembled at run time. This file is itself scanned by the guard, so it
// may not contain a single one of them literally.
const url = (host: string, path = "/x"): string => `${"https:"}//${host}${path}`;
const plainUrl = (host: string): string => `${"http:"}//${host}`;
const ip = (...octets: number[]): string => octets.join(".");
const email = (user: string, domain: string): string => `${user}${"@"}${domain}`;
const homePath = (...parts: string[]): string => ["", "home", ...parts].join("/");
const ai = (...parts: string[]): string => parts.join("");
const ipv6 = (...parts: string[]): string => `[${parts.join(":")}]`;
const foreignHost = (): string => ["intranet", "test-host", "net"].join(".");
const foreignMail = (): string => ["mail", "test-corp", "net"].join(".");
const rules = (text: string): string[] => scanText(text, "f.txt").map((item) => String(item.rule));

describe("scanText", () => {
  it("reports where a value was found, but keeps it apart from the message", () => {
    const address = ip(10, 2, 3, 4);
    expect(scanText(`clean\r\nstill clean\n${address}`, "f.txt")).toEqual([{ rule: "ipv4", path: "f.txt", line: 3, value: address }]);
    expect(scanText("nothing to see\n", "f.txt")).toEqual([]);
    expect(scanText("", "f.txt")).toEqual([]);
  });

  describe("IPv4 addresses", () => {
    it.each([[ip(10, 1, 2, 3)], [ip(192, 168, 1, 10)], [ip(8, 8, 8, 8)], [ip(172, 16, 0, 1)]])("flags %s", (address) => {
      expect(rules(`host ${address}:8080`)).toEqual(["ipv4"]);
    });

    it("lets loopback, unspecified and broadcast addresses through", () => {
      expect(rules("127.0.0.1 127.1.2.3 0.0.0.0 255.255.255.255")).toEqual([]);
    });

    it("ignores numbers that are not addresses", () => {
      expect(rules(ip(999, 1, 1, 1))).toEqual([]);
      expect(rules("1.2.3.4.5")).toEqual([]);
      expect(rules("v10.1.2.3")).toEqual([]);
      expect(rules("version 1.2.3")).toEqual([]);
    });
  });

  describe("URLs", () => {
    it("flags a host that is not on the allowed list", () => {
      expect(rules(url(foreignHost()))).toEqual(["url-host"]);
      expect(rules(plainUrl(`${foreignHost()}:8080/path`))).toEqual(["url-host"]);
    });

    it.each(ALLOWED_HOSTS)("allows %s and its subdomains", (host) => {
      expect(rules(url(host))).toEqual([]);
      if (!/^[\d[]/.test(host)) {
        expect(rules(url(`sub.${host}`))).toEqual([]);
        expect(rules(url(host.toUpperCase()))).toEqual([]);
      }
    });

    it("allows a port, a path with a query, and trailing punctuation", () => {
      expect(rules(url("example.com:8443", "/a/b?c=d#e"))).toEqual([]);
      expect(rules(`see (${url("example.com")}).`)).toEqual([]);
      expect(rules(`"${url("eval.example.com")}",`)).toEqual([]);
    });

    it("is not fooled by a look-alike host or by user information", () => {
      expect(rules(url(`example.com.${foreignHost()}`))).toEqual(["url-host"]);
      expect(rules(url(`not${"example.com"}`))).toEqual(["url-host"]);
      // Read as an address at the other host, too, which is just as unwelcome.
      expect(rules(url(`example.com@${foreignHost()}`))).toEqual(["url-host", "email"]);
      expect(rules(url(`user:pw@${foreignHost()}`))).toEqual(["url-host", "email"]);
      expect(rules(url(`${foreignHost()}@example.com`))).toEqual([]);
    });

    it("flags a link without a scheme, but not a comment or a glued path", () => {
      expect(rules(`<script src="//${foreignHost()}/x.js">`)).toEqual(["url-host"]);
      expect(rules(`see //${foreignHost()}/x`)).toEqual(["url-host"]);
      expect(rules("//eval.example.com/x")).toEqual([]);
      expect(rules("// a comment about things.")).toEqual([]);
      expect(rules("a//b.txt and C://x and https://example.com//double")).toEqual([]);
      expect(rules("see //registry.npmjs.org/x")).toEqual([]);
      expect(rules(String.raw`if (/^https?:\/\//i.test(text)) {`)).toEqual([]);
    });

    it("skips placeholders it cannot judge", () => {
      expect(rules(url("${host}"))).toEqual([]);
      expect(rules(url("*.test-corp"))).toEqual([]);
      expect(rules(url("<host>"))).toEqual([]);
      expect(rules(url("%s"))).toEqual([]);
      expect(rules(url("%HOST%"))).toEqual([]);
    });

    it("allows bracketed loopback IPv6 and blocks non-loopback or zoned IPv6 hosts", () => {
      expect(rules(plainUrl("[::1]:8080/"))).toEqual([]);
      expect(rules(`see ${plainUrl("[::1]")}.`)).toEqual([]);
      expect(rules(`see ${plainUrl("[::1]:8080")}.`)).toEqual([]);
      expect(rules("//[::1]:8080/x")).toEqual([]);
      expect(rules(plainUrl(`${ipv6("fe80", "", "1%eth0")}/`))).toEqual(["url-host"]);
      expect(rules(plainUrl(`${ipv6("fe80", "", "1%25eth0")}:8080/`))).toEqual(["url-host"]);
      expect(rules(plainUrl(`${ipv6("fe80", "", "1%eth-0_1~a")}/`))).toEqual(["url-host"]);
      expect(rules(plainUrl(`${ipv6("2001", "db8", "", "1")}/`))).toEqual(["url-host"]);
      expect(rules(plainUrl(`${ipv6("2001", "DB8", "", "1")}:9000/api`))).toEqual(["url-host"]);
      expect(rules(plainUrl(`${ipv6("", "1%eth0")}/`))).toEqual(["url-host"]);
      expect(rules(`//${ipv6("2001", "db8", "", "1")}/x`)).toEqual(["url-host"]);
      expect(rules(`//${ipv6("fe80", "", "1%eth0")}/x`)).toEqual(["url-host"]);
      expect(rules("//[note] and // [2001:db8::1]")).toEqual([]);
    });

    it("is not bypassed by IPv6 suffixes, userinfo before IPv6, percent-encoded hosts, or IPv4 subdomains", () => {
      expect(rules(plainUrl(`[::1].${foreignHost()}/`))).toEqual(["url-host"]);
      expect(rules(plainUrl(`user:pw@${ipv6("2001", "db8", "", "1")}/`))).toEqual(["url-host"]);
      expect(rules(url(`${"evil"}%2e${"net"}`))).toEqual(["url-host"]);
      expect(rules(url(`sub.${ip(127, 0, 0, 1)}`))).toEqual(["url-host"]);
      expect(rules(url("github.com", "/dongitran/evalctl/../../other/repo"))).toEqual(["url-host"]);
    });
  });

  describe("email addresses", () => {
    it("flags an address at another domain", () => {
      expect(rules(`contact ${email("someone", foreignMail())}`)).toEqual(["email"]);
      expect(rules(email("qa", "notexample.com"))).toEqual(["email"]);
    });

    it.each(ALLOWED_EMAIL_DOMAINS)("allows %s and subdomains", (domain) => {
      expect(rules(email("qa", domain))).toEqual([]);
      expect(rules(email("dev.team+tag", `mail.${domain}`))).toEqual([]);
    });
  });

  describe("home directories", () => {
    it("flags a Unix or macOS home path and a Windows profile path", () => {
      expect(rules(`cd ${homePath("someone", "project")}`)).toEqual(["home-path"]);
      expect(rules(["", "Users", "someone"].join("/"))).toEqual(["home-path"]);
      expect(rules(["C:", "Users", "someone", "dev"].join("\\"))).toEqual(["home-path"]);
      expect(rules(["D:", "Users", "someone"].join("/"))).toEqual(["home-path"]);
      expect(rules(`PATH=/bin:${homePath("someone", "bin")}`)).toEqual(["home-path"]);
    });

    it("flags the other spellings of a profile: a WSL mount, the root account, a forward-slash drive path", () => {
      expect(rules(["", "mnt", "c", "Users", "someone", "Downloads"].join("/"))).toEqual(["home-path"]);
      expect(rules(["", "root", ".ssh"].join("/"))).toEqual(["home-path"]);
      expect(rules(["C:", "", "Users", "", "someone"].join("\\"))).toEqual(["home-path"]);
      expect(rules(["c:", "Users", "someone", "x"].join("/"))).toEqual(["home-path"]);
    });

    it("flags a per-user temporary folder of macOS, which names the account", () => {
      expect(rules(["", "var", "folders", "x7", "abc123_def", "T", "x"].join("/"))).toEqual(["home-path"]);
      expect(rules(["", "private", "var", "folders", "x7", "abc123_def"].join("/"))).toEqual(["home-path"]);
      expect(rules(["", "var", "folders"].join("/"))).toEqual([]);
    });

    it("flags a path under the secrets mount of a container", () => {
      expect(rules(["", "run", "agent-secrets", "env"].join("/"))).toEqual(["home-path"]);
      expect(rules(["", "run", "secrets", "token"].join("/"))).toEqual(["home-path"]);
    });

    it("flags a home-relative path, except this tool's own configuration and the standard folder", () => {
      expect(rules(["~", "notes"].join("/"))).toEqual(["home-path"]);
      expect(rules(`cd ${["~", "work", "project"].join("/")}`)).toEqual(["home-path"]);
      expect(rules(["~", ".config", "other-tool"].join("/"))).toEqual(["home-path"]);
      expect(rules(["~", ".config", "evalctl", "config.json"].join("/"))).toEqual([]);
      expect(rules(["~", ".config", "evalctl-neutrality", "denylist.txt"].join("/"))).toEqual([]);
      expect(rules(["~", ".config"].join("/"))).toEqual([]);
      expect(rules("the home directory is written ~ alone")).toEqual([]);
    });

    it("leaves relative and unrelated paths alone", () => {
      expect(rules("see ./home/x and src/home/x and /usr/home/x and a~/b and ../~/x")).toEqual([]);
    });
  });

  it("flags private key blocks, whatever the algorithm", () => {
    expect(rules(["-----BEGIN", "PRIVATE", "KEY-----"].join(" "))).toEqual(["private-key"]);
    expect(rules(["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" "))).toEqual(["private-key"]);
    expect(rules(["-----BEGIN", "CERTIFICATE-----"].join(" "))).toEqual([]);
  });

  describe("token-like strings", () => {
    it("flags a long prefixed run of letters and digits", () => {
      expect(rules(`key = tok_${"a1".repeat(20)}`)).toEqual(["token-like"]);
      expect(rules(`${"sk"}-x tok_${"Zz9_-".repeat(8)}`)).toEqual(["token-like"]);
    });

    it("leaves short examples and long identifiers made of letters alone", () => {
      expect(rules("tok_example123 tid1 tok_example")).toEqual([]);
      expect(rules("some_long_identifier_name_without_digits_at_all")).toEqual([]);
      expect(rules(`tok_${"1".repeat(40)}`)).toEqual([]);
    });
  });

  describe("AI tool names and trailers", () => {
    it.each([
      [["cla", "ude"]],
      [["Anthro", "pic"]],
      [["CO", "DEX"]],
      [["Anti", "gravity"]],
      [["Gem", "ini"]],
      [["Co", "pilot"]],
      [["Chat", "GPT"]],
      [["Open", "AI"]],
      [["Deep", "Seek"]],
      [["Wind", "surf"]],
      [["a", "gy"]],
    ])("flags %j as a word, in any case", (parts) => {
      expect(rules(`made with ${ai(...parts)} today`)).toEqual(["ai-attribution"]);
      expect(rules(`${ai(...parts).toUpperCase()}'s`)).toEqual(["ai-attribution"]);
    });

    it("flags the co-author trailer", () => {
      expect(rules(`${["Co", "Authored", "By"].join("-")}: Someone`)).toEqual(["ai-attribution"]);
      expect(rules(`${["co", "authored", "by"].join("-")}:x`)).toEqual(["ai-attribution"]);
    });

    it("sees a name through full-width letters, accents and invisible characters", () => {
      const name = ai("cla", "ude");
      expect(rules(`${name.slice(0, 2)}\u200b${name.slice(2)}`)).toEqual(["ai-attribution"]);
      expect(rules(`${name.slice(0, 2)}\u00ad${name.slice(2)}`)).toEqual(["ai-attribution"]);
      expect(rules(`x\u200b${name}`)).toEqual(["ai-attribution"]);
      expect(rules(name.replace("a", "\u00e1"))).toEqual(["ai-attribution"]);
      const fullWidth = [...name].map((letter) => String.fromCodePoint(letter.codePointAt(0)! + 0xfee0)).join("");
      expect(rules(fullWidth)).toEqual(["ai-attribution"]);
    });

    it("flags a generated-by line, whichever tool made it", () => {
      const generated = (rest: string): string => `${["Gener", "ated"].join("")} ${rest}`;
      expect(rules(generated("with [a tool](https://example.com)"))).toEqual(["ai-attribution"]);
      expect(rules(generated("by an AI assistant"))).toEqual(["ai-attribution"]);
      expect(rules("code generated by the openapi tool is checked in")).toEqual([]);
    });

    it("needs a whole word", () => {
      expect(rules(`${ai("cla", "ude")}tte`)).toEqual([]);
      expect(rules(`no${ai("co", "dex")}`)).toEqual([]);
      expect(rules("authored by a person")).toEqual([]);
    });
  });
});

describe("more structural rules", () => {
  it("reads a token with a recognisable shape of its own", () => {
    expect(rules(`id ${["AK", "IA"].join("")}${"ABCDEFGH12345678"}`)).toEqual(["token-like"]);
    expect(rules(`${["gh", "p"].join("")}_${"aB3".repeat(13)}`)).toEqual(["token-like"]);
    expect(rules(`${["ey", "J"].join("")}${"a".repeat(12)}.${["ey", "J"].join("")}${"b".repeat(12)}.${"c".repeat(12)}`)).toEqual(["token-like"]);
    expect(rules(`${["xo", "xb"].join("")}-1234567890-abcdefghij`)).toEqual(["token-like"]);
    expect(rules("a sentence about tokens, keys and AKIA in general")).toEqual([]);
  });

  it("lets the hosting service's own addresses through, and only this repository's page", () => {
    for (const address of ALLOWED_EMAILS) {
      expect(rules(`merged by ${address}`)).toEqual([]);
    }
    expect(rules(email("someone", "users.noreply.github.com"))).toEqual([]);
    expect(rules(url("github.com", "/dongitran/evalctl/issues"))).toEqual([]);
    expect(rules(url("github.com", "/dongitran/evalctl.git"))).toEqual([]);
    expect(rules(url("github.com", "/dongitran/evalctl-extras"))).toEqual(["url-host"]);
    expect(rules(url("github.com", "/someone-else/project"))).toEqual(["url-host"]);
    expect(rules(url("gist.github.com", "/x"))).toEqual(["url-host"]);
  });

  it("flags a path that belongs to an AI tool, wherever it is nested", () => {
    for (const path of [[".cla", "ude/settings.json"], ["CLA", "UDE.md"], ["docs/AGE", "NTS.md"], [".cur", "sor/rules"], [".cur", "sorrules"], [".or", "ca/x"], [".co", "dex/y"], [".gem", "ini/z"], [".github/co", "pilot-instructions.md"]]) {
      const joinedPath = path.join("");
      expect(isAiToolPath(joinedPath)).toBe(true);
      expect(scanPath(joinedPath)).toEqual([{ rule: "path-ai-tool", path: joinedPath, line: 0, value: "AI tool configuration path" }]);
    }
    expect(scanPath("src/cli.ts")).toEqual([]);
    expect(scanPath("docs/notes.md")).toEqual([]);
    expect(isAiToolPath(`src\\${[".cla", "ude"].join("")}\\x`)).toBe(true);
  });

  it("folds compatibility forms and drops invisible characters", () => {
    expect(fold("a\u200bb\u00adc")).toBe("abc");
    expect(fold("\uff21\uff22")).toBe("AB");
    expect(fold("\u00e9")).toBe("e");
  });

  it("decodes UTF-8 and byte-order-marked UTF-16, and treats other NUL-holding data as binary", () => {
    expect(decodeText(Buffer.from("plain text"))).toBe("plain text");
    expect(decodeText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("hi there", "utf16le")]))).toBe("hi there");
    expect(decodeText(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("hi there", "utf16le").swap16()]))).toBe("hi there");
    expect(decodeText(Buffer.from([1, 0, 2]))).toBeNull();
  });
});

describe("scanLockfile", () => {
  const lock = (extra: Record<string, unknown> = {}, top: Record<string, unknown> = {}): string =>
    JSON.stringify({
      name: "evalctl",
      lockfileVersion: 3,
      packages: {
        "": { name: "evalctl", version: "0.1.0" },
        "node_modules/a": {
          version: "1.2.3",
          resolved: "https://registry.npmjs.org/a/-/a-1.2.3.tgz",
          integrity: "sha512-AbC+/9==",
          ...extra,
        },
      },
      ...top,
    });

  it("accepts a lockfile of packages from the public registry", () => {
    expect(scanLockfile(lock())).toEqual([]);
  });

  it("flags a package that was resolved anywhere else", () => {
    for (const resolved of [url(foreignHost(), "/a.tgz"), "file:../elsewhere", "http://registry.npmjs.org/a.tgz", url("registry.npmjs.org.test", "/a")]) {
      expect(scanLockfile(lock({ resolved }))).toEqual([{ rule: "lock-registry", path: "package-lock.json", line: 1, value: resolved }]);
    }
  });

  it("does not judge hashes, versions or third-party funding links", () => {
    const longHash = `sha512-${"a1".repeat(40)}`;
    expect(scanLockfile(lock({ integrity: longHash, version: ip(10, 20, 30, 40), funding: { url: url(foreignHost()) } }))).toEqual([]);
  });

  it("does apply the structural rules to everything else", () => {
    expect(scanLockfile(lock({ author: email("someone", foreignMail()) })).map((item) => item.rule)).toEqual(["email"]);
    expect(scanLockfile(lock({ homepage: url(foreignHost()) })).map((item) => item.rule)).toEqual(["url-host"]);
  });

  it("reports a file that is not JSON, under the given path", () => {
    expect(scanLockfile("{not json", "lock.json")).toEqual([{ rule: "lock-registry", path: "lock.json", line: 1, value: "unparseable lockfile" }]);
  });
});

describe("scanGitLog", () => {
  it("finds problems in a commit's author, committer and message, naming the commit", () => {
    const record = { id: "abc1234", text: ["abc1234", "Test Author", email("someone", foreignMail()), "Test Author", "qa@example.com", "message"].join("\n") };
    expect(scanGitLog([record])).toEqual([
      { rule: "email", path: "git history (commit abc1234)", line: 0, value: email("someone", foreignMail()) },
    ]);
  });

  it("flags a co-author trailer in a message and passes clean history", () => {
    const trailer = `${["Co", "Authored", "By"].join("-")}: Someone <qa@example.com>`;
    const found = scanGitLog([
      { id: "a1", text: "a1\nTest Author\nqa@example.com\nTest Author\nqa@example.com\nfix: a thing\n" },
      { id: "b2", text: `b2\nTest Author\nqa@example.com\nTest Author\nqa@example.com\nfix: a thing\n\n${trailer}\n` },
    ]);
    expect(found.map((item: { rule: string; path: string }) => [item.rule, item.path])).toEqual([["ai-attribution", "git history (commit b2)"]]);
    expect(scanGitLog([])).toEqual([]);
  });
});

describe("scanGitLog and dependency bots", () => {
  const bot = "dependabot[bot]";
  const text = (author: string, body: string): string => ["c1", author, "support@github.com", "GitHub", "noreply@github.com", body].join("\n");

  it("does not judge the links in a bot's release notes, but still judges everything else about it", () => {
    const notes = `Bumps x\nRelease notes: ${url(foreignHost(), "/changelog")}`;
    expect(scanGitLog([{ id: "c1", text: text(bot, notes) }])).toEqual([]);
    expect(scanGitLog([{ id: "c1", text: text("Test Author", notes) }]).map((item: { rule: string }) => item.rule)).toEqual(["url-host"]);
    expect(scanGitLog([{ id: "c1", text: text(bot, `by ${email("someone", foreignMail())}`) }]).map((item: { rule: string }) => item.rule)).toEqual(["email"]);
  });
});

describe("readTarball", () => {
  const field = (value: string, length: number): Buffer => {
    const buffer = Buffer.alloc(length);
    buffer.write(value, "utf8");
    return buffer;
  };
  const block = (name: string, type: string, body: Buffer, prefix = ""): Buffer => {
    const header = Buffer.alloc(512);
    field(name, 100).copy(header, 0);
    field(body.length.toString(8).padStart(11, "0"), 12).copy(header, 124);
    header.write(type, 156, "latin1");
    field(prefix, 155).copy(header, 345);
    return Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
  };
  const archive = (...blocks: Buffer[]): Buffer => gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));

  it("lists files, directories and links without extracting anything", () => {
    const entries = readTarball(
      archive(block("package/", "5", Buffer.alloc(0)), block("package/a.txt", "0", Buffer.from("hi")), block("package/l", "2", Buffer.alloc(0))),
    );
    expect(entries.map((entry: { name: string; type: string }) => [entry.name, entry.type])).toEqual([["package/", "5"], ["package/a.txt", "0"], ["package/l", "2"]]);
    expect(entries[1]?.body.toString()).toBe("hi");
  });

  it("turns a package into scannable files, marking links and entries outside package/", () => {
    const files = tarballFiles(
      archive(
        block("package/", "5", Buffer.alloc(0)),
        block("package/a.txt", "0", Buffer.from("hi")),
        block("package/l", "2", Buffer.alloc(0)),
        block("package/h", "1", Buffer.alloc(0)),
        block("package/../evil.txt", "0", Buffer.from("x")),
        block("other/x.txt", "0", Buffer.from("y")),
      ),
    );
    expect(files.map((file: { path: string; shownAs: string; symlink?: boolean; unsafe?: boolean }) => [file.path, file.shownAs, file.symlink === true, file.unsafe === true])).toEqual([
      ["a.txt", "tarball:a.txt", false, false],
      ["l", "tarball:l", true, false],
      ["h", "tarball:h", true, false],
      ["../evil.txt", "tarball:../evil.txt", false, true],
      ["other/x.txt", "tarball:other/x.txt", false, true],
    ]);
  });

  it("joins the name prefix field, and honours GNU long-name and PAX path records", () => {
    const entries = readTarball(
      archive(
        block("b.txt", "0", Buffer.from("x"), "package/dir"),
        block("././@LongLink", "L", Buffer.from(`package/${"long/".repeat(30)}c.txt\0`)),
        block("ignored", "0", Buffer.from("y")),
        block("PaxHeader", "x", Buffer.from("30 path=package/from-pax.txt\n")),
        block("ignored", "0", Buffer.from("z")),
        block("global", "g", Buffer.from("ignored")),
      ),
    );
    expect(entries.map((entry: { name: string }) => entry.name)).toEqual(["package/dir/b.txt", `package/${"long/".repeat(30)}c.txt`, "package/from-pax.txt"]);
  });
});

describe("the denylist", () => {
  describe("parseDenylist", () => {
    it("keeps one lower-cased pattern per line and skips blank lines and comments", () => {
      expect(parseDenylist("Zzquartz\n# a comment\n\n  Two Words  \r\nUPPER\r\n   \n")).toEqual(["zzquartz", "two words", "upper"]);
    });

    it("copes with nothing at all", () => {
      expect(parseDenylist("")).toEqual([]);
      expect(parseDenylist(undefined)).toEqual([]);
      expect(parseDenylist(null)).toEqual([]);
    });
  });

  describe("scanDenylist", () => {
    it("reports each entry once, by number and line, never by its words", () => {
      const text = "first line\nthe ZZQuartz is here\nzzquartz again\nand SecretWord";
      const found = scanDenylist(text, ["zzquartz", "absent", "secretword"], "notes.txt");
      expect(found).toEqual([
        { rule: "denylist", path: "notes.txt", line: 2, entry: 1 },
        { rule: "denylist", path: "notes.txt", line: 4, entry: 3 },
      ]);
      expect(JSON.stringify(found)).not.toMatch(/zzquartz|secretword/i);
    });

    it("finds nothing without patterns", () => {
      expect(scanDenylist("anything", [], "f.txt")).toEqual([]);
    });

    it("sees a word through accents, full-width letters and invisible characters, on both sides", () => {
      expect(scanDenylist("a ZZ\u200bQuartz b", ["zzquartz"], "f")).toHaveLength(1);
      expect(scanDenylist("zzqu\u00e0rtz", ["zzquartz"], "f")).toHaveLength(1);
      expect(scanDenylist("\uff5a\uff5a\uff51uartz", ["zzquartz"], "f")).toHaveLength(1);
      expect(scanDenylist("zzquartz", ["zzqu\u00e0rtz"], "f")).toHaveLength(1);
      expect(scanDenylist("nothing here", ["zzquartz", ""], "f")).toEqual([]);
    });
  });

  describe("maskPath", () => {
    it("replaces every occurrence of every pattern, in any case", () => {
      expect(maskPath("src/ZZQuartz/zzquartz-notes.md", ["zzquartz"])).toBe("src/***/***-notes.md");
      expect(maskPath("a-one-b-two", ["one", "two"])).toBe("a-***-b-***");
    });

    it("hides a whole segment when the word is spelled with characters a plain search cannot see", () => {
      expect(maskPath("src/zzqu\u00e0rtz/a.md", ["zzquartz"])).toBe("src/***/a.md");
      expect(maskPath("src/zz\u200bquartz.md", ["zzquartz"])).toBe("src/***");
    });

    it("leaves a clean path as it was", () => {
      expect(maskPath("src/cli.ts", ["zzquartz"])).toBe("src/cli.ts");
      expect(maskPath("src/cli.ts", [])).toBe("src/cli.ts");
    });
  });

  describe("loadDenylist", () => {
    let home: string;
    beforeEach(() => {
      home = mkdtempSync(join(tmpdir(), "evalctl-home-"));
    });
    afterEach(() => {
      rmSync(home, { recursive: true, force: true });
    });
    const writeList = (text: string, mode = 0o600): string => {
      const file = join(home, ".config", "evalctl-neutrality", "denylist.txt");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
      chmodSync(file, mode);
      return file;
    };

    it("reads the environment variable first", () => {
      writeList("from-file");
      expect(loadDenylist({ env: { NEUTRALITY_DENYLIST: "From-Env\nsecond" }, home })).toEqual({
        patterns: ["from-env", "second"],
        source: "NEUTRALITY_DENYLIST",
      });
    });

    it("falls back to the file in the home folder when the variable is empty or blank", () => {
      const file = writeList("# list\nfrom-file\n");
      for (const value of [undefined, "", "  \n "]) {
        const loaded = loadDenylist({ env: value === undefined ? {} : { NEUTRALITY_DENYLIST: value }, home });
        expect(loaded.patterns).toEqual(["from-file"]);
        expect(loaded.source).toBe(file);
      }
    });

    it("has nothing to offer when neither exists", () => {
      expect(loadDenylist({ env: {}, home })).toEqual({ patterns: [], source: null });
    });

    it.skipIf(process.platform === "win32")("notes a file that other users could read", () => {
      writeList("word", 0o644);
      expect(loadDenylist({ env: {}, home }).looseMode).toBe(true);
      writeList("word", 0o600);
      expect(loadDenylist({ env: {}, home }).looseMode).toBe(false);
    });
  });
});

describe("main", () => {
  let dir: string;
  let home: string;
  let outLines: string[];
  let errLines: string[];

  const gitEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    ...process.env,
    HOME: home,
    GIT_CONFIG_GLOBAL: join(home, ".gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Test Author",
    GIT_AUTHOR_EMAIL: "qa@example.com",
    GIT_COMMITTER_NAME: "Test Author",
    GIT_COMMITTER_EMAIL: "qa@example.com",
    ...extra,
  });
  const git = (args: string[], extra: Record<string, string> = {}): string =>
    execFileSync("git", ["-C", dir, ...args], { env: gitEnv(extra), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const initRepo = (): void => {
    git(["init", "-q", "-b", "main"]);
  };
  const commit = (message: string, extra: Record<string, string> = {}): void => {
    git(["add", "-A"]);
    git(["commit", "-q", "-m", message], extra);
  };
  const write = (path: string, content: string | Buffer): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  const writePackage = (): void => {
    write("package.json", JSON.stringify({ name: "fixture", version: "1.0.0", files: ["a.txt"] }));
    write("a.txt", "hello\n");
  };
  const check = (argv: string[], env: NodeJS.ProcessEnv = {}, cwd: string = dir): number => main(argv, { HOME: home, ...env }, cwd);
  const stderrText = (): string => errLines.join("\n");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "evalctl-neutral-"));
    home = mkdtempSync(join(tmpdir(), "evalctl-neutral-home-"));
    outLines = [];
    errLines = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      outLines.push(args.join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errLines.push(args.join(" "));
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  describe("structural rules", () => {
    it("passes a clean repository and counts its files and commits", () => {
      initRepo();
      write("a.txt", "hello example\n");
      write("sub/b.md", `see ${url("eval.example.com")}\n`);
      commit("feat: start");
      expect(check(["--structural-only"])).toBe(0);
      expect(outLines).toEqual(["check-neutrality: ok, 2 file(s), 1 commit(s) (structural rules)"]);
      expect(errLines).toEqual([]);
    });

    it("fails on a finding, naming file, line and rule, and hides the value", () => {
      initRepo();
      write("leak.txt", `ok\nhost ${ip(10, 9, 8, 7)}\n`);
      expect(check(["--structural-only"])).toBe(1);
      expect(errLines[0]).toBe("check-neutrality: leak.txt:2  ipv4 (value hidden; rerun locally with --show)");
      expect(errLines[1]).toBe("check-neutrality: FAIL, 1 finding(s) in 1 file(s), 0 commit(s) (structural rules)");
      expect(stderrText()).not.toContain(ip(10, 9, 8, 7));
      expect(outLines).toEqual([]);
    });

    it("shows the value with --show on a person's machine, but never when CI is set", () => {
      initRepo();
      write("leak.txt", `host ${ip(10, 9, 8, 7)}\n`);
      expect(check(["--structural-only", "--show"])).toBe(1);
      expect(stderrText()).toContain(`leak.txt:1  ipv4: ${ip(10, 9, 8, 7)}`);

      errLines.length = 0;
      expect(check(["--structural-only", "--show"], { CI: "true" })).toBe(1);
      expect(stderrText()).toContain("--show is ignored when CI is set");
      expect(stderrText()).not.toContain(ip(10, 9, 8, 7));
    });

    it("walks a plain directory too, skipping dependencies and build output", () => {
      write("readme.txt", "hello\n");
      write("node_modules/pkg/index.js", `${ip(10, 9, 8, 7)}\n`);
      write("dist/index.js", `${ip(10, 9, 8, 7)}\n`);
      write("coverage/lcov.info", `${ip(10, 9, 8, 7)}\n`);
      expect(check(["--structural-only"])).toBe(0);
      expect(outLines[0]).toBe("check-neutrality: ok, 1 file(s), 0 commit(s) (structural rules)");
      write("src/deep/leak.txt", `${homePath("someone")}\n`);
      expect(check(["--structural-only"])).toBe(1);
      expect(stderrText()).toContain("src/deep/leak.txt:1  home-path");
    });

    it("skips files git ignores, but reports a binary file instead of guessing at it", () => {
      initRepo();
      write(".gitignore", "private.txt\n");
      write("private.txt", `${ip(10, 9, 8, 7)}\n`);
      write("blob.bin", Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(ip(10, 9, 8, 7))]));
      expect(check(["--structural-only"])).toBe(1);
      expect(errLines[0]).toBe("check-neutrality: blob.bin  binary-file (value hidden; rerun locally with --show)");
      expect(errLines.at(-1)).toContain("1 finding(s) in 2 file(s)");
      expect(stderrText()).not.toContain("private.txt");
    });

    it("reads a UTF-16 file as text, so its contents cannot hide from the rules", () => {
      initRepo();
      write("wide.txt", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`host ${ip(10, 9, 8, 7)}\n`, "utf16le")]));
      expect(check(["--structural-only"])).toBe(1);
      expect(errLines[0]).toBe("check-neutrality: wide.txt:1  ipv4 (value hidden; rerun locally with --show)");
    });

    it.skipIf(process.platform === "win32")("reports a symbolic link as a finding and reads what it points at", () => {
      initRepo();
      write("a.txt", "hello\n");
      symlinkSync(homePath("someone", "secret"), join(dir, "link.txt"));
      expect(check(["--structural-only"])).toBe(1);
      expect(errLines).toContain("check-neutrality: link.txt  symlink (value hidden; rerun locally with --show)");
      expect(errLines).toContain("check-neutrality: link.txt:1  home-path (value hidden; rerun locally with --show)");
    });

    it.skipIf(process.platform === "win32")("reports a staged symbolic link without following it", () => {
      initRepo();
      write("a.txt", "hello\n");
      symlinkSync("a.txt", join(dir, "link.txt"));
      git(["add", "-A"]);
      expect(check(["--structural-only", "--staged"])).toBe(1);
      expect(errLines[0]).toBe("check-neutrality: link.txt  symlink (value hidden; rerun locally with --show)");
    });

    it("flags the folders and instruction files AI tools leave behind, by path alone", () => {
      initRepo();
      write(`.${["cla", "ude"].join("")}/settings.json`, "{}\n");
      write(`${["CLA", "UDE"].join("")}.md`, "notes\n");
      write("src/ok.txt", "fine\n");
      expect(check(["--structural-only"])).toBe(1);
      expect(errLines.filter((line) => line.includes("path-ai-tool"))).toHaveLength(2);
    });

    it("lets .gitignore name the AI tool files it keeps out, and nothing else of theirs", () => {
      initRepo();
      write(".gitignore", `node_modules/\n.${["cla", "ude"].join("")}/\n${["CLA", "UDE"].join("")}.md\n.${["cur", "sor"].join("")}rules\n`);
      expect(check(["--structural-only"])).toBe(0);
      write(".gitignore", `node_modules/\n# made by ${["cla", "ude"].join("")}\n`);
      expect(check(["--structural-only"])).toBe(1);
      expect(errLines[0]).toContain(".gitignore:2  ai-attribution");
    });

    it("holds a lockfile to the public registry", () => {
      initRepo();
      write("package-lock.json", JSON.stringify({ packages: { "node_modules/a": { resolved: url(foreignHost(), "/a.tgz") } } }));
      expect(check(["--structural-only"])).toBe(1);
      expect(stderrText()).toContain("package-lock.json:1  lock-registry");
    });

    it("also checks the people and words in the commit history", () => {
      initRepo();
      write("a.txt", "hello\n");
      commit(`feat: start\n\n${["Co", "Authored", "By"].join("-")}: Someone <qa@example.com>`, {
        GIT_AUTHOR_EMAIL: email("someone", foreignMail()),
      });
      expect(check(["--structural-only"])).toBe(1);
      const lines = errLines.filter((line) => line.includes("git history (commit "));
      expect(lines.map((line) => line.replace(/commit [0-9a-f]+/, "commit X"))).toEqual([
        "check-neutrality: git history (commit X)  email (value hidden; rerun locally with --show)",
        "check-neutrality: git history (commit X)  ai-attribution (value hidden; rerun locally with --show)",
      ]);
      expect(errLines.at(-1)).toContain("1 commit(s)");
    });

    it("reads only what is staged with --staged, from the index rather than the working tree", () => {
      initRepo();
      write("clean.txt", "hello\n");
      write("leak.txt", `${ip(10, 9, 8, 7)}\n`);
      git(["add", "clean.txt"]);
      expect(check(["--structural-only", "--staged"])).toBe(0);
      expect(outLines[0]).toBe("check-neutrality: ok, 1 file(s), 0 commit(s) (structural rules)");

      write("clean.txt", `${ip(10, 9, 8, 7)}\n`);
      expect(check(["--structural-only", "--staged"])).toBe(0);

      git(["add", "leak.txt"]);
      expect(check(["--structural-only", "--staged"])).toBe(1);
      expect(stderrText()).toContain("leak.txt:1  ipv4");
    });

    it("refuses an option it does not know", () => {
      expect(check(["--structural-only", "--nope"])).toBe(2);
      expect(stderrText()).toBe("check-neutrality: unknown argument --nope");
    });

    it("needs a built package for --tarball", () => {
      initRepo();
      writePackage();
      expect(check(["--structural-only", "--tarball"])).toBe(2);
      expect(stderrText()).toContain("--tarball needs a built dist/");
    });
  });

  describe("history", () => {
    it("reads a leak that was committed and then deleted, only with --history", () => {
      initRepo();
      write("a.txt", "hello\n");
      write("old.txt", `host ${ip(10, 9, 8, 7)}\n`);
      commit("feat: start");
      rmSync(join(dir, "old.txt"));
      commit("fix: remove it");
      expect(check(["--structural-only"])).toBe(0);
      expect(check(["--structural-only", "--history"])).toBe(1);
      expect(errLines[0]).toMatch(/^check-neutrality: git history old\.txt \(blob [0-9a-f]{7}\):1 {2}ipv4 \(value hidden/);
      expect(errLines.at(-1)).toMatch(/2 commit\(s\), \d+ historical file version\(s\)/);
    });

    it("reports a link that only ever existed in an old commit, and the path of a deleted AI tool file", () => {
      if (process.platform === "win32") {
        return;
      }
      initRepo();
      write("a.txt", "hello\n");
      write(`.${["cla", "ude"].join("")}/x.json`, "{}\n");
      symlinkSync("a.txt", join(dir, "link.txt"));
      commit("feat: start");
      git(["rm", "-q", "-r", "-f", "link.txt", `.${["cla", "ude"].join("")}`]);
      git(["commit", "-q", "-m", "fix: tidy"]);
      expect(check(["--structural-only", "--history"])).toBe(1);
      expect(errLines.some((line) => /git history link\.txt \(blob [0-9a-f]{7}\) {2}symlink/.test(line))).toBe(true);
      expect(errLines.some((line) => /git history \.\S+\/x\.json {2}path-ai-tool/.test(line))).toBe(true);
    });

    it("applies the denylist to old versions too, masking the word", { timeout: 30_000 }, () => {
      initRepo();
      writePackage();
      write("old.txt", "the zzquartz plan\n");
      commit("feat: start");
      rmSync(join(dir, "old.txt"));
      commit("fix: remove it");
      const denylist = { NEUTRALITY_DENYLIST: "zzquartz" };
      expect(check([], denylist)).toBe(0);
      expect(check(["--history"], denylist)).toBe(1);
      expect(errLines.some((line) => /old\.txt \(blob [0-9a-f]{7}\):1 {2}denylist entry #1 matched/.test(line))).toBe(true);
      expect(stderrText().toLowerCase()).not.toContain("zzquartz");
    });

    it("cannot be combined with --staged", () => {
      expect(check(["--structural-only", "--history", "--staged"])).toBe(2);
      expect(stderrText()).toContain("--history reads what is committed");
    });
  });

  describe("--message-file", () => {
    const messageFile = (text: string): string => {
      const file = join(dir, "COMMIT_EDITMSG");
      writeFileSync(file, text);
      return file;
    };

    it("passes a clean message, ignoring git's own comment lines", () => {
      initRepo();
      expect(check(["--structural-only", "--message-file", messageFile(`feat: a thing\n\n# ${ip(10, 9, 8, 7)} is only a comment\n`)], gitEnv())).toBe(0);
      expect(outLines).toEqual(["check-neutrality: ok, commit message (structural rules)"]);
    });

    it("flags a co-author trailer, an address and a path in the message, and hides the values", () => {
      initRepo();
      const trailer = `${["Co", "Authored", "By"].join("-")}: Someone <qa@example.com>`;
      const file = messageFile(`feat: x\n\n${trailer}\nsee ${homePath("someone", "p")} and ${ip(10, 1, 1, 1)}\n`);
      expect(check(["--structural-only", `--message-file=${file}`], gitEnv())).toBe(1);
      expect(errLines.filter((line) => line.includes("commit message"))).toHaveLength(4);
      expect(stderrText()).not.toContain(ip(10, 1, 1, 1));
    });

    it("also judges the name and address git would record as the author", () => {
      initRepo();
      const env = gitEnv({ GIT_AUTHOR_EMAIL: email("someone", foreignMail()) });
      expect(check(["--structural-only", "--message-file", messageFile("feat: x\n")], env)).toBe(1);
      expect(errLines[0]).toContain("commit author  email");
    });

    it("applies the denylist to the message", () => {
      initRepo();
      expect(check(["--message-file", messageFile("fix: the zzquartz thing\n")], { ...gitEnv(), NEUTRALITY_DENYLIST: "zzquartz" })).toBe(1);
      expect(errLines[0]).toBe("check-neutrality: commit message  denylist entry #1 matched");
    });

    it("reports a file it cannot read, and a missing file name", () => {
      expect(check(["--structural-only", "--message-file", join(dir, "absent")])).toBe(2);
      expect(stderrText()).toContain("cannot read the commit message");
      errLines.length = 0;
      expect(check(["--structural-only", "--message-file"])).toBe(2);
      expect(stderrText()).toBe("check-neutrality: unknown argument --message-file");
    });
  });

  describe("with the denylist", () => {
    const denylist = { NEUTRALITY_DENYLIST: "# private words\n\nzzquartz\nsecretword" };

    it("checks compiled files inside the tarball for structural and denylist findings", { timeout: 30_000 }, () => {
      initRepo();
      write(".gitignore", "dist/\n");
      write("package.json", JSON.stringify({ name: "fixture", version: "1.0.0", files: ["dist"] }));
      write("dist/index.js", `// ${ip(10, 9, 8, 7)}\n// zzquartz\n`);
      expect(check([], denylist)).toBe(0);
      expect(check(["--tarball"], denylist)).toBe(1);
      expect(stderrText()).toContain("tarball:dist/index.js:1  ipv4");
      expect(stderrText()).toContain("tarball:dist/index.js:2  denylist entry #1 matched");
      expect(stderrText()).not.toContain("zzquartz");
    });

    it("does not count a .gitignore line that merely ignores a listed tool's files, but counts any other mention", { timeout: 30_000 }, () => {
      const word = ["cla", "ude"].join("");
      initRepo();
      writePackage();
      write(".gitignore", `node_modules/\n.${word}/\n${word.toUpperCase()}.md\n`);
      expect(check([], { NEUTRALITY_DENYLIST: word })).toBe(0);
      write("a.txt", `hello ${word}\n`);
      expect(check([], { NEUTRALITY_DENYLIST: word })).toBe(1);
      expect(errLines).toContain("check-neutrality: a.txt:1  denylist entry #1 matched");
    });

    it("sees a listed word through accents, full-width letters and zero-width characters in file contents and names", { timeout: 30_000 }, () => {
      initRepo();
      writePackage();
      write("a.txt", "the zz\u200bquartz plan\n");
      write("zzqu\u00e0rtz-notes.txt", "fine\n");
      expect(check([], { NEUTRALITY_DENYLIST: "zzquartz" })).toBe(1);
      expect(errLines).toContain("check-neutrality: a.txt:1  denylist entry #1 matched");
      expect(errLines.some((line) => line.includes("***  denylist entry #1 matched in the file name"))).toBe(true);
    });

    it("fails closed when there is no denylist", () => {
      initRepo();
      writePackage();
      expect(check([])).toBe(1);
      expect(stderrText()).toContain("no denylist available");
      expect(stderrText()).toContain("Failing closed");
      expect(outLines).toEqual([]);
      errLines.length = 0;
      expect(check([], { NEUTRALITY_DENYLIST: "  " })).toBe(1);
      expect(stderrText()).toContain("no denylist available");
    });

    it("passes a clean repository and says how many entries it used", { timeout: 30_000 }, () => {
      initRepo();
      writePackage();
      commit("feat: start");
      expect(check([], denylist)).toBe(0);
      expect(outLines).toEqual(["check-neutrality: ok, 2 file(s), 1 commit(s) (structural rules + 2 denylist entries)"]);
    });

    it("reports a match by entry number and line, never by the word", { timeout: 30_000 }, () => {
      initRepo();
      writePackage();
      write("a.txt", "hello\nthe ZZQuartz thing\n");
      write("b.txt", "all fine, but SECRETWORD\n");
      expect(check([], denylist)).toBe(1);
      expect(errLines).toContain("check-neutrality: a.txt:2  denylist entry #1 matched");
      expect(errLines).toContain("check-neutrality: b.txt:1  denylist entry #2 matched");
      expect(stderrText().toLowerCase()).not.toMatch(/zzquartz|secretword/);
    });

    it("also looks at file names, branch names and commit messages, and masks the words in what it prints", { timeout: 30_000 }, () => {
      initRepo();
      writePackage();
      write("notes-zzquartz.txt", "fine\n");
      commit("fix: about zzquartz");
      git(["branch", "-m", "work-secretword"]);
      expect(check([], denylist)).toBe(1);
      const text = stderrText();
      expect(text).toContain("notes-***.txt  denylist entry #1 matched in the file name");
      expect(text).toMatch(/git history \(commit [0-9a-f]+\) {2}denylist entry #1 matched/);
      expect(text).toContain("git ref  denylist entry #2 matched");
      expect(text.toLowerCase()).not.toMatch(/zzquartz|secretword/);
    });

    it("reads the list from the home folder, and warns about a file others can read", { timeout: 30_000 }, () => {
      initRepo();
      writePackage();
      const file = join(home, ".config", "evalctl-neutrality", "denylist.txt");
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "zzquartz\n");
      chmodSync(file, 0o600);
      expect(check([])).toBe(0);
      expect(outLines[0]).toContain("1 denylist entries");
      expect(errLines).toEqual([]);
      if (process.platform !== "win32") {
        chmodSync(file, 0o644);
        expect(check([])).toBe(0);
        expect(stderrText()).toContain("readable by other users; run chmod 600 on it");
      }
    });
  });

  it("finds nothing wrong with this repository", () => {
    const root = fileURLToPath(new URL("..", import.meta.url));
    expect(check(["--structural-only"], {}, root)).toBe(0);
    expect(errLines).toEqual([]);
  });
});
