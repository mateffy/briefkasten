import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startGateway, type RunningGateway } from "./gateway";
import { ClientSpec, type ScriptedScenario } from "./scenario";
import {
  ABSENT,
  Queue,
  Transcript,
  USER_AGENT,
  bearerOfRequest,
  checkAgent,
  compareReport,
  headersOf,
  queryOf,
} from "./session";

function request(
  headers: Readonly<Record<string, string>>,
  repeated: readonly string[] = [],
): IncomingMessage {
  const message = new IncomingMessage(new Socket());
  Object.assign(message.headers, headers);
  message.rawHeaders.push(...Object.entries(headers).flat(), ...repeated);
  return message;
}

describe("Queue", () => {
  it("hands items on in order, waits for the next, and gives up after its time", async () => {
    const queue = new Queue<number>();
    queue.push(1);
    expect(queue.size).toBe(1);
    expect(await queue.next(10)).toBe(1);
    setTimeout(() => queue.push(2), 10);
    expect(await queue.next(1000)).toBe(2);
    expect(await queue.next(10)).toBeUndefined();
    queue.push(3);
    queue.push(4);
    expect(queue.drain()).toEqual([3, 4]);
    expect(queue.size).toBe(0);
  });
});

describe("a request's parts", () => {
  it("reads a query with repeated parameters as arrays", () => {
    expect(queryOf(new URLSearchParams("filter=a&filter=b&receipts=1"))).toEqual({
      filter: ["a", "b"],
      receipts: "1",
    });
  });

  it("reads the bearer token from the header or the subprotocol", () => {
    expect(bearerOfRequest(request({ authorization: "Bearer bk_1" }))).toBe("bk_1");
    expect(
      bearerOfRequest(request({ "sec-websocket-protocol": "briefkasten.v1, bearer.bk_2" })),
    ).toBe("bk_2");
    expect(headersOf(request({}, ["x-many", "a", "X-Many", "b"])).get("x-many")).toBe("a, b");
  });
});

describe("checkAgent", () => {
  it("holds a native SDK to its User-Agent, and not the TypeScript client", () => {
    const transcript = new Transcript(false);
    checkAgent(transcript, "python", "briefkasten-python/0.1.0 (protocol 1.1)", "a");
    checkAgent(transcript, "go", "briefkasten-go/0.1.0-rc.1 (protocol 1.1)", "b");
    checkAgent(transcript, "ts", undefined, "c");
    checkAgent(transcript, "rust", "reqwest/0.12", "d");
    checkAgent(transcript, "rust", undefined, "e");
    expect(transcript.failures.map((each) => each.step)).toEqual(["d", "e"]);
    expect(USER_AGENT.test("briefkasten-rust/0.1.0 (protocol 1.1)")).toBe(true);
  });
});

describe("Transcript", () => {
  it("writes each line to stderr when tracing", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    new Transcript(true).log("hello");
    expect(write).toHaveBeenCalledWith(expect.stringMatching(/ms hello\n$/));
    write.mockRestore();
  });

  it("shows what is not there as (absent)", () => {
    const transcript = new Transcript(false);
    transcript.fail("step", undefined, 1);
    expect(
      transcript.resultWith([{ step: "observe", expected: 1, got: undefined }]).failures,
    ).toEqual([
      { step: "step", expected: ABSENT, got: 1 },
      { step: "observe", expected: 1, got: ABSENT },
    ]);
  });
});

describe("compareReport", () => {
  const scenario: ScriptedScenario = {
    protocol: "1.1",
    name: "test/report",
    about: "A test.",
    transports: ["sse"],
    client: ClientSpec.parse({ options: {}, stopAfter: { script: true } }),
    script: [],
    observe: [{ event: "e1" }],
    summary: { maxConcurrent: 1 },
  };

  it("compares what the app saw and its most events at once", () => {
    expect(
      compareReport(scenario, { observations: [{ event: "e1" }], summary: { maxConcurrent: 1 } }),
    ).toEqual([]);
    expect(compareReport(scenario, { observations: [] })).toEqual([
      { step: "observe", expected: [{ event: "e1" }], got: [] },
      { step: "summary.maxConcurrent", expected: 1, got: undefined },
    ]);
  });
});

