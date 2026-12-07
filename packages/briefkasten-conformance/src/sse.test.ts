import { createServer, type ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { SSE_HEADERS, sseConnection, sseFrame } from "./sse";

describe("sseFrame", () => {
  it("frames an item as the gateway does, a raw frame as data, a heartbeat as a comment", () => {
    expect(sseFrame({ item: { kind: "gap", since: "e1" } })).toBe(
      'event: gap\ndata: {"since":"e1"}\n\n',
    );
    expect(sseFrame({ raw: "x" })).toBe("data: x\n\n");
    expect(sseFrame({ heartbeat: true })).toBe(": ping\n\n");
  });
});

/** The server's answer to the one request it gets. */
function answering(): {
  answer: Promise<ServerResponse>;
  answered: (response: ServerResponse) => void;
} {
  const waiting: ((response: ServerResponse) => void)[] = [];
  const answer = new Promise<ServerResponse>((resolve) => waiting.push(resolve));
  return {
    answer,
    answered: (response) => {
      for (const each of waiting) {
        each(response);
      }
    },
  };
}

describe("sseConnection", () => {
  it("answers with the gateway's headers, sends until it is closed, and then nothing", async () => {
    const { answer, answered } = answering();
    const server = createServer((_request, response) => {
      answered(response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const response = fetch(`http://127.0.0.1:${port}/`);
    const connection = sseConnection(await answer);
    const got = await response;
    expect(got.headers.get("content-type")).toBe(SSE_HEADERS["content-type"]);
    expect(connection.transport).toBe("sse");
    connection.send({ raw: "one" });
    expect(connection.isOpen()).toBe(true);
    connection.close();
    expect(await got.text()).toBe("data: one\n\n");
    await connection.ended;
    expect(connection.isOpen()).toBe(false);
    connection.send({ raw: "two" });
    server.close();
  });

  it("drops the connection only once what was sent left, so the client reads it all", async () => {
    const { answer, answered } = answering();
    const server = createServer((_request, response) => {
      answered(response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const response = fetch(`http://127.0.0.1:${port}/`);
    const connection = sseConnection(await answer);
    const big = "x".repeat(4 * 1024 * 1024);
    connection.send({ raw: big });
    connection.drop();
    const reader = (await response).body?.getReader();
    let bytes = 0;
    for (;;) {
      const chunk = await reader?.read().catch(() => undefined);
      if (chunk === undefined || chunk.done) {
        break;
      }
      bytes += chunk.value.byteLength;
    }
    expect(bytes).toBeGreaterThanOrEqual(big.length);
    await connection.ended;
    server.close();
  });
});
