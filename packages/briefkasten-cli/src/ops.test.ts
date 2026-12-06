import { runCommand } from "citty";
import { describe, expect, it } from "vitest";
import {
  inputOf,
  invoke,
  opCommand,
  paramsOf,
  repeated,
  targetFlags,
  text,
  type OpSpec,
} from "./ops";
import { harness } from "./test-kit";

const SPEC: OpSpec = {
  name: "add",
  op: "sources.create",
  description: "d",
  fields: [
    { arg: "adapter", description: "a", kind: "positional" },
    { arg: "project", description: "p", kind: "string" },
    { arg: "option", field: "options", description: "o", kind: "options" },
    { arg: "filter", field: "filters", description: "f", kind: "list" },
    { arg: "rotate", field: "rotateSecret", description: "r", kind: "boolean" },
  ],
  fixed: { fixed: true },
};

describe("arguments", () => {
  it("reads text arguments and the target flags", () => {
    expect(text({ a: "x", b: "", c: 1 }, "a")).toBe("x");
    expect(text({ b: "" }, "b")).toBeUndefined();
    expect(text({ c: 1 }, "c")).toBeUndefined();
    expect(targetFlags({ target: "local", token: "t", config: "c.json", tenant: "acme" })).toEqual({
      target: "local",
      token: "t",
      config: "c.json",
      tenant: "acme",
    });
  });

  it("collects repeated flags in both spellings", () => {
    expect(repeated(["--filter", "a", "--filter=b", "--other", "x", "--filter"], "filter")).toEqual(
      ["a", "b"],
    );
  });

  it("parses --params as a JSON object only", () => {
    expect(paramsOf(undefined)).toEqual({});
    expect(paramsOf('{"a":1}')).toEqual({ a: 1 });
    expect(() => paramsOf("nope")).toThrow(/JSON object/);
    expect(() => paramsOf("[1]")).toThrow(/JSON object/);
    expect(() => paramsOf("null")).toThrow(/JSON object/);
  });

  it("builds the input from fields, defaults and --params", () => {
    const input = inputOf(
      SPEC,
      { adapter: "github", project: "p", rotate: true, params: '{"project":"q"}' },
      ["--option", 'repos=["a/b"]', "--option=plain=text", "--filter", "x,y"],
    );
    expect(input).toEqual({
      fixed: true,
      adapter: "github",
      project: "q",
      rotateSecret: true,
      options: { repos: ["a/b"], plain: "text" },
      filters: ["x", "y"],
    });
    expect(
      inputOf(
        { ...SPEC, prepare: (each) => ({ ...each, name: each["adapter"] }) },
        { adapter: "g" },
        [],
      ),
    ).toEqual({
      fixed: true,
      adapter: "g",
      name: "g",
    });
    expect(() => inputOf(SPEC, {}, ["--option", "novalue"])).toThrow(/key=value/);
  });
});

describe("invoke", () => {
  it("refuses an input the operation does not accept before connecting", async () => {
    const { deps, local } = await harness({ BRIEFKASTEN_URL: "local" });
    await expect(invoke(deps, {}, "projects.create", {})).rejects.toThrow(/name/);
    expect(local.calls).toEqual([]);
  });
});

describe("opCommand", () => {
  it("prints the human answer, or JSON with --json, or JSON without a printer", async () => {
    const { deps, io, local } = await harness({ BRIEFKASTEN_URL: "local" });
    local.answer = () => ({ name: "acme-shop" });
    const printed: OpSpec = {
      name: "add",
      op: "projects.create",
      description: "d",
      fields: [{ arg: "name", description: "n", kind: "positional" }],
      print: (_output, out) => out.out("human"),
    };
    await runCommand(opCommand(deps, printed), { rawArgs: ["acme-shop"] });
    await runCommand(opCommand(deps, printed), { rawArgs: ["acme-shop", "--json"] });
    const { print: _print, ...unprinted } = printed;
    await runCommand(opCommand(deps, unprinted), { rawArgs: ["acme-shop"] });
    expect(io.out).toEqual([
      "human",
      JSON.stringify({ name: "acme-shop" }, null, 2),
      JSON.stringify({ name: "acme-shop" }, null, 2),
    ]);
    expect(local.calls).toEqual([
      { id: "projects.create", input: { name: "acme-shop" } },
      { id: "projects.create", input: { name: "acme-shop" } },
      { id: "projects.create", input: { name: "acme-shop" } },
    ]);
  });

  it("prints a failure and exits 1", async () => {
    const { deps, io } = await harness({ BRIEFKASTEN_URL: "local" });
    await runCommand(opCommand(deps, { name: "add", op: "projects.create", description: "d" }), {
      rawArgs: ["--json"],
    });
    expect(io.exitCode).toBe(1);
    expect(JSON.parse(io.out[0] ?? "")).toMatchObject({ error: { code: "bad_request" } });
  });
});
