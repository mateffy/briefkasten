import { defineCommand, runCommand } from "citty";
import { describe, expect, it } from "vitest";
import { buildCli } from "./cli";
import { catalogue, catalogueLines, catalogueOf, type Catalogue } from "./commands";
import { harness } from "./test-kit";

describe("catalogueOf", () => {
  it("reads positionals, flags, switches on by default and subcommands, however they are given", async () => {
    const leaf = defineCommand({
      meta: () => ({ name: "leaf", description: "A leaf" }),
      args: () =>
        Promise.resolve({
          id: { type: "positional", description: "The id" },
          kind: { type: "enum", options: ["a"] },
          wait: {
            type: "boolean",
            default: true,
            description: "Wait",
            negativeDescription: "Stop",
          },
          quiet: { type: "boolean", default: true },
          json: { type: "boolean", description: "JSON" },
          ack: { type: "boolean", description: "Ack", negativeDescription: "No receipts" },
        }),
    });
    const root = defineCommand({
      meta: Promise.resolve({}),
      subCommands: () => ({ leaf: () => leaf, lazy: Promise.resolve(defineCommand({})) }),
    });
    expect(await catalogueOf("root", root)).toEqual({
      name: "root",
      description: "",
      positionals: [],
      flags: [],
      subcommands: [
        {
          name: "leaf",
          description: "A leaf",
          positionals: [{ name: "id", description: "The id" }],
          flags: [
            { name: "kind", type: "string", description: "" },
            { name: "wait", type: "boolean", description: "Wait" },
            { name: "no-wait", type: "boolean", description: "Stop" },
            { name: "quiet", type: "boolean", description: "" },
            { name: "no-quiet", type: "boolean", description: "" },
            { name: "json", type: "boolean", description: "JSON" },
            { name: "ack", type: "boolean", description: "Ack" },
            { name: "no-ack", type: "boolean", description: "No receipts" },
          ],
          subcommands: [],
        },
        { name: "lazy", description: "", positionals: [], flags: [], subcommands: [] },
      ],
    });
  });
});

describe("the commands command", () => {
  it("lists the whole CLI, as JSON or one line per command", async () => {
    const h = await harness();
    await runCommand(buildCli(h.deps), { rawArgs: ["commands", "--json"] });
    const listed: Catalogue = JSON.parse(h.io.out[0] ?? "");
    expect(listed.version).toBe("9.9.9");
    expect(listed.globalFlags).toEqual(["help", "version"]);
    const names = listed.commands.map((each) => each.name);
    expect(names).toContain("listen");
    expect(names).toContain("commands");
    expect(names).toContain("skill");
    const login = listed.commands.find((each) => each.name === "login");
    expect(login?.flags.map((flag) => flag.name)).toEqual(
      expect.arrayContaining(["code", "mfa", "wait", "no-wait", "accept-terms", "json"]),
    );
    const listen = listed.commands.find((each) => each.name === "listen");
    expect(listen?.flags.map((flag) => flag.name)).toEqual(
      expect.arrayContaining(["since", "once", "count", "timeout", "filter"]),
    );
    const token = listed.commands.find((each) => each.name === "token");
    const create = token?.subcommands.find((each) => each.name === "create");
    expect(create?.flags.map((flag) => flag.name)).toContain("scope");
    expect(await catalogue(buildCli(h.deps), "1.0.0")).toEqual({ ...listed, version: "1.0.0" });

    await runCommand(buildCli(h.deps), { rawArgs: ["commands"] });
    expect(h.io.out).toContain("briefkasten openapi");
    expect(h.io.out).toContain(
      "briefkasten project ls  --target --token --config --tenant --json --params",
    );
    expect(h.io.out.some((line) => line.startsWith("briefkasten token create  "))).toBe(true);
  });

  it("puts a group's subcommands under its name", () => {
    expect(
      catalogueLines([
        {
          name: "g",
          description: "",
          positionals: [],
          flags: [],
          subcommands: [
            { name: "s", description: "", positionals: [], flags: [], subcommands: [] },
          ],
        },
      ]),
    ).toEqual(["g s"]);
  });
});
