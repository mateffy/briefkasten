import { describe, expect, it, vi } from "vitest";
import { FakeSocket } from "./test/fakes";
import { workersSockets } from "./workers";

class FakePair {
  0 = { side: "client" };
  1 = new FakeSocket();
}

class FakeAutoResponse {
  constructor(
    readonly request: string,
    readonly response: string,
  ) {}
}

class RecordingResponse {
  constructor(
    readonly body: unknown,
    readonly init: unknown,
  ) {}
}

describe("workersSockets", () => {
  it("makes pairs and auto-responses from the runtime's globals", () => {
    vi.stubGlobal("WebSocketPair", FakePair);
    vi.stubGlobal("WebSocketRequestResponsePair", FakeAutoResponse);
    const { client, server } = workersSockets.pair();
    expect(client).toEqual({ side: "client" });
    expect(server).toBeInstanceOf(FakeSocket);
    expect(workersSockets.autoResponse("ping", "pong")).toEqual(
      new FakeAutoResponse("ping", "pong"),
    );
  });

  it("answers 101 with the client's end and the chosen subprotocol", () => {
    vi.stubGlobal("Response", RecordingResponse);
    const client = { side: "client" };
    expect(workersSockets.upgraded(client, "briefkasten.v1")).toEqual(
      new RecordingResponse(null, {
        status: 101,
        webSocket: client,
        headers: { "sec-websocket-protocol": "briefkasten.v1" },
      }),
    );
    expect(workersSockets.upgraded(client, undefined)).toEqual(
      new RecordingResponse(null, { status: 101, webSocket: client, headers: {} }),
    );
  });

  it("refuses to run without the Workers runtime", () => {
    vi.stubGlobal("WebSocketPair", undefined);
    expect(() => workersSockets.pair()).toThrow("WebSocketPair is missing");
  });

  it("refuses a pair without a server socket", () => {
    vi.stubGlobal("WebSocketPair", Object);
    expect(() => workersSockets.pair()).toThrow("WebSocketPair gave no server socket");
    vi.stubGlobal(
      "WebSocketPair",
      class {
        1 = null;
      },
    );
    expect(() => workersSockets.pair()).toThrow("WebSocketPair gave no server socket");
  });
});
