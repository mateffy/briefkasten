import { runCommand } from "citty";
import { describe, expect, it } from "vitest";
import { buildCli } from "./cli";
import { harness, whoami } from "./test-kit";

describe("the briefkasten command", () => {
  it("runs a management command against the local target", async () => {
    const h = await harness();
    h.local.answer = (id) =>
      id === "sources.create"
        ? {
            project: "acme-shop",
            name: "github",
            adapter: "github",
            options: {},
            hookUrl: "https://h/x",
            secret: "s",
          }
        : { name: "acme-shop" };
    await runCommand(buildCli(h.deps), {
      rawArgs: ["project", "add", "acme-shop", "--target", "local"],
    });
    await runCommand(buildCli(h.deps), {
      rawArgs: [
        "source",
        "add",
        "github",
        "--project",
        "acme-shop",
        "--target",
        "local",
        "--option",
        'repos=["o/r"]',
      ],
    });
    expect(h.local.calls).toEqual([
      { id: "projects.create", input: { name: "acme-shop" } },
      {
        id: "sources.create",
        input: { adapter: "github", project: "acme-shop", options: { repos: ["o/r"] } },
      },
    ]);
    expect(h.io.out[0]).toBe("project acme-shop created");
    expect(h.io.out[2]).toBe("  hook URL: https://h/x");
  });

  it("prints the OpenAPI document", async () => {
    const h = await harness();
    await runCommand(buildCli(h.deps), { rawArgs: ["openapi"] });
    expect(JSON.parse(h.io.out[0] ?? "")).toMatchObject({
      openapi: "3.1.0",
      info: { version: "9.9.9" },
    });
  });

  it("serves MCP over the input lines against the target", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "local" });
    h.local.answer = () => ({ projects: [] });
    h.input.push(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "projects_list" },
      }),
    );
    await runCommand(buildCli(h.deps), { rawArgs: ["mcp"] });
    expect(JSON.parse(h.io.out[0] ?? "")).toMatchObject({
      id: 1,
      result: { structuredContent: { projects: [] } },
    });
    expect(h.local.closed).toBe(1);
  });

  it("knows who you are and how much you used", async () => {
    const h = await harness({ BRIEFKASTEN_URL: "local" });
    h.local.answer = (id) =>
      id === "whoami" ? whoami() : { tenant: "default", from: "a", to: "b", by: [], rows: [] };
    await runCommand(buildCli(h.deps), { rawArgs: ["whoami"] });
    await runCommand(buildCli(h.deps), { rawArgs: ["usage", "--by", "day,source"] });
    expect(h.local.calls[1]).toEqual({ id: "usage", input: { by: ["day", "source"] } });
    expect(h.io.out).toEqual([
      "ops@a.example on tenant default (active)",
      "instance: self-hosted, single mode, https://a.example",
      "plan: self-hosted; scopes: manage",
      "default: a – b",
    ]);
  });
});
