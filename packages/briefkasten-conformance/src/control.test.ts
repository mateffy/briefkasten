import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startGateway, type RunningGateway } from "./gateway";

let gateway: RunningGateway;

beforeAll(async () => {
  gateway = await startGateway();
});

afterAll(async () => {
  await gateway.close();
});

async function call(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${gateway.url}/_conformance${path}`, {
    method,
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
  return {
    status: response.status,
    body: response.status === 204 ? undefined : await response.json(),
  };
}

describe("the control API", () => {
  it("lists the scenarios with what a runner needs to choose them", async () => {
    const { status, body } = await call("GET", "/scenarios");
    expect(status).toBe(200);
    expect(body).toContainEqual({
      name: "receipts/flush-every-second",
      protocol: "1.1",
      transports: ["websocket", "sse"],
      live: false,
      serial: false,
      about: expect.any(String),
    });
    expect(body).toContainEqual(expect.objectContaining({ name: "live/stream", live: true }));
  });

  it("starts a session by name, with the client filled in, and ends it", async () => {
    const created = await call("POST", "/sessions", { name: "connect/hello", transport: "sse" });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      id: expect.any(String),
      url: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]+$/),
      token: expect.stringMatching(/^bk_sub_conformance_/),
      client: { api: "inbox", options: { transport: "sse" }, stopAfter: { script: true } },
    });
    const id =
      typeof created.body === "object" && created.body !== null && "id" in created.body
        ? String(created.body.id)
        : "";
    expect(await call("GET", `/sessions/${id}/script?waitMs=1`)).toEqual({
      status: 200,
      body: { ended: false },
    });
    expect((await call("DELETE", `/sessions/${id}`)).status).toBe(204);
    expect((await call("DELETE", `/sessions/${id}`)).status).toBe(404);
  });

  it("refuses what it cannot do", async () => {
    expect(
      (await call("POST", "/sessions", { name: "connect/none", transport: "sse" })).status,
    ).toBe(404);
    expect((await call("POST", "/sessions", { transport: "sse" })).status).toBe(404);
    expect(
      (await call("POST", "/sessions", { name: "transport/ws-ping", transport: "sse" })).status,
    ).toBe(400);
    expect(
      (await call("POST", "/sessions", { name: "connect/hello", transport: "carrier-pigeon" }))
        .status,
    ).toBe(400);
    expect(
      (await call("POST", "/sessions", { scenario: { name: "x" }, transport: "sse" })).status,
    ).toBe(400);
    expect((await call("POST", "/sessions", "not json")).status).toBe(400);
    expect(
      (await call("POST", "/sessions", { scenario: { $repeat: 1 }, transport: "sse" })).status,
    ).toBe(500);
    expect((await call("GET", "/sessions/none/script")).status).toBe(404);
    expect((await call("GET", "/elsewhere")).status).toBe(404);
    const created = await call("POST", "/sessions", { name: "connect/hello", transport: "sse" });
    const id =
      typeof created.body === "object" && created.body !== null && "id" in created.body
        ? String(created.body.id)
        : "";
    expect((await call("PUT", `/sessions/${id}/result`)).status).toBe(404);
    expect((await call("POST", `/sessions/${id}/result`, { observations: "none" })).status).toBe(
      400,
    );
    expect((await call("POST", "/sessions", "")).status).toBe(400);
    await call("DELETE", `/sessions/${id}`);
  });

  it("waits for a script's end by default, and ends the sessions still open when it closes", async () => {
    const created = await call("POST", "/sessions", {
      transport: "sse",
      scenario: {
        protocol: "1.1",
        name: "test/empty",
        about: "Nothing.",
        transports: ["sse"],
        client: { options: {}, stopAfter: { script: true } },
        script: [],
        observe: [],
      },
    });
    const id =
      typeof created.body === "object" && created.body !== null && "id" in created.body
        ? String(created.body.id)
        : "";
    expect(await call("GET", `/sessions/${id}/script`)).toEqual({
      status: 200,
      body: { ended: true },
    });
  });
});
