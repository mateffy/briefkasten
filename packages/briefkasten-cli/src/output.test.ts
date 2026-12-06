import { BriefkastenError, DeviceFlowError } from "briefkasten";
import { describe, expect, it } from "vitest";
import { codeOf, guarded, pretty, table } from "./output";
import { harness } from "./test-kit";

describe("output", () => {
  it("names a failure's code", () => {
    expect(codeOf(new BriefkastenError("read_only", "x"))).toBe("read_only");
    expect(codeOf(new DeviceFlowError("slow_down"))).toBe("slow_down");
    expect(codeOf(new Error("x"))).toBe("error");
  });

  it("prints a failure for people or as JSON, and exits 1", async () => {
    const { deps, io } = await harness();
    await guarded(deps.io, false, () => Promise.reject(new Error("broken")));
    await guarded(deps.io, true, () =>
      Promise.reject(new BriefkastenError("not_found", "no project x")),
    );
    await guarded(deps.io, true, () =>
      Promise.reject(new BriefkastenError("bad_request", "no match", { attemptsLeft: 2 })),
    );
    await guarded(deps.io, true, () => Promise.reject(new Error("plain")));
    await guarded(deps.io, false, () => Promise.resolve());
    expect(io.err).toEqual(["error: broken"]);
    expect(io.out).toEqual([
      JSON.stringify({ error: { code: "not_found", message: "no project x" } }),
      JSON.stringify({
        error: { code: "bad_request", message: "no match", details: { attemptsLeft: 2 } },
      }),
      JSON.stringify({ error: { code: "error", message: "plain" } }),
    ]);
    expect(io.exitCode).toBe(1);
  });

  it("aligns columns and indents JSON", () => {
    expect(
      table([
        ["a", "bb", "c"],
        ["ccc", "d", "e"],
      ]),
    ).toEqual(["a    bb  c", "ccc  d   e"]);
    expect(table([["a", "b", "c"], ["dd"]])).toEqual(["a   b  c", "dd"]);
    expect(pretty({ a: 1 })).toBe('{\n  "a": 1\n}');
  });
});
