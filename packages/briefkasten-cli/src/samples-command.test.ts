import { runCommand } from "citty";
import { describe, expect, it } from "vitest";
import { samplesCommand } from "./samples-command";
import { harness, json, on } from "./test-kit";

const ADAPTERS = {
  adapters: [
    {
      id: "github",
      name: "GitHub",
      samples: [
        { event: "push", title: "Commits pushed to main" },
        { event: "issues.opened", title: "An issue was opened" },
      ],
    },
    {
      id: "generic",
      name: "Generic webhook",
      samples: [{ event: "cron.ran", title: "A cron job checks in" }],
    },
  ],
};

describe("source samples", () => {
  it("lists one adapter's samples, every adapter's, or JSON", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example", BRIEFKASTEN_TOKEN: "tok" });
    h.routes.push(on("GET", "/api/v1/adapters", () => json(ADAPTERS)));
    await runCommand(samplesCommand(h.deps), { rawArgs: ["github"] });
    expect(h.io.out).toEqual([
      "github (GitHub)",
      "  push           Commits pushed to main",
      "  issues.opened  An issue was opened",
    ]);
    h.io.out.length = 0;
    await runCommand(samplesCommand(h.deps), { rawArgs: [] });
    expect(h.io.out).toHaveLength(5);
    h.io.out.length = 0;
    await runCommand(samplesCommand(h.deps), { rawArgs: ["generic", "--json"] });
    expect(JSON.parse(h.io.out[0] ?? "")).toEqual({ adapters: [ADAPTERS.adapters[1]] });
    expect(h.requests[0]?.headers.get("authorization")).toBe("Bearer tok");
  });

  it("names the adapters there are when one is unknown", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "https://a.example" });
    h.routes.push(on("GET", "/api/v1/adapters", () => json(ADAPTERS)));
    await runCommand(samplesCommand(h.deps), { rawArgs: ["gitlab"] });
    expect(h.io.err).toEqual(["error: the target has no adapter gitlab (it has: github, generic)"]);
    expect(h.io.exitCode).toBe(1);
    const empty = await harness({ BRIEFKASTEN_URL: "https://a.example" });
    empty.routes.push(on("GET", "/api/v1/adapters", () => json({ adapters: [] })));
    await runCommand(samplesCommand(empty.deps), { rawArgs: [] });
    expect(empty.io.err).toEqual(["error: the target offers no adapters"]);
  });
});
