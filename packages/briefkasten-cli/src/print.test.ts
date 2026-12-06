import { describe, expect, it } from "vitest";
import { deleted, legalNote, printer } from "./print";

function capture(): {
  readonly lines: string[];
  readonly io: Parameters<ReturnType<typeof deleted>>[1];
} {
  const lines: string[] = [];
  return {
    lines,
    io: {
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
      prompt: () => Promise.resolve(undefined),
      acceptTerms: () => Promise.resolve("no-terminal"),
      exit: () => undefined,
    },
  };
}

describe("printers", () => {
  it("print an answer for a person, an unexpected one as JSON, and a deletion", () => {
    const { lines, io } = capture();
    const show = printer("events.redeliver", (output, out) => out.out(`queued ${output.queued}`));
    show({ queued: 2 }, io);
    show({ other: true }, io);
    deleted("token")({ deleted: true }, io);
    expect(lines).toEqual(["queued 2", JSON.stringify({ other: true }, null, 2), "token deleted"]);
  });
});

describe("legalNote", () => {
  it("notes terms that wait to be accepted, and nothing otherwise", () => {
    const legal = {
      terms_url: "https://a.example/legal/terms",
      privacy_url: "https://a.example/legal/privacy",
      terms_version: "2",
      privacy_version: "1",
      accepted: { terms_version: "1", privacy_version: "1", accepted_at: "2026-11-01T00:00:00Z" },
      needs_acceptance: true,
    };
    expect(legalNote(legal)).toHaveLength(2);
    expect(legalNote({ ...legal, needs_acceptance: false })).toEqual([]);
    expect(legalNote(undefined)).toEqual([]);
  });
});
