import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "briefkasten";
import { sessionPath, startGateway } from "./gateway";

describe("sessionPath", () => {
  it("reads a session's id and the path below its base", () => {
    expect(sessionPath("/s/abc/api/v1/stream")).toEqual({ id: "abc", path: "/api/v1/stream" });
    expect(sessionPath("/s/abc")).toEqual({ id: "abc", path: "/" });
    expect(sessionPath("/api/v1/stream")).toBeUndefined();
  });
});

describe("startGateway", () => {
  it("says its URL and protocol, and refuses what no session holds", async () => {
    const gateway = await startGateway({ host: "127.0.0.1" });
    expect(gateway.protocol).toBe(PROTOCOL_VERSION);
    expect((await fetch(`${gateway.url}/s/none/api/v1/stream`)).status).toBe(404);
    expect((await fetch(`${gateway.url}/elsewhere`)).status).toBe(404);
    const socket = new WebSocket(`${gateway.url.replace("http", "ws")}/s/none/api/v1/stream`);
    const failed = await new Promise((resolve) =>
      socket.addEventListener("error", () => resolve(true)),
    );
    expect(failed).toBe(true);
    const elsewhere = new WebSocket(`${gateway.url.replace("http", "ws")}/elsewhere`);
    expect(
      await new Promise((resolve) => elsewhere.addEventListener("error", () => resolve(true))),
    ).toBe(true);
    await gateway.close();
  });
});
