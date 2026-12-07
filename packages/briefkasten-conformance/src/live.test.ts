import { describe, expect, it } from "vitest";
import { LiveSession, SUBSCRIBER_TOKEN, liveDocument, withIds } from "./live";
import { ClientSpec, LiveScenario } from "./scenario";

function scenario(script: readonly unknown[], more: Record<string, unknown> = {}): LiveScenario {
  return LiveScenario.parse({
    protocol: "1.1",
    name: "live/test",
    about: "A test.",
    transports: ["sse"],
    live: true,
    gateway: { delivery: { mode: "all", receipts: null } },
    client: ClientSpec.parse({ options: {}, stopAfter: { script: true } }),
    script,
    observe: [],
    stepMs: 200,
    ...more,
  });
}

describe("withIds", () => {
  it("puts the ids the script named in", () => {
    const ids = new Map([["a", "evt_1"]]);
    expect(withIds({ list: ["$id:a", "$id:b", 1], id: "$id:a" }, ids)).toEqual({
      list: ["evt_1", "$id:b", 1],
      id: "evt_1",
    });
  });
});

describe("liveDocument", () => {
  it("has the generic source, a manage token, and the subscriber with the scenario's policy", () => {
    const document = liveDocument(scenario([]));
    expect(Object.keys(document.sources ?? {})).toEqual(["ci"]);
    expect(Object.keys(document.tokens ?? {})).toEqual(["ops", "workers"]);
  });
});

describe("LiveSession", () => {
  it("runs a script against a real gateway: a webhook, the management API, the client's connections", async () => {
    const session = await LiveSession.start(
      "s1",
      scenario(
        [
          { post: { event: "push", target: "main", body: { n: 1 } }, as: "a" },
          { post: { event: "push", target: "main" } },
          {
            api: {
              call: "events.get",
              input: { id: "$id:a" },
              expect: { id: "$id:a", event: "push", body: { $any: true }, $any: true },
            },
          },
          { wait: 1 },
        ],
        { observe: [{ event: "$id:a" }] },
      ),
      "sse",
      "ts",
    );
    expect(session.token).toBe(SUBSCRIBER_TOKEN);
    expect(session.client.options.url).toBe(session.url);
    expect(await session.scriptEnded(10_000)).toBe(true);
    const result = await session.result({ observations: [{ event: "x" }] }, 1000);
    expect(result.failures.map((each) => each.step)).toEqual(["2 api", "observe[0].event"]);
    await session.close();
  });

  it("fails a refused webhook, a call that never matches, an unknown operation, too few connections", async () => {
    const refused = await LiveSession.start(
      "s2",
      scenario([
        { post: { event: "push", target: "main", headers: { authorization: "Bearer wrong" } } },
        {
          api: { call: "events.list", input: {}, expect: { events: [], next: null }, untilMs: 150 },
        },
        { connected: 1 },
        { api: { call: "nothing.here", input: {} } },
      ]),
      "sse",
      "python",
    );
    const result = await refused.result({ observations: [] }, 10_000);
    expect(result.failures.map((each) => each.step)).toEqual([
      "0 post",
      "1 api",
      "2 connected",
      "script",
    ]);
    await refused.close();
  });

  it("counts the client's connections and checks a native SDK's User-Agent", async () => {
    const session = await LiveSession.start(
      "s3",
      scenario([{ connected: 2 }], { stepMs: 5000 }),
      "websocket",
      "go",
    );
    const controller = new AbortController();
    void fetch(`${session.url}/api/v1/stream`, {
      headers: { accept: "text/event-stream", authorization: `Bearer ${SUBSCRIBER_TOKEN}` },
      signal: controller.signal,
    }).catch(() => undefined);
    const socket = new WebSocket(`${session.url.replace("http", "ws")}/api/v1/stream`, [
      "briefkasten.v1",
      `bearer.${SUBSCRIBER_TOKEN}`,
    ]);
    expect(await session.scriptEnded(10_000)).toBe(true);
    const result = await session.result({ observations: [] }, 10);
    expect(result.failures.map((each) => each.step)).toEqual([
      "stream user-agent",
      "stream user-agent",
    ]);
    controller.abort();
    socket.close();
    await session.close();
  });

  it("fails a report that came before the script ended", async () => {
    const session = await LiveSession.start("s4", scenario([{ wait: 2000 }]), "sse", "ts");
    expect(await session.scriptEnded(1)).toBe(false);
    const result = await session.result({ observations: [] }, 1);
    expect(result.failures.map((each) => each.step)).toEqual(["script"]);
    await session.close();
  });
});
