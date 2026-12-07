import {
  AlreadyRunning,
  BriefkastenError,
  ReceiptFailure,
  type BriefkastenEvent,
} from "briefkasten";
import { describe, expect, it } from "vitest";
import { startGateway } from "./gateway";
import {
  Recorder,
  actionsFor,
  errorFrom,
  errorObservation,
  perform,
  runScenario,
  withEnv,
  type Target,
} from "./harness";

const event: BriefkastenEvent = {
  id: "e1",
  tenant: "t",
  project: "p",
  adapter: "generic",
  source: "ci",
  target: "main",
  event: "push",
  at: "2026-12-03T10:00:00.000Z",
  body: {},
};

function target(more: Partial<Target> = {}): Target & { settled: unknown[] } {
  const settled: unknown[] = [];
  return {
    event,
    delivery: { id: "dl_1", attempt: 2, leaseMs: 1000 },
    signal: new AbortController().signal,
    ack: () => settled.push("ack"),
    nack: (options) => settled.push(options),
    settled,
    ...more,
  };
}

describe("Recorder", () => {
  it("records until closed, and counts the most events at once", () => {
    const recorder = new Recorder();
    recorder.started();
    recorder.started();
    recorder.finished();
    recorder.add(1);
    recorder.open = false;
    recorder.add(2);
    expect(recorder.observations).toEqual([1]);
    expect(recorder.maxConcurrent).toBe(2);
  });
});

describe("errors", () => {
  it("are observed by their code when the client's, and made from a scenario's words", () => {
    expect(errorObservation(new BriefkastenError("unauthorized", "no"), true)).toEqual({
      error: { code: "unauthorized", final: true },
    });
    expect(errorObservation(new Error("x"), false)).toEqual({ error: { final: false } });
    expect(errorFrom({ message: "boom" }).name).toBe("Error");
    expect(errorFrom({ message: "boom", type: "DeployError" }).name).toBe("DeployError");
  });
});

describe("actionsFor", () => {
  it("takes the attempt's actions when the handler has them", () => {
    const handler = {
      pattern: "*:*",
      do: [{ record: "any" }],
      onAttempt: { "2": [{ record: "second" }] },
    };
    expect(actionsFor(handler, target())).toEqual([{ record: "second" }]);
    expect(actionsFor(handler, target({ delivery: null }))).toEqual([{ record: "any" }]);
  });
});

describe("perform", () => {
  it("runs each action in order, settling and recording as told", async () => {
    const recorder = new Recorder();
    const settling = target();
    await perform(
      [
        { record: "a" },
        { ack: true },
        { nack: {} },
        { nack: { retryIn: 3, error: { message: "e", type: "T" } } },
        { sleep: 1 },
        { recordEvent: true },
        { return: "ok" },
        { record: "never" },
      ],
      settling,
      recorder,
    );
    expect(recorder.observations).toEqual([{ record: "a" }, { envelope: event }]);
    expect(settling.settled).toEqual(["ack", {}, { retryIn: 3, error: expect.any(Error) }]);
  });

  it("throws what the scenario says", async () => {
    const recorder = new Recorder();
    await expect(perform([{ throw: { message: "x" } }], target(), recorder)).rejects.toThrow("x");
    await expect(
      perform([{ throwAlreadyRunning: { remainingMs: 5 } }], target(), recorder),
    ).rejects.toBeInstanceOf(AlreadyRunning);
    await expect(
      perform([{ throwReceiptFailure: { message: "exit 1", type: "exit" } }], target(), recorder),
    ).rejects.toBeInstanceOf(ReceiptFailure);
  });

  it("records whether and when the signal was cancelled", async () => {
    const recorder = new Recorder();
    const cancelled = new AbortController();
    cancelled.abort();
    await perform(
      [{ waitCancelled: { maxMs: 1000 } }],
      target({ signal: cancelled.signal }),
      recorder,
    );
    const later = new AbortController();
    setTimeout(() => later.abort(), 20);
    await perform(
      [{ waitCancelled: { maxMs: 1000 } }],
      target({ signal: later.signal, delivery: null }),
      recorder,
    );
    await perform([{ waitCancelled: { maxMs: 10 } }], target(), recorder);
    expect(recorder.observations).toEqual([
      { cancelled: "dl_1", afterMs: expect.any(Number) },
      { cancelled: "e1", afterMs: expect.any(Number) },
      { notCancelled: "dl_1" },
    ]);
  });
});

describe("withEnv", () => {
  it("sets variables while it runs, and puts back what was there", () => {
    process.env["CONFORMANCE_KEPT"] = "before";
    const seen = withEnv({ CONFORMANCE_KEPT: "during", CONFORMANCE_NEW: "new" }, () => [
      process.env["CONFORMANCE_KEPT"],
      process.env["CONFORMANCE_NEW"],
    ]);
    expect(seen).toEqual(["during", "new"]);
    expect(process.env["CONFORMANCE_KEPT"]).toBe("before");
    expect(process.env["CONFORMANCE_NEW"]).toBeUndefined();
    Reflect.deleteProperty(process.env, "CONFORMANCE_KEPT");
  });
});

describe("runScenario", () => {
  it("fails when the gateway refuses the session", async () => {
    const gateway = await startGateway();
    await expect(
      runScenario({ gateway: gateway.url, name: "connect/none", transport: "sse" }),
    ).rejects.toThrow("404");
    await gateway.close();
  });
});
