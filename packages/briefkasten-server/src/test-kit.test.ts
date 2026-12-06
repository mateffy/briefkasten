import { describe, expect, it } from "vitest";
import {
  countingRandom,
  echoAdapter,
  loose,
  memoryConfig,
  multi,
  outbox,
  settingsFor,
  tenant,
} from "./test-kit";

describe("the test kit", () => {
  it("counts its randomness up, call by call", () => {
    const random = countingRandom();
    expect([...random(2)]).toEqual([1, 1]);
    expect([...random(1)]).toEqual([2]);
  });

  it("has an echo adapter that answers what a delivery asks, and starts with a record", async () => {
    const started: string[] = [];
    const echo = echoAdapter(started).create(
      {},
      { tenant: "t", project: "p", source: "broken", secrets: ["s"] },
    );
    const answer = (headers: Record<string, string>, body = "[]") =>
      echo.handleWebhook(new Request("http://x", { method: "POST", headers, body }), { rest: "" });
    expect((await answer({ "x-signature": "s", "x-status": "400" })).response.status).toBe(400);
    expect((await answer({})).response.status).toBe(401);
    await expect(answer({ "x-throw": "1" })).rejects.toThrow("the adapter broke");
    await expect(echo.start?.({ source: "broken" })).rejects.toThrow("no provider");
    expect(started).toEqual(["broken:-"]);
    expect(await echoAdapter().samples?.[1]?.delivery({ secret: "s", now: 0, id: "d" })).toEqual({
      headers: { "x-signature": "s" },
      body: "[]",
    });
    const any = loose.create({}, { tenant: "t", project: "p", source: "s", secrets: ["s"] });
    expect((await any.handleWebhook(new Request("http://x"), { rest: "" })).events).toEqual([]);
  });

  it("keeps the tenants of a config in memory, and mails into an outbox", async () => {
    const config = memoryConfig(
      await settingsFor({
        mode: "multi",
        mail: { kind: "resend", from: "a@example.com", apiKey: { $env: "KEY" } },
      }),
      [tenant("t_a")],
    );
    expect(await config.readOnly()).toBeUndefined();
    expect((await config.load()).settings.mail).toMatchObject({ apiKey: "resolved" });
    await config.apply("t_none", { kind: "project.create", project: "web" });
    await config.tenants?.update("t_none", { plan: "x" });
    expect(config.tenantsNow().map((each) => each.name)).toEqual(["t_a"]);
    const hosted = await multi({ adapters: [loose], deps: { version: "1" } });
    expect(hosted.gateway.hooks()).toHaveLength(1);
    const mail = outbox();
    expect(await mail.send({ to: "a@example.com", subject: "s", text: "t" })).toEqual({ id: "m1" });
  });
});
