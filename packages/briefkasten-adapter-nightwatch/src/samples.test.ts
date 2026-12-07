import { briefkasten, send } from "briefkasten";
import { describe, expect, it } from "vitest";
import { adapter, nightwatch } from "./nightwatch";
import { samples } from "./samples";

describe("nightwatch samples", () => {
  it("every sample passes the adapter's verification and freshness check and yields an event", async () => {
    const context = { secret: "nw_test", now: Date.now(), id: "dlv_1" };
    const instance = adapter.create(
      {},
      { tenant: "t", project: "p", source: "nightwatch", secrets: [context.secret] },
    );
    const events: string[] = [];
    for (const sample of samples) {
      const delivery = await sample.delivery(context);
      const result = await instance.handleWebhook(
        new Request("http://gateway/hooks/nightwatch", {
          method: "POST",
          headers: delivery.headers,
          body: delivery.body,
        }),
        { rest: "" },
      );
      expect(result.response.status, sample.event).toBe(202);
      events.push(...result.events.map((each) => `${each.event} ${String(each.body["action"])}`));
    }
    expect(events).toEqual(["error opened", "error resolved"]);
  });
});

describe("nightwatch builders, embedded", () => {
  it("every builder's delivery, sent signed, is verified by an embedded app and runs its handlers", async () => {
    const secret = "nw_test";
    const hooks = briefkasten({
      sources: { nw: nightwatch({ secrets: [secret] }) },
      log: () => undefined,
    });
    const titles: string[] = [];
    const events: string[] = [];
    hooks.on("nw:error", (event) => {
      titles.push(`${event.body["action"]} ${String(event.body["title"])}`);
    });
    hooks.on("nw:**", (event) => {
      events.push(event.event);
    });
    for (const sample of samples) {
      const delivery = await sample.delivery({ secret, now: Date.now(), id: "d1" });
      const answer = await hooks.fetch(
        new Request("https://app.example/webhooks/nw", {
          method: "POST",
          headers: delivery.headers,
          body: delivery.body,
        }),
      );
      expect(answer.status, sample.event).toBe(202);
    }
    const result = await send({
      url: "https://app.example/webhooks/nw",
      secret,
      delivery: nightwatch.events.issue.opened({ title: "Fix login" }),
      fetch: hooks.fetch,
    });
    expect(result.status).toBe(202);
    const forged = await send({
      url: "https://app.example/webhooks/nw",
      secret: "another-secret",
      delivery: nightwatch.events.issue.opened({ title: "Fix login" }),
      fetch: hooks.fetch,
    });
    expect(forged.status).toBe(401);
    await hooks.idle();
    expect(events).toHaveLength(2 + 1);
    expect(titles.at(-1)).toBe("opened Fix login");
  });
});
