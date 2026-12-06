import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { CliError, EXIT_RUNTIME, EXIT_VALIDATION } from "../src/errors.js";
import { confirmPrompt, MAX_STDIN_BYTES, promptLine, promptPassword, readStdin, type InputStream } from "../src/prompt.js";
import { CaptureStream } from "./helpers/run-cli.js";

function tty(): InputStream & PassThrough & { rawModes: boolean[] } {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean; setRawMode?: (mode: boolean) => unknown; rawModes: boolean[] };
  input.isTTY = true;
  input.rawModes = [];
  input.setRawMode = (mode: boolean) => {
    input.rawModes.push(mode);
    return input;
  };
  return input;
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

describe("promptPassword", () => {
  it("reads a password without echoing it, and restores the terminal", async () => {
    const input = tty();
    const output = new CaptureStream();
    const pending = promptPassword("Password: ", { input, output });
    await tick();
    input.write("s3cr");
    input.write("et\r");
    expect(await pending).toBe("s3cret");
    expect(output.text()).toBe("Password: \n");
    expect(input.rawModes).toEqual([true, false]);
  });

  it("handles Backspace, DEL and paste with a trailing newline", async () => {
    const input = tty();
    const pending = promptPassword("Password: ", { input, output: new CaptureStream() });
    await tick();
    input.write("abcx\u007f\u007fd\bZ");
    input.write("éé\u007f!\n");
    expect(await pending).toBe("abZé!");
  });

  it("ignores arrow keys and other escape sequences", async () => {
    const input = tty();
    const pending = promptPassword("Password: ", { input, output: new CaptureStream() });
    await tick();
    input.write("ab");
    input.write("\u001b[A");
    input.write("\u001b[D");
    input.write("c\r");
    expect(await pending).toBe("abc");
  });

  it("finishes on Ctrl-D with what was typed so far", async () => {
    const input = tty();
    const pending = promptPassword("Password: ", { input, output: new CaptureStream() });
    await tick();
    input.write("abc\u0004");
    expect(await pending).toBe("abc");
  });

  it("aborts on Ctrl-C and still restores the terminal", async () => {
    const input = tty();
    const output = new CaptureStream();
    const pending = promptPassword("Password: ", { input, output });
    await tick();
    input.write("abc\u0003");
    await expect(pending).rejects.toMatchObject({ message: "Aborted.", exitCode: EXIT_RUNTIME });
    expect(input.rawModes).toEqual([true, false]);
    expect(output.text()).not.toContain("abc");
  });

  it("refuses when stdin is not a terminal", async () => {
    const input = new PassThrough();
    await expect(promptPassword("Password: ", { input, output: new CaptureStream() })).rejects.toMatchObject({
      exitCode: EXIT_VALIDATION,
      message: expect.stringContaining("--password-stdin") as unknown as string,
    });
  });
});

describe("promptPassword input handling", () => {
  async function typed(...chunks: Array<string | Buffer>): Promise<{ value: string; input: ReturnType<typeof tty>; output: CaptureStream }> {
    const input = tty();
    const output = new CaptureStream();
    const pending = promptPassword("Password: ", { input, output });
    await tick();
    for (const chunk of chunks) {
      input.write(chunk);
    }
    return { value: await pending, input, output };
  }

  it("decodes a multi-byte character whose bytes arrive in separate chunks", async () => {
    const bytes = Buffer.from("p€é😀\r", "utf8");
    const { value } = await typed(bytes.subarray(0, 2), bytes.subarray(2, 5), bytes.subarray(5, 8), bytes.subarray(8));
    expect(value).toBe("p€é😀");
  });

  it("deletes a whole character at a time, even one made of a surrogate pair", async () => {
    const { value } = await typed("a😀\u007f\u007fb\r");
    expect(value).toBe("b");
  });

  it("skips escape sequences with parameters, and keeps the text around them", async () => {
    const { value } = await typed("a\u001b[1;5Cb\u001b[3~c\u001bOAd\u001b[Ae\r");
    expect(value).toBe("abcde");
  });

  it("skips an escape sequence that arrives split across chunks", async () => {
    const { value } = await typed("a\u001b", "[1;", "5Cb\r");
    expect(value).toBe("ab");
  });

  it("keeps the text of a bracketed paste and drops its markers", async () => {
    const { value } = await typed("\u001b[200~pa ss;word\u001b[201~\r");
    expect(value).toBe("pa ss;word");
  });

  it("reads a lone escape that is followed by an ordinary key as that key", async () => {
    const { value } = await typed("\u001bx\r");
    expect(value).toBe("x");
  });

  it("ignores control characters and the C1 range, such as a single-byte CSI", async () => {
    const { value } = await typed("a\tb\u0001c\u009bd\u0085e\u0000f\r");
    expect(value).toBe("abcdef");
  });

  it("stops at the first line break: later bytes of the same chunk are not part of the answer", async () => {
    const { value, input } = await typed("ab\rcd\r");
    expect(value).toBe("ab");
    expect(input.listenerCount("data")).toBe(0);
  });

  it("removes its listeners and pauses the stream when it is done", async () => {
    const { input } = await typed("x\r");
    expect(input.listenerCount("data")).toBe(0);
    expect(input.listenerCount("end")).toBe(0);
    expect(input.listenerCount("error")).toBe(0);
    expect(input.isPaused()).toBe(true);
  });

  it("returns what was typed when the input ends, and refuses when nothing was typed", async () => {
    const withText = tty();
    const first = promptPassword("Password: ", { input: withText, output: new CaptureStream() });
    await tick();
    withText.write("abc");
    withText.end();
    expect(await first).toBe("abc");
    expect(withText.rawModes).toEqual([true, false]);

    const empty = tty();
    const second = promptPassword("Password: ", { input: empty, output: new CaptureStream() });
    await tick();
    empty.end();
    const err = await second.catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(EXIT_VALIDATION);
    expect((err as CliError).message).toContain("ended before a password");
    expect(empty.rawModes).toEqual([true, false]);
  });

  it("restores the terminal and reports a stream error", async () => {
    const input = tty();
    const pending = promptPassword("Password: ", { input, output: new CaptureStream() });
    await tick();
    input.destroy(new Error("device lost"));
    await expect(pending).rejects.toThrow("device lost");
    expect(input.rawModes).toEqual([true, false]);
  });

  it("reports a terminal that refuses raw mode, without leaving listeners behind", async () => {
    const input = tty();
    input.setRawMode = () => {
      throw new Error("not a tty");
    };
    const err = await promptPassword("Password: ", { input, output: new CaptureStream() }).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(EXIT_RUNTIME);
    expect((err as CliError).message).toContain("Could not read the password from the terminal");
    expect(input.listenerCount("data")).toBe(0);
  });

  it("does not need to restore a terminal that is already gone", async () => {
    const input = tty();
    const pending = promptPassword("Password: ", { input, output: new CaptureStream() });
    await tick();
    input.setRawMode = () => {
      throw new Error("terminal closed");
    };
    input.write("ok\r");
    expect(await pending).toBe("ok");
  });
});