describe("the wire's own checks", () => {
  let gateway: RunningGateway;

  beforeAll(async () => {
    gateway = await startGateway();
  });

  afterAll(async () => {
    await gateway.close();
  });

  async function session(
    script: readonly unknown[],
  ): Promise<{ id: string; url: string; token: string }> {
    const response = await fetch(`${gateway.url}/_conformance/sessions`, {
      method: "POST",
      body: JSON.stringify({
        transport: "sse",
        sdk: "python",
        scenario: {
          protocol: "1.1",
          name: "test/wire",
          about: "A test.",
          transports: ["sse"],
          client: { options: {}, stopAfter: { script: true } },
          script,
          observe: [],
        },
      }),
    });
    const body: unknown = await response.json();
    if (
      typeof body !== "object" ||
      body === null ||
      !("id" in body) ||
      !("url" in body) ||
      !("token" in body)
    ) {
      throw new Error("no session");
    }
    return { id: String(body.id), url: String(body.url), token: String(body.token) };
  }

  const agent = "briefkasten-python/0.1.0 (protocol 1.1)";

  it("checks each receipts POST: its token, its body, its instance; and refuses one when told", async () => {
    const opened = await session([
      { accept: {} },
      {
        send: {
          type: "hello",
          instance: "i1",
          subscriber: "w",
          mode: "one",
          receipts: null,
          prefetch: null,
        },
      },
      { refuseReceipts: { status: 401, code: "unauthorized" } },
      { wait: 600 },
    ]);
    const controller = new AbortController();
    void fetch(`${opened.url}/api/v1/stream`, {
      headers: {
        accept: "text/event-stream",
        authorization: `Bearer ${opened.token}`,
        "user-agent": agent,
      },
      signal: controller.signal,
    }).catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const post = (body: string, token = opened.token, ua = agent): Promise<number> =>
      fetch(`${opened.url}/api/v1/stream/receipts`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "user-agent": ua },
        body,
      }).then((response) => response.status);
    const receipts = {
      type: "receipts",
      receipts: [{ delivery: "d", outcome: "done", durationMs: 0 }],
    };
    expect(await post(JSON.stringify({ instance: "i1", messages: [receipts] }))).toBe(401);
    expect(await post("{}", "bk_wrong")).toBe(401);
    expect(await post("not json")).toBe(400);
    expect(await post(JSON.stringify({ instance: "i1", messages: [] }))).toBe(400);
    expect(
      await post(JSON.stringify({ instance: "i2", messages: [receipts] }), opened.token, "curl"),
    ).toBe(204);
    const other = await fetch(`${opened.url}/elsewhere`);
    expect(other.status).toBe(404);
    const result: unknown = await (
      await fetch(`${gateway.url}/_conformance/sessions/${opened.id}/result`, {
        method: "POST",
        body: JSON.stringify({ observations: [] }),
      })
    ).json();
    controller.abort();
    expect(result).toMatchObject({
      failures: [
        { step: "receipts POST bearer" },
        { step: "receipts POST" },
        { step: "receipts POST" },
        { step: "receipts POST user-agent" },
        { step: "receipts POST instance", expected: "i1", got: "i2" },
        { step: "end" },
      ],
    });
  });

  it("fails a WebSocket message it cannot read", async () => {
    const response = await fetch(`${gateway.url}/_conformance/sessions`, {
      method: "POST",
      body: JSON.stringify({
        transport: "websocket",
        scenario: {
          protocol: "1.1",
          name: "test/wire",
          about: "A test.",
          transports: ["websocket"],
          client: { options: {}, stopAfter: { script: true } },
          script: [{ accept: {} }, { wait: 200 }],
          observe: [],
        },
      }),
    });
    const body: unknown = await response.json();
    if (
      typeof body !== "object" ||
      body === null ||
      !("id" in body) ||
      !("url" in body) ||
      !("token" in body)
    ) {
      throw new Error("no session");
    }
    const socket = new WebSocket(`${String(body.url).replace("http", "ws")}/api/v1/stream`, [
      "briefkasten.v1",
      `bearer.${String(body.token)}`,
    ]);
    await new Promise((resolve) => socket.addEventListener("open", resolve));
    socket.send("not a message");
    const result: unknown = await (
      await fetch(`${gateway.url}/_conformance/sessions/${String(body.id)}/result`, {
        method: "POST",
        body: JSON.stringify({ observations: [] }),
      })
    ).json();
    socket.close();
    expect(result).toMatchObject({ failures: [{ step: "websocket", got: "not a message" }] });
  });
});
