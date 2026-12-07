import type { StreamItem } from "briefkasten";
import { z } from "zod";
import { match } from "./matchers";
import {
  Step,
  clientFor,
  eventOf,
  expectFor,
  fill,
  numbered,
  type AttemptSpec,
  type ClientSpec,
  type Events,
  type ScriptedScenario,
  type ServerMessage,
  type Transport,
} from "./scenario";
import {
  compareReport,
  refuse,
  refusalBody,
  Wire,
  type Attempt,
  type Outgoing,
  type Report,
  type Result,
  type Session,
} from "./session";
import { sseConnection } from "./sse";
import { answerPlainHttp } from "./websocket";
import { rejectUpgrade } from "@briefkasten/server/node";

/** How long a step waits for what it expects when the scenario names no bound. */
export const STEP_MS = 5000;
/** How long a whole script may take when the scenario names no bound. */
export const SCRIPT_MS = 60_000;
/** How often a refused handshake may be tried again by the library before its probe. */
const UPGRADE_RETRIES = 2;
/** An attempt is awaited this much past its latest time, so a late one fails as late, not as missing. */
const STEP_SLACK_MS = 500;

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** A step failed: the script stops there. */
class Stop extends Error {}

/** A message of the script as it goes on the wire. */
export function outgoingOf(events: Events, message: ServerMessage): Outgoing {
  if ("raw" in message) {
    return { raw: message.raw };
  }
  if ("heartbeat" in message) {
    return { heartbeat: true };
  }
  let item: StreamItem;
  switch (message.type) {
    case "hello": {
      const { type: _type, ...hello } = message;
      item = { kind: "hello", hello };
      break;
    }
    case "event":
      item = {
        kind: "event",
        event: eventOf(events, message.event),
        ...(message.delivery === undefined ? {} : { delivery: message.delivery }),
      };
      break;
    case "gap":
      item = { kind: "gap", since: message.since };
      break;
    case "revoke":
      item = { kind: "revoke", delivery: message.delivery, reason: message.reason };
      break;
  }
  return { item };
}

/** The name a step goes by in failures: its index and what it does. */
function label(path: string, step: Step): string {
  return `${path} ${String(Object.keys(step)[0])}`;
}

/**
 * Plays a scenario's script for one session: each step in order, over the session's transport.
 * A step that fails stops the script.
 */
export class Script {
  constructor(
    private readonly wire: Wire,
    private readonly events: Events,
    private readonly stepMs = STEP_MS,
  ) {}

  async run(steps: readonly Step[], path = ""): Promise<void> {
    for (const [index, step] of steps.entries()) {
      await this.step(step, `${path}${index}`);
    }
  }

  /** Fails the step: the script stops. */
  private stop(step: string, expected: unknown, got: unknown): never {
    this.wire.fail(step, expected, got);
    throw new Stop(step);
  }

  private check(failed: boolean, step: string, expected: unknown, got: unknown): void {
    if (failed) {
      this.stop(step, expected, got);
    }
  }

  /** The next connection attempt, checked against what the step expects of it. */
  private async attempt(name: string, spec: AttemptSpec): Promise<Attempt> {
    const wire = this.wire;
    const from = wire.lastEnded;
    const wait = from + (spec.after?.maxMs ?? this.stepMs) + STEP_SLACK_MS - Date.now();
    const attempt = await wire.attempts.next(Math.max(0, wait));
    if (attempt === undefined) {
      return this.stop(name, "a connection attempt", "none");
    }
    const waited = attempt.at - from;
    const low = spec.after?.minMs ?? 0;
    const high = spec.after?.maxMs ?? Number.POSITIVE_INFINITY;
    this.check(waited < low || waited > high, `${name} after`, spec.after, waited);
    const transport = attempt.kind === "upgrade" ? "websocket" : "sse";
    const expect = expectFor(spec, transport);
    this.check(
      transport !== (expect.transport ?? wire.transport),
      `${name} transport`,
      expect.transport ?? wire.transport,
      transport,
    );
    wire.checkAttempt(name, attempt, expect.bearer);
    const parts = [
      ["path", expect.path, attempt.path],
      ["query", expect.query, attempt.query],
    ] as const;
    for (const [part, expected, got] of parts) {
      if (expected !== undefined) {
        for (const each of match(expected, got, part)) {
          wire.fail(`${name} ${each.path}`, each.expected, each.got);
        }
      }
    }
    for (const [header, expected] of Object.entries(expect.headers ?? {})) {
      for (const each of match(expected, attempt.request.headers[header], `headers.${header}`)) {
        wire.fail(`${name} ${each.path}`, each.expected, each.got);
      }
    }
    return attempt;
  }

