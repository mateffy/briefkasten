import { IncomingMessage, request as httpRequest } from "node:http";
import { Socket, connect } from "node:net";
import { describe, expect, it } from "vitest";
import { serveNode, toRequest } from "./serve";

function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(text));
    let answer = "";
    socket.on("data", (chunk) => {
      answer += chunk.toString();
    });
    socket.on("close", () => resolve(answer));
  });
}

describe("toRequest", () => {
  it("turns a Node request into a fetch Request, joining repeated headers", async () => {
    const message = new IncomingMessage(new Socket());
    message.method = "POST";
    message.url = "/hooks/x?a=1";
    message.headers = { "x-one": "1", "set-cookie": ["a=1", "b=2"], "x-none": undefined };
    message.push("body");
    message.push(null);
    const request = toRequest(message);
    expect(request.url).toBe("http://localhost/hooks/x?a=1");
    expect(request.headers.get("set-cookie")).toBe("a=1, b=2");
    expect(request.headers.has("x-none")).toBe(false);
    expect(await request.text()).toBe("body");
    const bare = new IncomingMessage(new Socket());
    bare.url = undefined;
    expect(toRequest(bare)).toMatchObject({ method: "GET", url: "http://localhost/" });
  });
});

describe("serveNode", () => {
  it("serves a fetch handler: bodies both ways, a streamed answer, and a failure as 500", async () => {
    const server = await serveNode(
      async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/echo") {
          return new Response(await request.text(), {
            headers: { "x-seen": request.headers.get("x-one") ?? "" },
          });
        }
        if (path === "/empty") {
          return new Response(null, { status: 204 });
        }
        if (path === "/stream") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                controller.enqueue(new TextEncoder().encode("a"));
                controller.enqueue(new TextEncoder().encode("b"));
                controller.close();
              },
            }),
          );
        }
        if (path === "/broken") {
          return new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                controller.enqueue(new TextEncoder().encode("partial"));
                controller.error(new Error("gone"));
              },
            }),
          );
        }
        throw new Error("the handler broke");
      },
      { port: 0, hostname: "127.0.0.1" },
    );
    try {
      expect(server.host).toBe("127.0.0.1");
      const base = `http://127.0.0.1:${server.port}`;
      const echoed = await fetch(`${base}/echo`, {
        method: "POST",
        body: "hello",
        headers: { "x-one": "1" },
      });
      expect(await echoed.text()).toBe("hello");
      expect(echoed.headers.get("x-seen")).toBe("1");
      expect((await fetch(`${base}/empty`)).status).toBe(204);
      expect(await (await fetch(`${base}/stream`)).text()).toBe("ab");
      const broken = await fetch(`${base}/broken`);
      expect(broken.status).toBe(200);
      await broken.text();
      const failed = await fetch(`${base}/fail`);
      expect(failed.status).toBe(500);
      expect(await failed.text()).toBe("the handler broke");
    } finally {
      await server.close();
    }
    await expect(server.close()).rejects.toThrow();
  });

  it("stops writing an answer to a client that went away", async () => {
    let pulls = 0;
    const server = await serveNode(
      () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              pull: async (controller) => {
                pulls += 1;
                await new Promise((resolve) => setTimeout(resolve, 5));
                controller.enqueue(new TextEncoder().encode("tick\n"));
              },
            }),
          ),
        ),
      { port: 0 },
    );
    await new Promise<void>((resolve) => {
      const request = httpRequest(
        { port: server.port, host: "127.0.0.1", path: "/" },
        (response) => {
          response.once("data", () => {
            request.destroy();
            resolve();
          });
        },
      );
      request.end();
    });
    const after = pulls;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(pulls - after).toBeLessThan(5);
    await server.close();
  });

  it("refuses an upgrade without a handler, hands one to the handler, and fails on a port in use", async () => {
    const upgraded: string[] = [];
    const plain = await serveNode(() => Promise.resolve(new Response("ok")), { port: 0 });
    const upgrading = await serveNode(() => Promise.resolve(new Response("ok")), {
      port: 0,
      upgrade: (message, socket) => {
        upgraded.push(message.url ?? "");
        socket.end("HTTP/1.1 418 Teapot\r\nConnection: close\r\n\r\n");
      },
    });
    const ask = "GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
    expect(await raw(plain.port, ask)).toContain("404 Not Found");
    expect(await raw(upgrading.port, ask)).toContain("418 Teapot");
    expect(upgraded).toEqual(["/ws"]);
    await expect(
      serveNode(() => Promise.resolve(new Response("")), { port: plain.port }),
    ).rejects.toThrow("EADDRINUSE");
    await plain.close();
    await upgrading.close();
  });

  it("closes the upgraded connections it still holds when it closes", async () => {
    const holding = await serveNode(() => Promise.resolve(new Response("ok")), {
      port: 0,
      upgrade: () => undefined,
    });
    const ask = "GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n";
    const answer = raw(holding.port, ask);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await holding.close();
    expect(await answer).toBe("");
  });
});
