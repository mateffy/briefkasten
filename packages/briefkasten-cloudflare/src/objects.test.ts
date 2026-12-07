import { describe, expect, it, vi } from "vitest";
import { Directory, TenantObject } from "./objects";
import { FakeSocket, fakeEnv, fakeState } from "./test/fakes";

class FakeAutoResponse {
  constructor(
    readonly request: string,
    readonly response: string,
  ) {}
}

describe("TenantObject", () => {
  it("wakes before anything else, serves requests and the runtime's socket events", async () => {
    vi.stubGlobal("WebSocketRequestResponsePair", FakeAutoResponse);
    const state = fakeState();
    const object = new TenantObject(state, fakeEnv());
    expect(state.autoResponse).toEqual(new FakeAutoResponse("ping", "pong"));
    expect(
      (
        await object.fetch(
          new Request("https://inbox.example/t/acme/hooks/p/s", { method: "POST" }),
        )
      ).status,
    ).toBe(404);
    await object.webSocketMessage(new FakeSocket(), "ping");
    const socket = new FakeSocket();
    object.webSocketClose(socket);
    expect(socket.closedWith).toEqual({ code: 1000, reason: "closed" });
    const failing = new FakeSocket();
    failing.close = () => {
      throw new Error("already closed");
    };
    object.webSocketClose(failing);
    object.webSocketError(new FakeSocket());
    await object.alarm();
    expect(state.alarm).toBeNull();
  });

  it("exports the directory's class", () => {
    expect(new Directory(fakeState())).toBeInstanceOf(Directory);
  });
});
