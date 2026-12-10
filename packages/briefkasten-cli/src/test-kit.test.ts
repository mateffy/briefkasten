import { describe, expect, it } from "vitest";
import { harness, json, on } from "./test-kit";

describe("the test kit", () => {
  it("answers from its routes, else a 404", async () => {
    const h = await harness();
    h.routes.push(on("GET", "/a", () => json({ a: 1 })));
    expect(await (await h.deps.fetch(new Request("https://x.example/a"))).json()).toEqual({ a: 1 });
    expect((await h.deps.fetch(new Request("https://x.example/b"))).status).toBe(404);
    expect(
      (await h.deps.fetch(new Request("https://x.example/a", { method: "POST" }))).status,
    ).toBe(404);
    expect(h.requests).toHaveLength(3);
  });

  it("fakes the local gateway: valid answers, thrown errors, refused bad answers", async () => {
    const h = await harness();
    const local = await h.deps.openLocal("x");
    // Unless a test says what it answers, it answers an empty object, which few operations accept.
    await expect(local.caller.call("projects.list", {})).rejects.toThrow(/bad answer/);
    h.local.answer = () => ({ projects: [] });
    expect(await local.caller.call("projects.list", {})).toEqual({ projects: [] });
    h.local.answer = () => new Error("boom");
    await expect(local.caller.call("projects.list", {})).rejects.toThrow("boom");
    h.local.answer = () => ({ nope: true });
    await expect(local.caller.call("projects.list", {})).rejects.toThrow(/bad answer/);
    await local.close();
    expect(h.local.closed).toBe(1);
  });

  it("fakes the terminal, the clock, the stop signal and the served gateway", async () => {
    const h = await harness();
    h.io.answers.push("yes");
    expect(await h.deps.io.prompt("?")).toBe("yes");
    await h.deps.sleep(5);
    expect(h.deps.now()).toBe(1_000_005);
    expect(h.deps.stopped().aborted).toBe(false);
    const served = await h.deps.serveInstance({ configPath: "c" });
    await served.close();
    expect(h.served.closed).toBe(1);
    h.input.push("line");
    const lines: string[] = [];
    for await (const line of h.deps.lines()) {
      lines.push(line);
    }
    expect(lines).toEqual(["line"]);
  });

  it("fakes name lookups and file watchers", async () => {
    const h = await harness();
    expect(await h.deps.resolve("localhost")).toEqual(["127.0.0.1", "::1"]);
    expect(await h.deps.resolve("nowhere.example")).toEqual([]);
    let changes = 0;
    const stop = h.deps.watch("/x/briefkasten.forward.json", () => {
      changes += 1;
    });
    h.watchers[0]?.changed();
    expect(changes).toBe(1);
    stop();
    expect(h.watchers[0]?.stopped).toBe(true);
  });
});
