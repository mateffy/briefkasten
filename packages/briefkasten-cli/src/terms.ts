/**
 * Accepting an instance's terms on a first sign-in: the URLs, then one keypress. The terminal is
 * read in raw mode, so the key acts at once (no Enter after it), and its mode is put back on
 * every way out, Ctrl-C included.
 */

/** The prompt, exactly. */
export const TERMS_PROMPT = "Press Enter to accept, Esc to quit";

/** What the person pressed: accept, quit, or nothing to ask (standard input is no terminal). */
export type TermsAnswer = "accept" | "quit" | "no-terminal";

/** The part of a terminal's standard input a keypress needs. */
export interface KeyInput {
  readonly isTTY?: boolean;
  readonly isRaw?: boolean;
  setRawMode(raw: boolean): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

const ACCEPT: ReadonlySet<string> = new Set(["\r", "\n", "y", "Y"]);
/** Esc, q, n, and Ctrl-C, which raw mode hands over as a character instead of a signal. */
const QUIT: ReadonlySet<string> = new Set(["\u001b", "q", "Q", "n", "N", "\u0003"]);

/** Waits for one key that accepts or quits; any other key is ignored. */
export function readTermsKey(input: KeyInput, write: (text: string) => void): Promise<TermsAnswer> {
  if (input.isTTY !== true) {
    return Promise.resolve("no-terminal");
  }
  write(`${TERMS_PROMPT} `);
  const wasRaw = input.isRaw === true;
  input.setRawMode(true);
  input.resume();
  return new Promise<TermsAnswer>((resolve) => {
    const listener = (chunk: Buffer | string): void => {
      const key = chunk.toString();
      const answer = ACCEPT.has(key) ? "accept" : QUIT.has(key) ? "quit" : undefined;
      if (answer === undefined) {
        return;
      }
      // Every way out goes through here: the terminal is put back before the answer is given.
      input.off("data", listener);
      input.setRawMode(wasRaw);
      input.pause();
      write("\n");
      resolve(answer);
    };
    input.on("data", listener);
  });
}
