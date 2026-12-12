import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { CliError, EXIT_RUNTIME, EXIT_VALIDATION } from "./errors.js";
import { errorMessage } from "./util.js";

export type InputStream = NodeJS.ReadableStream & {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
};

export interface PromptIO {
  input: InputStream;
  /** Prompts go here, stderr in practice, so stdout stays clean for data and `--json`. */
  output: NodeJS.WritableStream;
}

/** Asks one visible question and returns the typed line (empty at end of input). */
export function promptLine(question: string, io: PromptIO): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({ input: io.input, output: io.output, terminal: io.input.isTTY === true });
    let settled = false;
    rl.once("SIGINT", () => {
      if (!settled) {
        settled = true;
        rl.close();
        io.output.write("\n");
        reject(new CliError("Aborted.", { exitCode: EXIT_RUNTIME }));
      }
    });
    rl.question(question, (answer) => {
      if (!settled) {
        settled = true;
        rl.close();
        resolve(answer);
      }
    });
    rl.once("close", () => {
      if (!settled) {
        settled = true;
        resolve("");
      }
    });
  });
}

const ESC = "\u001b";

/** Where the escape-sequence reader is: outside one, just after ESC, inside `ESC [ ...` or just after `ESC O`. */
type EscapeState = "none" | "esc" | "csi" | "ss3";

/**
 * Asks for a secret without echoing it: raw-mode terminal input handling Backspace, Enter, Ctrl-D and Ctrl-C.
 * It refuses when input is not a terminal; piped secrets belong on `--password-stdin`.
 *
 * Whatever ends the prompt (Enter, Ctrl-C, end of input, a stream error), the terminal leaves raw mode and the
 * listeners are removed. Bytes are decoded as UTF-8 across chunk boundaries; arrow keys and other escape sequences
 * are skipped one by one; a bracketed paste keeps its text and loses its markers; control characters are ignored.
 */
export function promptPassword(question: string, io: PromptIO): Promise<string> {
  const { input, output } = io;
  if (input.isTTY !== true || typeof input.setRawMode !== "function") {
    return Promise.reject(
      new CliError("A hidden password prompt needs an interactive terminal; pass --password-stdin to pipe it in.", {
        exitCode: EXIT_VALIDATION,
      }),
    );
  }
  const setRawMode = input.setRawMode.bind(input);
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    let value = "";
    let escape: EscapeState = "none";
    let done = false;

    const finish = (): boolean => {
      if (done) {
        return false;
      }
      done = true;
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("close", onEnd);
      input.removeListener("error", onError);
      try {
        setRawMode(false);
      } catch {
        // The terminal may already be gone; there is nothing left to restore.
      }
      input.pause();
      output.write("\n");
      return true;
    };
    const submit = (): void => {
      if (finish()) {
        resolve(value);
      }
    };
    const abort = (): void => {
      if (finish()) {
        reject(new CliError("Aborted.", { exitCode: EXIT_RUNTIME }));
      }
    };
    const onEnd = (): void => {
      if (!finish()) {
        return;
      }
      if (value === "") {
        reject(new CliError("The input ended before a password was entered.", { exitCode: EXIT_VALIDATION }));
      } else {
        resolve(value);
      }
    };
    const onError = (err: Error): void => {
      if (finish()) {
        reject(err);
      }
    };

    /** Consumes one character of an escape sequence; false when it was not part of one and must be read as typed. */
    const skipEscape = (state: Exclude<EscapeState, "none">, ch: string): boolean => {
      switch (state) {
        case "esc":
          escape = ch === "[" ? "csi" : ch === "O" ? "ss3" : "none";
          return ch === "[" || ch === "O";
        case "ss3":
          escape = "none";
          return true;
        case "csi":
          // CSI: parameter bytes 0x30-0x3F and intermediate bytes 0x20-0x2F, then one final byte 0x40-0x7E.
          if (ch >= " " && ch <= "?") {
            return true;
          }
          escape = "none";
          return ch >= "@" && ch <= "~";
      }
    };

    function onData(chunk: Buffer | string): void {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      for (const ch of text) {
        if (done) {
          return;
        }
        if (escape !== "none" && skipEscape(escape, ch)) {
          continue;
        }
        if (ch === ESC) {
          escape = "esc";
        } else if (ch === "\u0003") {
          abort();
        } else if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          submit();
        } else if (ch === "\u007f" || ch === "\b") {
          value = Array.from(value).slice(0, -1).join("");
        } else if (ch >= " " && (ch < "\u007f" || ch > "\u009f")) {
          value += ch;
        }
      }
    }

    output.write(question);
    try {
      setRawMode(true);
    } catch (err) {
      reject(new CliError(`Could not read the password from the terminal: ${errorMessage(err)}`, { exitCode: EXIT_RUNTIME }));
      return;
    }
    input.resume();
    input.on("data", onData);
    input.once("end", onEnd);
    input.once("close", onEnd);
    input.once("error", onError);
  });
}

/** The most `--password-stdin` reads: a password is a few bytes, and a stray file must not be buffered whole. */
export const MAX_STDIN_BYTES = 64 * 1024;

/**
 * Everything on the stream (at most 64 KiB), with the trailing line break(s) removed: a password piped by `echo` or a
 * file. `keepTrailingNewline` keeps the text exactly as it arrived, for a document whose last line break is its own.
 */
export function readStdin(input: NodeJS.ReadableStream, options: { keepTrailingNewline?: boolean } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const cleanup = (): void => {
      input.removeListener("data", onData);
      input.removeListener("end", onEnd);
      input.removeListener("close", onEnd);
      input.removeListener("error", onError);
    };
    function onData(chunk: Buffer | string): void {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += bytes.byteLength;
      if (total > MAX_STDIN_BYTES) {
        cleanup();
        reject(new CliError(`Input on stdin is longer than ${MAX_STDIN_BYTES} bytes.`, { exitCode: EXIT_VALIDATION }));
        return;
      }
      chunks.push(bytes);
    }
    function onEnd(): void {
      cleanup();
      const text = Buffer.concat(chunks).toString("utf8");
      resolve(options.keepTrailingNewline === true ? text : text.replace(/[\r\n]+$/, ""));
    }
    function onError(err: Error): void {
      cleanup();
      reject(err);
    }
    input.on("data", onData);
    input.once("end", onEnd);
    input.once("close", onEnd);
    input.once("error", onError);
  });
}

/**
 * True when the action may go ahead: `yes` was passed, or a person typed y/yes.
 * Without a terminal and without `yes` the answer is no, so a script never hangs on a prompt or confirms by accident.
 */
export async function confirmPrompt(message: string, yes: boolean, io: PromptIO): Promise<boolean> {
  if (yes) {
    return true;
  }
  if (io.input.isTTY !== true) {
    return false;
  }
  const answer = await promptLine(message, io);
  return /^(?:y|yes)$/i.test(answer.trim());
}
