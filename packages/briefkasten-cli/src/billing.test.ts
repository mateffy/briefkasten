import { runCommand } from "citty";
import { describe, expect, it } from "vitest";
import { billingCommand } from "./billing";
import { harness, json, on, whoami, type Harness } from "./test-kit";

const URL_A = "https://a.example";

async function target(billing: boolean): Promise<Harness> {
  const h = await harness({ BRIEFKASTEN_URL: URL_A, BRIEFKASTEN_TOKEN: "tok" });
  h.routes.push(on("GET", "/api/v1/whoami", () => json(whoami({ billing }))));
  return h;
}

describe("billing", () => {
  it("is refused where the target offers none, and on the local target", async () => {
    const h = await target(false);
    await runCommand(billingCommand(h.deps), { rawArgs: ["status"] });
    expect(h.io.err).toEqual(["error: this target does not offer billing"]);
    expect(h.io.exitCode).toBe(1);
    const local = await harness({ BRIEFKASTEN_URL: "local" });
    local.local.answer = () => whoami({ billing: true });
    await runCommand(billingCommand(local.deps), { rawArgs: ["status"] });
    expect(local.io.err).toEqual(["error: this target does not offer billing"]);
  });

  it("shows the status from the target's billing API", async () => {
    const h = await target(true);
    h.routes.push(on("GET", "/api/v1/billing", () => json({ plan: "free" })));
    await runCommand(billingCommand(h.deps), { rawArgs: ["status"] });
    expect(h.io.out).toEqual([JSON.stringify({ plan: "free" }, null, 2)]);
    expect(h.requests[1]?.headers.get("authorization")).toBe("Bearer tok");
  });

  it("answers a page to pay on", async () => {
    const h = await target(true);
    h.routes.push(
      on("POST", "/api/v1/billing/checkout", () => json({ url: "https://pay.example/x" })),
    );
    await runCommand(billingCommand(h.deps), { rawArgs: ["upgrade", "--plan", "team"] });
    await runCommand(billingCommand(h.deps), { rawArgs: ["upgrade", "--json"] });
    expect(await h.requests[1]?.json()).toEqual({ plan: "team" });
    expect(await h.requests[3]?.json()).toEqual({});
    expect(h.io.out).toEqual([
      "open this to pay: https://pay.example/x",
      JSON.stringify({ url: "https://pay.example/x" }, null, 2),
    ]);
  });

  it("says why the billing API refused, and prints an answer without a URL as it is", async () => {
    const h = await target(true);
    const answers = [
      json({ error: { message: "card declined" } }, 402),
      new Response("oops", { status: 500 }),
      json({ pending: true }),
    ];
    h.routes.push(on("POST", "/api/v1/billing/checkout", () => answers.shift() ?? json({})));
    await runCommand(billingCommand(h.deps), { rawArgs: ["upgrade"] });
    await runCommand(billingCommand(h.deps), { rawArgs: ["upgrade"] });
    await runCommand(billingCommand(h.deps), { rawArgs: ["upgrade"] });
    expect(h.io.err).toEqual(["error: billing: card declined", "error: billing: HTTP 500"]);
    expect(h.io.out).toEqual([JSON.stringify({ pending: true }, null, 2)]);
  });

  it("calls without a token when there is none", async () => {
    const h = await harness({ BRIEFKASTEN_URL: URL_A });
    h.routes.push(on("GET", "/api/v1/whoami", () => json(whoami({ billing: true }))));
    h.routes.push(on("GET", "/api/v1/billing", () => json({})));
    await runCommand(billingCommand(h.deps), { rawArgs: ["status"] });
    expect(h.requests[1]?.headers.get("authorization")).toBeNull();
  });
});