describe("promptLine", () => {
  it("asks and returns the typed line", async () => {
    const input = new PassThrough();
    const output = new CaptureStream();
    const pending = promptLine("Email: ", { input, output });
    input.write("qa@example.com\n");
    expect(await pending).toBe("qa@example.com");
    expect(output.text()).toContain("Email: ");
  });

  it("returns an empty line at end of input", async () => {
    const input = new PassThrough();
    const pending = promptLine("Email: ", { input, output: new CaptureStream() });
    input.end();
    expect(await pending).toBe("");
  });

  it("aborts cleanly on Ctrl-C on an interactive terminal", async () => {
    const input = tty();
    const output = new CaptureStream();
    const pending = promptLine("Email: ", { input, output });
    await tick();
    input.write("\u0003");
    const err = await pending.catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(EXIT_RUNTIME);
    expect((err as CliError).message).toBe("Aborted.");
    expect(output.text()).toContain("\n");
  });
});

describe("readStdin", () => {
  it("reads everything and strips trailing line breaks only", async () => {
    const input = new PassThrough();
    const pending = readStdin(input);
    input.write("pa ss");
    input.end(" word\r\n\n");
    expect(await pending).toBe("pa ss word");
  });

  it("keeps multi-byte characters that arrive split across chunks", async () => {
    const input = new PassThrough();
    const pending = readStdin(input);
    const bytes = Buffer.from("päss€", "utf8");
    input.write(bytes.subarray(0, 3));
    input.end(bytes.subarray(3));
    expect(await pending).toBe("päss€");
  });

  it("returns an empty string for empty input", async () => {
    const input = new PassThrough();
    const pending = readStdin(input);
    input.end();
    expect(await pending).toBe("");
  });

  it("accepts exactly the limit and refuses one byte more, without buffering the rest", async () => {
    const exact = new PassThrough();
    const first = readStdin(exact);
    exact.end(Buffer.alloc(MAX_STDIN_BYTES, 0x61));
    expect(await first).toHaveLength(MAX_STDIN_BYTES);

    const over = new PassThrough();
    const second = readStdin(over);
    over.write(Buffer.alloc(MAX_STDIN_BYTES, 0x61));
    over.write("b");
    const err = await second.catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(CliError);
    expect((err as CliError).exitCode).toBe(EXIT_VALIDATION);
    expect((err as CliError).message).toContain(`${MAX_STDIN_BYTES} bytes`);
    expect(over.listenerCount("data")).toBe(0);
  });

  it("counts bytes, not characters, against the limit", async () => {
    const input = new PassThrough();
    const pending = readStdin(input);
    input.end("€".repeat(Math.ceil(MAX_STDIN_BYTES / 3) + 1));
    await expect(pending).rejects.toThrow("bytes");
  });

  it("reports a stream error", async () => {
    const input = new PassThrough();
    const pending = readStdin(input);
    input.destroy(new Error("pipe broke"));
    await expect(pending).rejects.toThrow("pipe broke");
  });

  it("settles with buffered input when the stream closes without emitting end", async () => {
    const input = new PassThrough();
    const pending = readStdin(input);
    input.write("partial");
    input.destroy();
    expect(await pending).toBe("partial");
  });
});

describe("confirmPrompt", () => {
  it("confirms without asking when yes was passed", async () => {
    const input = new PassThrough();
    const output = new CaptureStream();
    expect(await confirmPrompt("Sure? ", true, { input, output })).toBe(true);
    expect(output.text()).toBe("");
  });

  it("declines without a terminal, never waiting for input", async () => {
    const output = new CaptureStream();
    expect(await confirmPrompt("Sure? ", false, { input: new PassThrough(), output })).toBe(false);
    expect(output.text()).toBe("");
  });

  it.each([
    ["y\r", true],
    ["Y\r", true],
    ["yes\r", true],
    ["YES\r", true],
    ["n\r", false],
    ["\r", false],
    ["maybe\r", false],
    ["yep\r", false],
  ])("answers %j with %s on a terminal", async (typed, expected) => {
    const input = tty();
    const output = new CaptureStream();
    const pending = confirmPrompt("Sure? [y/N]: ", false, { input, output });
    await tick();
    input.write(typed);
    expect(await pending).toBe(expected);
    expect(output.text()).toContain("Sure? [y/N]: ");
  });
});