  private ended(): void {
    this.wire.lastEnded = Date.now();
  }

  private async step(step: Step, path: string): Promise<void> {
    const wire = this.wire;
    const name = label(path, step);
    const began = Date.now();
    if (step.accept !== undefined) {
      const attempt = await this.attempt(name, step.accept);
      const named = attempt.query["instance"];
      wire.named = typeof named === "string" ? named : undefined;
      wire.instance = wire.named ?? wire.instance;
      const connection =
        attempt.kind === "http" ? sseConnection(attempt.response) : wire.openWebSocket(attempt);
      wire.connection = connection;
      wire.log(`→ accepted (${connection.transport})`);
      const opened = Date.now();
      void (async (): Promise<void> => {
        await connection.ended;
        wire.log("· connection closed");
        // A connection the script closed or dropped ended when it did: a busy gateway notices
        // the socket's end later, which would make the client's reconnect look early.
        if (wire.lastEnded < opened) {
          this.ended();
        }
      })();
    } else if (step.refuse !== undefined) {
      const refusal = step.refuse;
      const attempt = await this.attempt(name, refusal);
      wire.log(`→ refused ${refusal.status} ${refusal.code}`);
      if (attempt.kind === "upgrade") {
        rejectUpgrade(attempt.socket, refusal.status, refusalBody(refusal));
        // A client asks over HTTP why its WebSocket did not open: the same refusal. A library
        // may try the handshake again first (Node's WebSocket does on a 401): refused alike.
        let probe = await wire.attempts.next(this.stepMs);
        for (let again = 0; probe?.kind === "upgrade" && again < UPGRADE_RETRIES; again += 1) {
          wire.log("→ refused again (the library retried the handshake)");
          rejectUpgrade(probe.socket, refusal.status, refusalBody(refusal));
          probe = await wire.attempts.next(this.stepMs);
        }
        if (probe?.kind !== "http") {
          this.stop(`${name} probe`, "an HTTP probe of the stream", probe?.kind ?? "none");
        }
        wire.checkAttempt(`${name} probe`, probe, undefined);
        refuse(probe.response, refusal);
      } else {
        refuse(attempt.response, refusal);
      }
      this.ended();
    } else if (step.refuseUpgrade !== undefined) {
      const attempt = await this.attempt(name, step.refuseUpgrade);
      if (attempt.kind === "upgrade") {
        wire.log("→ upgrade answered with plain HTTP");
        answerPlainHttp(attempt.socket);
      }
      this.ended();
    } else if (step.send !== undefined) {
      const connection = wire.connection;
      if (connection?.isOpen() !== true) {
        this.stop(name, "an open connection", "none");
      }
      if (!path.includes(".")) {
        wire.log(`→ ${JSON.stringify(step.send).slice(0, 200)}`);
      }
      if ("type" in step.send && step.send.type === "hello") {
        // A connection that named no instance posts its receipts for the one the hello names.
        wire.instance = wire.named ?? step.send.instance;
      }
      connection.send(outgoingOf(this.events, step.send));
    } else if ("receive" in step) {
      await this.receive(name, step, began);
    } else if (step.silence !== undefined) {
      await sleep(step.silence);
      const messages = wire.messages.drain();
      const attempts = wire.attempts.drain();
      this.check(
        messages.length > 0 || attempts.length > 0,
        name,
        "no message and no connection attempt",
        [
          ...messages.map((each) => each.message),
          ...attempts.map((each) => `${each.kind} ${each.path}`),
        ],
      );
    } else if (step.close !== undefined || step.drop !== undefined) {
      const connection = wire.connection;
      if (connection === undefined) {
        this.stop(name, "a connection", "none");
      }
      wire.log(step.drop === undefined ? `→ close ${step.close?.code ?? ""}` : "→ drop");
      this.ended();
      if (step.drop === undefined) {
        connection.close(step.close?.code);
      } else {
        connection.drop();
      }
      await Promise.race([connection.ended, sleep(this.stepMs)]);
    } else if (step.closeFrame !== undefined) {
      const connection = wire.connection;
      if (connection === undefined) {
        this.stop(name, "a connection", "none");
      }
      wire.log(`→ close frame, the connection held ${step.closeFrame.holdMs} ms`);
      connection.closeFrame(step.closeFrame.code ?? 1000, step.closeFrame.holdMs);
    } else if (step.wait !== undefined) {
      await sleep(step.wait);
    } else if (step.closed !== undefined) {
      const within = step.closed.within ?? [0, this.stepMs];
      const ended = wire.connection?.ended ?? Promise.resolve();
      const closed = await Promise.race([
        ended.then(() => true),
        sleep(within[1]).then(() => false),
      ]);
      const took = Date.now() - began;
      this.check(
        !closed || took < within[0],
        name,
        `closed by the client within [${within[0]}, ${within[1]}] ms`,
        closed ? took : "still open",
      );
    } else if (step.pinged !== undefined) {
      const [low, high] = step.pinged.within;
      const at = await wire.pings.next(Math.max(0, began + high - Date.now()));
      this.check(
        at === undefined || at - began < low,
        name,
        `the text ping within [${low}, ${high}] ms`,
        at === undefined ? "none" : at - began,
      );
    } else if (step.slowReceipts !== undefined) {
      wire.slowReceipts = step.slowReceipts;
    } else if (step.repeat !== undefined) {
      wire.log(
        `→ repeat ×${step.repeat.times}: ${JSON.stringify(step.repeat.steps).slice(0, 200)}`,
      );
      for (let n = 1; n <= step.repeat.times; n += 1) {
        await this.run(
          step.repeat.steps.map((each) => Step.parse(numbered(each, n))),
          `${path}.${n}.`,
        );
      }
    } else {
      wire.refuseReceipts = step.refuseReceipts;
    }
  }

