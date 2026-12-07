import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { startGateway, type RunningGateway } from "./gateway";
import { Step, loadEvents, loadScenarios, type Transport } from "./scenario";
import { outgoingOf, Script } from "./script";
import { Wire } from "./session";

/**
 * The script runner against a scripted fake client: each test starts a session from a scenario
 * given whole, plays the client's side by hand (HTTP and WebSocket), and reads the result.
 */

let gateway: RunningGateway;

beforeAll(async () => {
  gateway = await startGateway();
});

afterAll(async () => {
  await gateway.close();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Opened {
  readonly id: string;
  readonly url: string;
  readonly token: string;
}

async function open(
  script: readonly unknown[],
  more: { transport?: Transport; timeoutMs?: number; stepMs?: number; observe?: unknown } = {},
): Promise<Opened> {
  const response = await fetch(`${gateway.url}/_conformance/sessions`, {
    method: "POST",
    body: JSON.stringify({
      transport: more.transport ?? "sse",
      scenario: {
        protocol: "1.1",
        name: "test/scenario",
        about: "A test.",
        transports: ["websocket", "sse"],
        client: { options: {}, stopAfter: { script: true } },
        script,
        observe: more.observe ?? [],
        ...(more.timeoutMs === undefined ? {} : { timeoutMs: more.timeoutMs }),
        ...(more.stepMs === undefined ? {} : { stepMs: more.stepMs }),
      },
    }),
  });
  expect(response.status).toBe(201);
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

const Answer = z.object({
  ok: z.boolean(),
  failures: z.array(z.object({ step: z.string(), expected: z.unknown(), got: z.unknown() })),
  transcript: z.array(z.string()),
});

async function result(
  session: Opened,
  report: { observations?: unknown[]; summary?: unknown; waitMs?: number } = {},
): Promise<z.infer<typeof Answer>> {
  const response = await fetch(`${gateway.url}/_conformance/sessions/${session.id}/result`, {
    method: "POST",
    body: JSON.stringify({ observations: [], ...report }),
  });
  return Answer.parse(await response.json());
}

/** The steps that failed. */
async function failed(session: Opened, report?: Parameters<typeof result>[1]): Promise<string[]> {
  return (await result(session, report)).failures.map((each) => each.step);
}

function stream(session: Opened, more: { headers?: Record<string, string>; query?: string } = {}) {
  const controller = new AbortController();
  const response = fetch(`${session.url}/api/v1/stream${more.query ?? ""}`, {
    headers: {
      accept: "text/event-stream",
      authorization: `Bearer ${session.token}`,
      ...more.headers,
    },
    signal: controller.signal,
  });
  // Most tests do not read the stream: it ends when the test aborts it or its session ends (the
  // script refused it, or left it unanswered), and that failure is the expected one. A test that
  // awaits `response` still sees it.
  void response.catch(() => undefined);
  return {
    response,
    async text(): Promise<string> {
      const answered = await response;
      return answered.text();
    },
    abort: () => controller.abort(),
  };
}

function socket(session: Opened, protocols?: string[]): Promise<WebSocket> {
  const opened = new WebSocket(
    `${session.url.replace("http", "ws")}/api/v1/stream`,
    protocols ?? ["briefkasten.v1", `bearer.${session.token}`],
  );
  return new Promise((resolve, reject) => {
    opened.addEventListener("open", () => resolve(opened));
    opened.addEventListener("error", () => reject(new Error("no WebSocket")));
  });
}

async function postReceipts(
  session: Opened,
  body: unknown,
  token = session.token,
): Promise<number> {
  const response = await fetch(`${session.url}/api/v1/stream/receipts`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return response.status;
}

/** The messages a script sends, those of its repeats too. */
function sends(steps: readonly unknown[]): unknown[] {
  return steps.flatMap((step) => {
    if (typeof step !== "object" || step === null) {
      return [];
    }
    if (
      "repeat" in step &&
      typeof step.repeat === "object" &&
      step.repeat !== null &&
      "steps" in step.repeat &&
      Array.isArray(step.repeat.steps)
    ) {
      return sends(step.repeat.steps);
    }
    return "send" in step ? [step.send] : [];
  });
}

const RECEIPTS = {
  type: "receipts",
  receipts: [{ delivery: "dl_1", outcome: "done", durationMs: 1 }],
};

describe("outgoingOf", () => {
  it("frames every kind of message the script sends", () => {
    const events = loadEvents();
    expect(outgoingOf(events, { raw: "x" })).toEqual({ raw: "x" });
    expect(outgoingOf(events, { heartbeat: true })).toEqual({ heartbeat: true });
    expect(outgoingOf(events, { type: "gap", since: "e1" })).toEqual({
      item: { kind: "gap", since: "e1" },
    });
    expect(outgoingOf(events, { type: "revoke", delivery: "dl_1", reason: "settled" })).toEqual({
      item: { kind: "revoke", delivery: "dl_1", reason: "settled" },
    });
    expect(outgoingOf(events, { type: "event", event: { $event: "evt_0001" } })).toMatchObject({
      item: { kind: "event", event: { id: "evt_0001" } },
    });
  });

  it("knows every event every scenario sends", () => {
    const events = loadEvents();
    for (const scenario of loadScenarios().values()) {
      if (scenario.live !== true) {
        for (const each of sends(scenario.script)) {
          expect(() =>
            outgoingOf(events, Step.parse({ send: each }).send ?? { raw: "" }),
          ).not.toThrow();
        }
      }
    }
  });
});

describe("a step that takes a connection attempt", () => {
  it("fails when none comes in time", async () => {
    const session = await open([{ accept: { after: { maxMs: 50 } } }]);
    expect(await failed(session)).toEqual(["0 accept"]);
  });

  it("fails one that comes too early, over the wrong transport, or not as expected", async () => {
    const early = await open([
      { accept: {} },
      { drop: true },
      { accept: { after: { minMs: 3000 } } },
    ]);
    stream(early);
    await sleep(100);
    stream(early);
    expect(await failed(early)).toEqual(["2 accept after"]);

    const transport = await open([{ accept: {} }], { transport: "websocket" });
    stream(transport);
    expect(await failed(transport)).toEqual(["0 accept transport"]);

    const unlike = await open([
      {
        accept: {
          expect: {
            path: "/other",
            query: { a: "1" },
            headers: { "x-a": "1" },
            bearer: "bk_other",
          },
        },
      },
    ]);
    stream(unlike, { query: "?b=2&b=3" });
    expect(await failed(unlike)).toEqual([
      "0 accept bearer",
      "0 accept path",
      "0 accept query.a",
      "0 accept query.b",
      "0 accept headers.x-a",
    ]);
  });

  it("checks what every attempt carries: the token, an SSE Accept, the subprotocols", async () => {
    const session = await open([{ accept: {} }]);
    stream(session, { headers: { authorization: "Bearer bk_wrong", accept: "*/*" } });
    expect(await failed(session)).toEqual(["0 accept bearer", "0 accept accept"]);

    const ws = await open([{ accept: {} }, { wait: 100 }], { transport: "websocket" });
    await socket(ws, ["other", `bearer.${ws.token}`]).catch(() => undefined);
    expect(await failed(ws)).toEqual(["0 accept subprotocols"]);

    const bare = await open([{ accept: {} }, { wait: 100 }], { transport: "websocket" });
    await socket(bare, []).catch(() => undefined);
    expect(await failed(bare)).toEqual(["0 accept bearer", "0 accept subprotocols"]);
  });

  it("refuses an upgrade and its probe alike; a missing probe fails", async () => {
    const session = await open([{ refuse: { status: 401, code: "unauthorized" } }], {
      transport: "websocket",
      stepMs: 100,
    });
    await socket(session).catch(() => undefined);
    expect(await failed(session)).toEqual(["0 refuse probe"]);
  });

  it("refuses an HTTP attempt with the error body, whatever the step", async () => {
    const session = await open([
      { refuse: { status: 503, code: "unavailable", message: "later" } },
      { refuseUpgrade: {} },
    ]);
    const refused = await (await stream(session).response).json();
    expect(refused).toEqual({ error: { code: "unavailable", message: "later" } });
    const plain = stream(session);
    await sleep(50);
    plain.abort();
    expect(await failed(session)).toEqual([]);
  });
});

describe("the steps that need a connection", () => {
  it("fail without one", async () => {
    expect(await failed(await open([{ send: { raw: "x" } }]))).toEqual(["0 send"]);
    expect(await failed(await open([{ close: {} }]))).toEqual(["0 close"]);
    expect(await failed(await open([{ drop: true }]))).toEqual(["0 drop"]);
    expect(await failed(await open([{ closeFrame: { holdMs: 10 } }]))).toEqual(["0 closeFrame"]);
    expect(await failed(await open([{ closed: { within: [0, 50] } }]))).toEqual([]);
  });

  it("wait for the client to close: not in time, or too soon", async () => {
    const late = await open([{ accept: {} }, { closed: { within: [0, 100] } }]);
    const open1 = stream(late);
    expect(await failed(late)).toEqual(["1 closed"]);
    open1.abort();

    const soon = await open([{ accept: {} }, { closed: { within: [500, 2000] } }]);
    const open2 = stream(soon);
    await open2.response;
    open2.abort();
    expect(await failed(soon)).toEqual(["1 closed"]);

    const closed = await open([{ accept: {} }, { closed: {} }], { stepMs: 2000 });
    const open3 = stream(closed);
    await open3.response;
    await sleep(50);
    open3.abort();
    expect(await failed(closed)).toEqual([]);
  });

  it("close with a code, drop, and send every kind of frame", async () => {
    const session = await open([
      { accept: {} },
      { send: { heartbeat: true } },
      { send: { raw: "not json" } },
      { send: { type: "gap", since: "e1" } },
      { close: {} },
    ]);
    expect(await stream(session).text()).toBe(
      ': ping\n\ndata: not json\n\nevent: gap\ndata: {"since":"e1"}\n\n',
    );
    expect(await failed(session)).toEqual([]);
  });

  it("end an SSE body for a close frame, which only a WebSocket has", async () => {
    const session = await open([
      { accept: {} },
      { send: { raw: "x" } },
      { closeFrame: { holdMs: 10 } },
    ]);
    expect(await stream(session).text()).toBe("data: x\n\n");
    expect(await failed(session)).toEqual([]);
  });

  it("send no WebSocket message for a heartbeat", async () => {
    const session = await open(
      [
        { accept: {} },
        { send: { heartbeat: true } },
        { send: { raw: "x" } },
        { close: { code: 4404 } },
      ],
      {
        transport: "websocket",
      },
    );
    const ws = await socket(session);
    const got: unknown[] = [];
    ws.addEventListener("message", (event) => got.push(event.data));
    const code = await new Promise((resolve) =>
      ws.addEventListener("close", (event) => resolve(event.code)),
    );
    expect(got).toEqual(["x"]);
    expect(code).toBe(4404);
    expect(await failed(session)).toEqual([]);
  });
});

describe("receive", () => {
  it("fails when nothing comes, or something else does", async () => {
    const none = await open([{ accept: {} }, { receive: RECEIPTS, within: [0, 100] }]);
    stream(none);
    expect(await failed(none)).toEqual(["1 receive"]);

    const other = await open([
      { accept: { expect: { query: { instance: "i1" } } } },
      { receive: { type: "extend", deliveries: [{ delivery: "dl_1" }] } },
    ]);
    stream(other, { query: "?instance=i1" });
    await sleep(50);
    expect(await postReceipts(other, { instance: "i1", messages: [RECEIPTS] })).toBe(204);
    expect(await failed(other)).toEqual(["1 receive"]);
  });

  it("skips what the step allows, and fails what comes too early", async () => {
    const session = await open([
      { accept: { expect: { query: { instance: "i1" } } } },
      { receive: RECEIPTS, allow: ["extend"] },
      { wait: 100 },
      { receive: RECEIPTS, within: [500, 1000] },
    ]);
    stream(session, { query: "?instance=i1" });
    await sleep(50);
    const extend = { type: "extend", deliveries: [{ delivery: "dl_1" }] };
    await postReceipts(session, { instance: "i1", messages: [extend, RECEIPTS] });
    await sleep(20);
    await postReceipts(session, { instance: "i1", messages: [RECEIPTS] });
    expect(await failed(session)).toEqual(["3 receive within"]);
  });

  it("leaves no message unexpected at the end of the script", async () => {
    const session = await open([
      { accept: { expect: { query: { instance: "i1" } } } },
      { wait: 200 },
    ]);
    stream(session, { query: "?instance=i1" });
    await sleep(50);
    await postReceipts(session, { instance: "i1", messages: [RECEIPTS] });
    expect(await failed(session)).toEqual(["end"]);
  });
});

describe("silence", () => {
  it("fails on a message or a connection attempt", async () => {
    const message = await open([
      { accept: { expect: { query: { instance: "i1" } } } },
      { silence: 300 },
    ]);
    stream(message, { query: "?instance=i1" });
    await sleep(50);
    await postReceipts(message, { instance: "i1", messages: [RECEIPTS] });
    expect(await failed(message)).toEqual(["1 silence"]);

    const attempt = await open([{ silence: 200 }]);
    stream(attempt);
    expect(await failed(attempt)).toEqual(["0 silence"]);
  });
});

describe("pinged", () => {
  it("fails without the text ping in time", async () => {
    const session = await open([{ accept: {} }, { pinged: { within: [0, 100] } }], {
      transport: "websocket",
    });
    const ws = await socket(session);
    expect(await failed(session)).toEqual(["1 pinged"]);
    ws.close();
  });

  it("answers the text ping with pong", async () => {
    const session = await open([{ accept: {} }, { pinged: { within: [0, 2000] } }], {
      transport: "websocket",
    });
    const ws = await socket(session);
    const pong = new Promise((resolve) =>
      ws.addEventListener("message", (event) => resolve(event.data)),
    );
    ws.send("ping");
    expect(await pong).toBe("pong");
    expect(await failed(session)).toEqual([]);
    ws.close();
  });
});

describe("the whole script", () => {
  it("fails when it runs too long, or cannot run a step", async () => {
    expect(await failed(await open([{ wait: 2000 }], { timeoutMs: 100 }))).toEqual(["script"]);
    const unknown = await open([
      { accept: {} },
      { send: { type: "event", event: { $event: "evt_none" } } },
    ]);
    stream(unknown);
    expect(await failed(unknown)).toEqual(["script"]);
  });

  it("says whether it ended, and fails a report that came before its end", async () => {
    const session = await open([{ wait: 1000 }]);
    const ended = await fetch(
      `${gateway.url}/_conformance/sessions/${session.id}/script?waitMs=10`,
    );
    expect(await ended.json()).toEqual({ ended: false });
    expect(await failed(session, { waitMs: 10 })).toEqual(["script"]);
  });

  it("compares the app's side: what it saw, and the most events at once", async () => {
    const session = await open([], { observe: [{ event: "e1" }] });
    const got = await result(session, {
      observations: [{ event: "e2" }],
      summary: { maxConcurrent: 2 },
    });
    expect(got.failures).toEqual([{ step: "observe[0].event", expected: "e1", got: "e2" }]);
    const counted = await open([]);
    expect(await failed(counted, { summary: {} })).toEqual([]);
  });

  it("runs a script on a wire of its own", async () => {
    const wire = new Wire("sse", "bk_sub_t", "ts");
    await new Script(wire, loadEvents(), 10).run([{ wait: 1 }]);
    expect(wire.failures).toEqual([]);
  });
});
