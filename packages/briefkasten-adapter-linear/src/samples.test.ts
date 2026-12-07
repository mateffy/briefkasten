import { briefkasten, send } from "briefkasten";
import { describe, expect, it } from "vitest";
import { adapter, linear } from "./linear";
import { samples } from "./samples";

describe("linear samples", () => {
  it("every sample passes the adapter's verification and freshness check and yields an event", async () => {
    const context = { secret: "lin_wh_test", now: Date.now(), id: "dlv_1" };
    const instance = adapter.create(
      {},
      { tenant: "t", project: "p", source: "linear", secrets: [context.secret] },
    );
    const events: string[] = [];
    for (const sample of samples) {
      const delivery = await sample.delivery(context);
      const result = await instance.handleWebhook(
        new Request("http://gateway/hooks/linear", {
          method: "POST",
          headers: delivery.headers,
          body: delivery.body,
        }),
        { rest: "" },
      );
      expect(result.response.status, sample.event).toBe(202);
      events.push(...result.events.map((each) => `${each.event} ${each.target}`));
    }
    expect(events).toEqual(["issue DEV-42", "issue DEV-42", "agent_session DEV-42"]);
    expect(adapter.name).toBe("Linear");
    expect(adapter.samples).toBe(samples);
  });
});

describe("linear builders, embedded", () => {
  it("every builder's delivery, sent signed, is verified by an embedded app and runs its handlers", async () => {
    const secret = "lin_wh_test";
    const hooks = briefkasten({
      sources: { lin: linear({ secrets: [secret] }) },
      log: () => undefined,
    });
    const titles: string[] = [];
    const events: string[] = [];
    hooks.on("lin:issue", (event) => {
      titles.push(`${String(event.body["identifier"])} ${String(event.body["title"])}`);
    });
    hooks.on("lin:**", (event) => {
      events.push(event.event);
    });
    for (const sample of samples) {
      const delivery = await sample.delivery({ secret, now: Date.now(), id: "d1" });
      const answer = await hooks.fetch(
        new Request("https://app.example/webhooks/lin", {
          method: "POST",
          headers: delivery.headers,
          body: delivery.body,
        }),
      );
      expect(answer.status, sample.event).toBe(202);
    }
    const result = await send({
      url: "https://app.example/webhooks/lin",
      secret,
      delivery: linear.events.issue.create({
        repo: "OPS",
        number: 9,
        title: "Fix login",
        author: "grace",
      }),
      fetch: hooks.fetch,
    });
    expect(result.status).toBe(202);
    const forged = await send({
      url: "https://app.example/webhooks/lin",
      secret: "another-secret",
      delivery: linear.events.issue.create({
        repo: "OPS",
        number: 9,
        title: "Fix login",
        author: "grace",
      }),
      fetch: hooks.fetch,
    });
    expect(forged.status).toBe(401);
    await hooks.idle();
    expect(events).toHaveLength(3 + 1);
    expect(titles.at(-1)).toBe("OPS-9 Fix login");
  });
});
