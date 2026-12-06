import {
  API,
  BriefkastenError,
  messageOf,
  operations,
  READERS,
  recordOf,
  zodErrorSummary,
  type ApiCaller,
  type Operation,
  type OperationId,
} from "briefkasten";
import { z } from "zod";

/**
 * `briefkasten mcp`: an MCP server over stdio (JSON-RPC 2.0, one message per line) whose tools
 * are the management API's operations, made from the same definitions as the HTTP API and the
 * CLI. An agent manages briefkasten the way a person does, against the current target.
 */

export const PROTOCOL_VERSION = "2025-06-18";

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;

export interface Tool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

function isOperationId(id: string): id is OperationId {
  return Object.hasOwn(READERS, id);
}

/** The operations an agent may call: all but signing in, which is the person's. */
function toolIds(): readonly OperationId[] {
  return operations()
    .map((operation) => operation.id)
    .filter(isOperationId)
    .filter((id) => !id.startsWith("auth."));
}

export function toolOperations(): readonly Operation[] {
  return toolIds().map((id) => API[id]);
}

export function toolName(id: string): string {
  return id.replaceAll(".", "_");
}

export function tools(): readonly Tool[] {
  return toolOperations().map((operation) => {
    const { $schema: _dialect, ...inputSchema } = z.toJSONSchema(operation.input, {
      io: "input",
      unrepresentable: "any",
    });
    return { name: toolName(operation.id), description: operation.summary, inputSchema };
  });
}

/** The operation a tool name stands for. */
function operationOf(name: string): OperationId | undefined {
  return toolIds().find((id) => toolName(id) === name);
}

interface Reply {
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
}

function failed(message: string): Record<string, unknown> {
  return { content: [{ type: "text", text: message }], isError: true };
}

async function callTool(caller: ApiCaller, params: Record<string, unknown>): Promise<Reply> {
  const name = typeof params["name"] === "string" ? params["name"] : "";
  const id = operationOf(name);
  if (id === undefined) {
    return { error: { code: INVALID_PARAMS, message: `unknown tool ${name}` } };
  }
  const input = READERS[id].readInput(params["arguments"] ?? {});
  if (!input.success) {
    return { result: failed(`invalid arguments: ${zodErrorSummary(input.error)}`) };
  }
  try {
    const output = await caller.call(id, input.data);
    return {
      result: {
        content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
        structuredContent: output,
      },
    };
  } catch (error) {
    const prefix = error instanceof BriefkastenError ? `${error.code}: ` : "";
    return { result: failed(`${prefix}${messageOf(error)}`) };
  }
}

async function reply(
  caller: ApiCaller,
  method: string,
  params: Record<string, unknown>,
  version: string,
): Promise<Reply> {
  switch (method) {
    case "initialize":
      return {
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "briefkasten", version },
        },
      };
    case "ping":
      return { result: {} };
    case "tools/list":
      return { result: { tools: tools() } };
    case "tools/call":
      return await callTool(caller, params);
    default:
      return { error: { code: METHOD_NOT_FOUND, message: `no method ${method}` } };
  }
}

/** One MCP server: give it a line, get the line to answer with (none for a notification). */
export function mcpServer(
  caller: ApiCaller,
  version: string,
): (line: string) => Promise<string | undefined> {
  return async (line) => {
    if (line.trim() === "") {
      return undefined;
    }
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: PARSE_ERROR, message: "not JSON" },
      });
    }
    const record = recordOf(message);
    const id: unknown = record["id"];
    const method = record["method"];
    if (typeof method !== "string") {
      return JSON.stringify({
        jsonrpc: "2.0",
        id: id ?? null,
        error: { code: INVALID_REQUEST, message: "no method" },
      });
    }
    if (id === undefined) {
      // A notification (`notifications/initialized`, …): nothing to answer.
      return undefined;
    }
    const answer = await reply(caller, method, recordOf(record["params"]), version);
    return JSON.stringify({ jsonrpc: "2.0", id, ...answer });
  };
}

/** Serves MCP over a line stream until it ends. */
export async function serveMcp(
  lines: AsyncIterable<string>,
  write: (line: string) => void,
  handle: (line: string) => Promise<string | undefined>,
): Promise<void> {
  for await (const line of lines) {
    const answer = await handle(line);
    if (answer !== undefined) {
      write(answer);
    }
  }
}