  private async receive(name: string, step: Step, began: number): Promise<void> {
    const wire = this.wire;
    const within = step.within ?? [0, this.stepMs];
    for (;;) {
      const received = await wire.messages.next(Math.max(0, began + within[1] - Date.now()));
      if (received === undefined) {
        return this.stop(name, step.receive, `no message within ${within[1]} ms`);
      }
      const mismatches = match(step.receive, received.message, "message");
      const allowed = (step.allow ?? []).some((each) => each === received.message.type);
      if (mismatches.length > 0 && allowed) {
        continue;
      }
      // A message that came before the step began came at its start.
      const took = Math.max(0, received.at - began);
      this.check(took < within[0] || took > within[1], `${name} within`, within, took);
      this.check(mismatches.length > 0, name, step.receive, received.message);
      return;
    }
  }
}

/** A session that plays a scenario's script on the conformance gateway. */
export class ScriptedSession implements Session {
  readonly wire: Wire;
  readonly client: ClientSpec;
  private readonly observe: unknown;
  private readonly done: Promise<void>;

  constructor(
    readonly id: string,
    readonly url: string,
    readonly token: string,
    private readonly scenario: ScriptedScenario,
    transport: Transport,
    sdk: string,
    events: Events,
  ) {
    this.wire = new Wire(transport, token, sdk);
    const placeholders = { url, token, transport };
    this.client = clientFor(scenario, placeholders);
    this.observe = fill(scenario.observe, placeholders);
    const steps = z.array(Step).parse(fill(scenario.script, placeholders));
    this.done = this.play(new Script(this.wire, events, scenario.stepMs), steps);
  }

  /** Plays the script, at most its time; what it left unread fails it. */
  private async play(script: Script, steps: readonly Step[]): Promise<void> {
    const wire = this.wire;
    const limit = this.scenario.timeoutMs ?? SCRIPT_MS;
    const ran = (async (): Promise<boolean> => {
      try {
        await script.run(steps);
        for (const each of wire.messages.drain()) {
          wire.fail("end", "no more messages", each.message);
        }
      } catch (error) {
        if (!(error instanceof Stop)) {
          wire.fail("script", "to run", String(error));
        }
      }
      return true;
    })();
    if (!(await Promise.race([ran, sleep(limit).then(() => false)]))) {
      wire.fail("script", `to end within ${limit} ms`, "still running");
    }
    wire.running = false;
    wire.log("· script ended");
  }

  scriptEnded(ms: number): Promise<boolean> {
    return Promise.race([this.done.then(() => true), sleep(ms).then(() => false)]);
  }

  async result(report: Report, ms: number): Promise<Result> {
    if (!(await this.scriptEnded(ms))) {
      this.wire.fail("script", `to end within ${ms} ms of the report`, "still running");
    }
    return this.wire.resultWith(compareReport({ ...this.scenario, observe: this.observe }, report));
  }

  close(): Promise<void> {
    this.wire.close();
    return Promise.resolve();
  }
}
