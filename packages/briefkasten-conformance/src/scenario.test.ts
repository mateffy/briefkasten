import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ClientSpec,
  clientFor,
  eventOf,
  expandRepeats,
  expectFor,
  fill,
  loadEvents,
  loadScenarios,
  numbered,
  parseScenario,
  readScenario,
  type Placeholders,
  type ScriptedScenario,
} from "./scenario";

const PLACES: Placeholders = { url: "http://gw/s/1", token: "bk_sub_x", transport: "sse" };

const minimal: ScriptedScenario = {
  protocol: "1.1",
  name: "events/minimal",
  about: "A scenario.",
  transports: ["websocket", "sse"],
  client: ClientSpec.parse({ options: {}, stopAfter: { script: true } }),
  script: [],
  observe: [],
};

function folder(files: Readonly<Record<string, unknown>>): string {
  const dir = mkdtempSync(join(tmpdir(), "conformance-scenarios-"));
  for (const [path, json] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), typeof json === "string" ? json : JSON.stringify(json));
  }
  return dir;
}

describe("the scenarios", () => {
  it("load, each named after its path, with the shared events", () => {
    const scenarios = loadScenarios();
    expect(scenarios.size).toBeGreaterThan(60);
    expect(scenarios.get("receipts/flush-every-second")?.protocol).toBe("1.1");
    expect(Object.keys(loadEvents()).length).toBeGreaterThan(5);
  });

  it("refuse a file whose name is not its path, or that is not a scenario", () => {
    const misnamed = folder({ "events/other.json": minimal, "notes.txt": "skipped" });
    expect(() => loadScenarios(misnamed)).toThrow(
      "its name is events/minimal, its path says events/other",
    );
    const broken = folder({ "events/minimal.json": { ...minimal, transports: [] } });
    expect(() => readScenario(broken, join(broken, "events/minimal.json"))).toThrow("transports");
    const fine = folder({ "events/minimal.json": minimal, "events.json": {} });
    expect([...loadScenarios(fine).keys()]).toEqual(["events/minimal"]);
  });

  it("expand $repeat before they are checked", () => {
    const parsed = parseScenario({ ...minimal, about: { $repeat: ["ab", 2] } });
    expect(parsed.success && parsed.data.about).toBe("abab");
  });
});

describe("expandRepeats", () => {
  it("makes long text short to write, anywhere", () => {
    expect(expandRepeats({ a: [{ $repeat: ["€", 3] }], b: 1 })).toEqual({ a: ["€€€"], b: 1 });
    expect(() => expandRepeats({ $repeat: "x" })).toThrow("$repeat takes [text, times]");
    expect(() => expandRepeats({ $repeat: ["x", "2"] })).toThrow("$repeat takes [text, times]");
  });
});

describe("fill and clientFor", () => {
  it("fill the session's URL, token and transport in", () => {
    expect(fill(["$url/t/acme", "$token", "$transport", "a $token", 3], PLACES)).toEqual([
      "http://gw/s/1/t/acme",
      "bk_sub_x",
      "sse",
      "a $token",
      3,
    ]);
  });

  it("give the client the session's URL and token unless the scenario names its own", () => {
    expect(clientFor(minimal, PLACES).options).toEqual({ url: "http://gw/s/1", token: "bk_sub_x" });
    const own = {
      ...minimal,
      client: { ...minimal.client, options: { token: null, url: "$url///" } },
    };
    expect(clientFor(own, PLACES).options).toEqual({ url: "http://gw/s/1///", token: null });
    expect(clientFor(minimal, PLACES).api).toBe("inbox");
  });
});

describe("eventOf", () => {
  const events = loadEvents();

  it("takes a shared event, with overrides", () => {
    expect(eventOf(events, { $event: "evt_0001", id: "evt_r1" })).toMatchObject({
      id: "evt_r1",
      event: "deploy.started",
    });
  });

  it("keeps fields it does not know, for the client to ignore", () => {
    expect(eventOf(events, { $event: "evt_0008" })).toHaveProperty("somethingNew");
  });

  it("takes a whole envelope as it is, and refuses an unknown id", () => {
    const whole = { ...events["evt_0001"], id: "evt_whole" };
    expect(eventOf(events, whole).id).toBe("evt_whole");
    expect(() => eventOf(events, { $event: "evt_none" })).toThrow("no event evt_none");
  });
});

describe("numbered", () => {
  it("puts a repeat's count in every string", () => {
    expect(numbered({ id: "dl_{n}", list: ["e{n}", 1, null] }, 7)).toEqual({
      id: "dl_7",
      list: ["e7", 1, null],
    });
  });
});

describe("expectFor", () => {
  it("lays what one transport expects over what both do", () => {
    const spec = {
      expect: {
        path: "/api/v1/stream",
        query: {},
        websocket: { query: { since: "e2" } },
        sse: { headers: { "last-event-id": "e2" } },
      },
    };
    expect(expectFor(spec, "websocket")).toEqual({
      path: "/api/v1/stream",
      query: { since: "e2" },
    });
    expect(expectFor(spec, "sse")).toEqual({
      path: "/api/v1/stream",
      query: {},
      headers: { "last-event-id": "e2" },
    });
    expect(expectFor({}, "sse")).toEqual({});
  });
});
