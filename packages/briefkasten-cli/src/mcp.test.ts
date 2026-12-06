import { BriefkastenError, READERS, type ApiCaller } from "briefkasten";
import { describe, expect, it } from "vitest";
import { mcpServer, PROTOCOL_VERSION, serveMcp, toolName, toolOperations, tools } from "./mcp";

function caller(answer: (id: string, input: unknown) => unknown): ApiCaller & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    call(id, input) {
      calls.push({ id, input });
      const value = answer(id, input);
      if (value instanceof Error) {
        return Promise.reject(value);
      }
      const parsed = READERS[id].readOutput(value);
      return parsed.success
        ? Promise.resolve(parsed.data)
        : Promise.reject(new Error("bad fake answer"));
    },
  };
}

async function ask(
  handle: (line: string) => Promise<string | undefined>,
  message: unknown,
): Promise<unknown> {
  const answer = await handle(JSON.stringify(message));
  return answer === undefined ? undefined : JSON.parse(answer);
}

/**
 * Two lines a client sends.
 *
 * @yields A request, then a notification.
 */
async function* lines(): AsyncIterable<string> {
  yield JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  yield JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" });
}

describe("the MCP tools", () => {
  it("are the API's operations without signing in", () => {
    const ids = toolOperations().map((operation) => operation.id);
    expect(ids).toContain("projects.create");
    expect(ids.some((id) => id.startsWith("auth."))).toBe(false);
    expect(toolName("projects.create")).toBe("projects_create");
    const create = tools().find((tool) => tool.name === "projects_create");
    expect(create?.description).toBe("Create a project");
    expect(create?.inputSchema).toMatchObject({ type: "object", required: ["name"] });
    expect(create?.inputSchema).not.toHaveProperty("$schema");
  });
});

describe("mcpServer", () => {
  it("initializes, pings and lists its tools; notifications get no answer", async () => {
    const handle = mcpServer(
      caller(() => ({})),
      "1.2.3",
    );
    expect(await ask(handle, { jsonrpc: "2.0", id: 1, method: "initialize", params: {} })).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "briefkasten", version: "1.2.3" },
      },
    });
    expect(
      await ask(handle, { jsonrpc: "2.0", method: "notifications/initialized" }),
    ).toBeUndefined();
    expect(await ask(handle, { jsonrpc: "2.0", id: 2, method: "ping" })).toEqual({
      jsonrpc: "2.0",
      id: 2,
      result: {},
    });
    expect(await ask(handle, { jsonrpc: "2.0", id: 3, method: "tools/list" })).toMatchObject({
      result: { tools: tools() },
    });
    expect(await handle("   ")).toBeUndefined();
  });

  it("answers protocol errors", async () => {
    const handle = mcpServer(
      caller(() => ({})),
      "1",
    );
    expect(JSON.parse((await handle("{nope")) ?? "")).toMatchObject({
      id: null,
      error: { code: -32700 },
    });
    expect(await ask(handle, { jsonrpc: "2.0", id: 4 })).toMatchObject({
      id: 4,
      error: { code: -32600 },
    });
    expect(await ask(handle, { jsonrpc: "2.0" })).toMatchObject({
      id: null,
      error: { code: -32600 },
    });
    expect(await ask(handle, { jsonrpc: "2.0", id: 5, method: "resources/list" })).toMatchObject({
      error: { code: -32601 },
    });
    expect(
      await ask(handle, {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: { name: "auth_logout" },
      }),
    ).toMatchObject({
      error: { code: -32602, message: "unknown tool auth_logout" },
    });
    expect(
      await ask(handle, { jsonrpc: "2.0", id: 7, method: "tools/call", params: {} }),
    ).toMatchObject({
      error: { code: -32602 },
    });
  });

  it("calls a tool through the target and answers its output", async () => {
    const fake = caller((id) =>
      id === "projects.list" ? { projects: [] } : { name: "acme-shop" },
    );
    const handle = mcpServer(fake, "1");
    expect(
      await ask(handle, {
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "projects_create", arguments: { name: "acme-shop" } },
      }),
    ).toEqual({
      jsonrpc: "2.0",
      id: 8,
      result: {
        content: [{ type: "text", text: JSON.stringify({ name: "acme-shop" }, null, 2) }],
        structuredContent: { name: "acme-shop" },
      },
    });
    expect(fake.calls).toEqual([{ id: "projects.create", input: { name: "acme-shop" } }]);
    expect(
      await ask(handle, {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "projects_list" },
      }),
    ).toMatchObject({ result: { structuredContent: { projects: [] } } });
  });

  it("answers a refused call or bad arguments as a tool error", async () => {
    const answers: unknown[] = [
      new BriefkastenError("conflict", "project acme-shop exists"),
      new Error("network down"),
    ];
    const handle = mcpServer(
      caller(() => answers.shift()),
      "1",
    );
    const call = (id: number, args: unknown): Promise<unknown> =>
      ask(handle, {
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "projects_create", arguments: args },
      });
    expect(await call(10, { name: "acme-shop" })).toMatchObject({
      result: {
        isError: true,
        content: [{ type: "text", text: "conflict: project acme-shop exists" }],
      },
    });
    expect(await call(11, { name: "acme-shop" })).toMatchObject({
      result: { isError: true, content: [{ text: "network down" }] },
    });
    expect(await call(12, { name: "Not A Name" })).toMatchObject({
      result: {
        isError: true,
        content: [{ text: expect.stringMatching(/^invalid arguments: name/) }],
      },
    });
  });
});

describe("serveMcp", () => {
  it("answers each line that needs an answer", async () => {
    const written: string[] = [];
    await serveMcp(
      lines(),
      (line) => written.push(line),
      mcpServer(
        caller(() => ({})),
        "1",
      ),
    );
    expect(written).toEqual([JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })]);
  });
});
