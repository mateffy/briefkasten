import { describe, expect, it } from "vitest";
import { TERMS_PROMPT, readTermsKey, type KeyInput } from "./terms";

/** A terminal in memory: it records its raw mode and hands keys to whoever listens. */
function fakeTty(options: { readonly isTTY?: boolean; readonly isRaw?: boolean } = {}) {
  const listeners = new Set<(chunk: Buffer | string) => void>();
  const modes: boolean[] = [];
  const state = { resumed: 0, paused: 0 };
  const input: KeyInput = {
    isTTY: options.isTTY ?? true,
    isRaw: options.isRaw ?? false,
    setRawMode: (raw) => modes.push(raw),
    on: (_event, listener) => listeners.add(listener),
    off: (_event, listener) => listeners.delete(listener),
    resume: () => (state.resumed += 1),
    pause: () => (state.paused += 1),
  };
  const press = (key: string): void => {
    for (const listener of listeners) {
      listener(Buffer.from(key));
    }
  };
  return { input, modes, state, press, listeners };
}

async function answerTo(keys: readonly string[], isRaw = false) {
  const tty = fakeTty({ isRaw });
  const written: string[] = [];
  const answer = readTermsKey(tty.input, (text) => written.push(text));
  for (const key of keys) {
    tty.press(key);
  }
  return { answer: await answer, written, tty };
}

describe("the terms keypress", () => {
  it("accepts on Enter (either line ending) or y, at once and in raw mode", async () => {
    for (const key of ["\r", "\n", "y", "Y"]) {
      const { answer, written, tty } = await answerTo([key]);
      expect(answer).toBe("accept");
      expect(written).toEqual([`${TERMS_PROMPT} `, "\n"]);
      expect(tty.modes).toEqual([true, false]);
      expect(tty.listeners.size).toBe(0);
      expect(tty.state).toEqual({ resumed: 1, paused: 1 });
    }
  });

  it("quits on Esc, q, n and Ctrl-C, and puts the terminal back as it was", async () => {
    for (const key of ["\u001b", "q", "Q", "n", "N", "\u0003"]) {
      const { answer, tty } = await answerTo([key], true);
      expect(answer).toBe("quit");
      expect(tty.modes).toEqual([true, true]);
    }
  });

  it("ignores any other key", async () => {
    const { answer } = await answerTo(["x", " ", "\t", "y"]);
    expect(answer).toBe("accept");
  });

  it("asks nothing without a terminal", async () => {
    const tty = fakeTty({ isTTY: false });
    const written: string[] = [];
    expect(await readTermsKey(tty.input, (text) => written.push(text))).toBe("no-terminal");
    expect(written).toEqual([]);
    expect(tty.modes).toEqual([]);
    const { input } = fakeTty();
    const { isTTY: _tty, ...unknown } = input;
    expect(await readTermsKey(unknown, () => undefined)).toBe("no-terminal");
  });

  it("is the prompt the person sees", () => {
    expect(TERMS_PROMPT).toBe("Press Enter to accept, Esc to quit");
  });
});
