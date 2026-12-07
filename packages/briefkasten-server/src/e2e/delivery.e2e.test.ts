import { spawn } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  connect,
  createApiClient,
  webSocketConnector,
  type ApiCaller,
  type BriefkastenEvent,
  type DeliveryPolicy,
  type HandlerContext,
  type Inbox,
  type SocketConnector,
} from "briefkasten";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serveInstance, type RunningInstance } from "../node/instance";

/**
 * The delivery plan's end-to-end scenarios against a real Node gateway on SQLite: three
 * `connect()` clients in this process (each with its own instance id), the CLI as a child
 * process, events through the real ingest path (`events.emit`). Run by the e2e job:
 * `npx vitest run --config vitest.e2e.config.ts`. `BRIEFKASTEN_E2E_URL` and
 * `BRIEFKASTEN_E2E_MANAGE_TOKEN` point it at another gateway (a Worker under `wrangler dev`)
 * instead, where the restart scenario evicts nothing and is skipped.
 */

const MANAGE = "bk_pat_e2e_manage_0123456789abcdef";
const WORKERS = "bk_sub_e2e_workers_0123456789abcdef";
/** The CLI to run: its build, or what `BRIEFKASTEN_E2E_CLI` names (a script and its arguments). */
const CLI = process.env["BRIEFKASTEN_E2E_CLI"]?.split(" ") ?? [
  join(import.meta.dirname, "..", "..", "..", "briefkasten-cli", "dist", "main.mjs"),
];

const RECEIPTS = {
  timeoutSeconds: 5,
  attempts: 5,
  backoff: { kind: "fixed", initialSeconds: 1, maxSeconds: 60 },
  errors: true,
} as const;

let dir = "";
let running: RunningInstance | undefined;
let url = "";
let api: ApiCaller;

async function start(port = 0): Promise<void> {
  running = await serveInstance({
    configPath: join(dir, "briefkasten.config.json"),
    port,
    host: "127.0.0.1",
    log: () => undefined,
  });
  url = `http://127.0.0.1:${running.main.port}`;
  api = createApiClient({ url, token: () => Promise.resolve(MANAGE) });
}

/** A release not set yet. */
const NOTHING = (): void => undefined;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "briefkasten-e2e-"));
  await writeFile(
    join(dir, "briefkasten.config.json"),
    JSON.stringify({
      mode: "single",
      store: { kind: "sqlite", path: "events.sqlite" },
      sources: { ci: { adapter: "generic", secrets: ["e2e-secret-0123456789"] } },
      tokens: {
        ops: { scope: "manage", token: MANAGE },
        workers: { scope: "subscribe", token: WORKERS },
      },
    }),
  );
  await start();
}, 60_000);

afterAll(async () => {
  await running?.close();
});

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error("timed out");
    }
    await sleep(50);
  }
}

async function policy(delivery: DeliveryPolicy): Promise<void> {
  await api.call("tokens.update", { id: "workers", delivery });
  // The change closes the subscriber's streams; give the gateway its reload.
  await sleep(100);
}

async function emit(target: string, count = 1): Promise<string[]> {
  const ids: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const { id } = await api.call("events.emit", {
      project: "default",
      source: "ci",
      event: "job",
      target,
      body: { n: index },
    });
    ids.push(id);
  }
  return ids;
}

/** An instance: a `connect()` client with its own id, recording what it handled, and how many messages it sent. */
interface Instance {
  readonly name: string;
  readonly handled: string[];
  readonly inbox: Inbox<Record<never, never>>;
  readonly kill: () => void;
  sent: number;
}

function instance(
  name: string,
  handler: (event: BriefkastenEvent, context: HandlerContext) => Promise<void> | void = () =>
    undefined,
  options: { readonly receipts?: boolean } = {},
): Instance {
  const kill = new AbortController();
  const counted: Instance = {
    name,
    handled: [],
    inbox: connect({
      url,
      token: WORKERS,
      instance: name,
      receipts: options.receipts ?? false,
      transport: "websocket",
      signal: kill.signal,
      connect: counting(),
      reconnectDelayMs: 100,
    }),
    kill: () => {
      kill.abort();
    },
    sent: 0,
  };
  function counting(): SocketConnector {
    const base = webSocketConnector();
    return async (target, protocols) => {
      const socket = await base(target, protocols);
      return {
        ...socket,
        send: (text) => {
          if (text !== "ping") {
            counted.sent += 1;
          }
          socket.send(text);
        },
      };
    };
  }
  counted.inbox.on("*:*:*:**:*", async (event, context) => {
    await handler(event, context);
    counted.handled.push(event.id);
  });
  return counted;
}

async function log(id: string) {
  return (await api.call("events.get", { id })).deliveryLog;
}

function cli(
  args: readonly string[],
  env: Record<string, string> = {},
): Promise<{ code: number; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...CLI, ...args, "--target", url], {
      env: { ...process.env, BRIEFKASTEN_TOKEN: MANAGE, ...env },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      err += chunk.toString();
    });
    child.on("close", (code) => {
      resolve({ code: code ?? 1, out, err });
    });
  });
}

describe.sequential("delivery end to end", () => {
  it("1. one, round-robin, three instances: each event once, in order, and the group cursor", async () => {
    await policy({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: null,
      receipts: null,
    });
    const all = [instance("a"), instance("b"), instance("c")];
    await sleep(300);
    const ids = await emit("rr", 30);
    await until(() => all.reduce((sum, each) => sum + each.handled.length, 0) === 30);
    expect(all.map((each) => each.handled.length)).toEqual([10, 10, 10]);
    for (const each of all) {
      expect(each.handled).toEqual(each.handled.toSorted());
    }
    expect(new Set(all.flatMap((each) => each.handled))).toEqual(new Set(ids));
    for (const each of all) {
      each.kill();
    }
    await sleep(300);
    const later = await emit("rr", 5);
    const back = instance("a");
    await until(() => back.handled.length === 5);
    await sleep(500);
    expect(back.handled).toEqual(later);
    back.kill();
  });

  it("2. a killed instance's event goes to another after the grace, as attempt 2", async () => {
    await policy({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: 1,
      receipts: RECEIPTS,
    });
    const blocked = instance("a", () => new Promise(() => undefined), { receipts: true });
    await sleep(300);
    const [id = ""] = await emit("killed");
    await until(async () => (await log(id)).some((each) => each.status === "pending"));
    blocked.kill();
    const other = instance("b", undefined, { receipts: true });
    await until(() => other.handled.includes(id), 30_000);
    await until(async () => (await log(id)).some((each) => each.status === "done"));
    const entries = await log(id);
    expect(entries.map((each) => [each.instance, each.attempt, each.status])).toEqual([
      ["a", 1, "lost"],
      ["b", 2, "done"],
    ]);
    const shown = await cli(["event", "show", id]);
    expect(shown.out).toContain("lost");
    expect(shown.out).toContain("done");
    other.kill();
  }, 60_000);

  it("3. a long job keeps its lease with heartbeats: one attempt, done", async () => {
    await policy({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: 1,
      receipts: { ...RECEIPTS, timeoutSeconds: 2 },
    });
    const slow = instance("a", () => sleep(6000), { receipts: true });
    await sleep(300);
    const [id = ""] = await emit("long");
    await until(() => slow.handled.includes(id), 20_000);
    await until(async () => (await log(id)).some((each) => each.status === "done"));
    expect((await log(id)).map((each) => [each.attempt, each.status])).toEqual([[1, "done"]]);
    // Heartbeats at 1 s, then every second, batched with the receipt: a handful of messages.
    expect(slow.sent).toBeLessThanOrEqual(8);
    slow.kill();
  }, 30_000);

  it("4. sticky keys stay on one instance and in order, a failure holds its key, and keys move when an owner leaves", async () => {
    await policy({
      mode: "one",
      strategy: { kind: "sticky", key: "{target}" },
      prefetch: 10,
      receipts: RECEIPTS,
    });
    let failedOnce = false;
    const owners = new Map<string, Set<string>>();
    const order = new Map<string, string[]>();
    const handler =
      (name: string) =>
      async (event: BriefkastenEvent): Promise<void> => {
        await sleep(Math.random() * 30);
        if (event.target === "a" && event.body["n"] === 2 && !failedOnce) {
          failedOnce = true;
          throw new Error("once");
        }
        owners.set(event.target, new Set([...(owners.get(event.target) ?? []), name]));
        order.set(event.target, [...(order.get(event.target) ?? []), event.id]);
      };
    const all = [
      instance("a", handler("a"), { receipts: true }),
      instance("b", handler("b"), { receipts: true }),
      instance("c", handler("c"), { receipts: true }),
    ];
    await sleep(300);
    const sent = new Map<string, string[]>([
      ["a", []],
      ["b", []],
      ["c", []],
    ]);
    for (let index = 0; index < 10; index += 1) {
      for (const target of ["a", "b", "c"]) {
        const { id } = await api.call("events.emit", {
          project: "default",
          source: "ci",
          event: "job",
          target,
          body: { n: index },
        });
        sent.get(target)?.push(id);
      }
    }
    await until(
      () => [...order.values()].reduce((sum, each) => sum + each.length, 0) === 30,
      40_000,
    );
    for (const target of ["a", "b", "c"]) {
      expect(order.get(target)).toEqual(sent.get(target));
      expect(owners.get(target)?.size).toBe(1);
    }
    const ownerOfB = [...(owners.get("b") ?? [])][0];
    const leaving = all.find((each) => each.name === ownerOfB);
    leaving?.kill();
    await sleep(12_000);
    order.clear();
    owners.clear();
    const more = await emit("b", 5);
    await until(() => (order.get("b") ?? []).length === 5, 30_000);
    expect(order.get("b")).toEqual(more);
    expect(owners.get("b")?.has(ownerOfB ?? "")).toBe(false);
    for (const each of all) {
      each.kill();
    }
  }, 120_000);

  it("5. a dead letter, listed by the API and the CLI, replayed from attempt 1", async () => {
    await policy({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: 1,
      receipts: { ...RECEIPTS, attempts: 3 },
    });
    let broken = true;
    const worker = instance(
      "a",
      () => {
        if (broken) {
          throw new Error("db down");
        }
      },
      { receipts: true },
    );
    await sleep(300);
    const [id = ""] = await emit("dead");
    await until(
      async () =>
        (await api.call("deadLetters.list", { subscriber: "workers" })).deadLetters.length === 1,
      30_000,
    );
    const [letter] = (await api.call("deadLetters.list", { subscriber: "workers" })).deadLetters;
    expect(letter?.id).toBe(id);
    expect(letter?.attempts).toBe(3);
    expect(letter?.lastError?.message).toBe("db down");
    expect(new TextEncoder().encode(JSON.stringify(letter?.lastError)).length).toBeLessThanOrEqual(
      2200,
    );
    expect((await log(id)).filter((each) => each.status === "failed").length).toBe(3);
    const listed = await cli(["dead-letters", "list", "--subscriber", "workers"]);
    expect(listed.out).toContain("db down");
    broken = false;
    const replayed = await cli(["dead-letters", "replay", id, "--subscriber", "workers"]);
    expect(replayed.out).toContain("replaying 1");
    await until(() => worker.handled.includes(id), 20_000);
    await until(async () => (await log(id)).at(-1)?.status === "done");
    expect((await log(id)).at(-1)).toMatchObject({ attempt: 1, status: "done", redelivery: true });
    expect((await api.call("deadLetters.list", { subscriber: "workers" })).deadLetters).toEqual([]);
    worker.kill();
  }, 60_000);

  it("6. all with receipts: only the failing instance retries, and a departed instance's copies are abandoned", async () => {
    await policy({ mode: "all", receipts: RECEIPTS });
    let failed = false;
    const a = instance(
      "a",
      () => {
        if (!failed) {
          failed = true;
          throw new Error("once");
        }
      },
      { receipts: true },
    );
    const b = instance("b", undefined, { receipts: true });
    await sleep(300);
    const [id = ""] = await emit("all");
    await until(() => a.handled.includes(id) && b.handled.includes(id), 20_000);
    // The last receipt goes with the next batch, within a second.
    await until(async () => (await log(id)).filter((each) => each.status === "done").length === 2);
    const entries = await log(id);
    expect(entries.filter((each) => each.instance === "b").map((each) => each.status)).toEqual([
      "done",
    ]);
    expect(entries.filter((each) => each.instance === "a").map((each) => each.status)).toEqual([
      "failed",
      "done",
    ]);
    const stuck = instance("c", () => new Promise(() => undefined), { receipts: true });
    await sleep(300);
    const [second = ""] = await emit("all");
    await until(async () =>
      (await log(second)).some((each) => each.instance === "c" && each.status === "pending"),
    );
    stuck.kill();
    await until(
      async () =>
        (await log(second)).some((each) => each.instance === "c" && each.status === "abandoned"),
      20_000,
    );
    expect((await api.call("deadLetters.list", { subscriber: "workers" })).deadLetters).toEqual([]);
    a.kill();
    b.kill();
  }, 60_000);

  it("7. the CLI as a consumer: a non-zero exit fails with its code and stderr; no --ack is refused", async () => {
    await policy({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: 1,
      receipts: { ...RECEIPTS, attempts: 1 },
    });
    const listener = cli(["listen", "--ack", "--once", "--exec", "echo broken >&2; exit 3"], {
      BRIEFKASTEN_TOKEN: WORKERS,
    });
    await sleep(8000);
    const [id = ""] = await emit("cli");
    await listener;
    await until(async () => (await log(id)).some((each) => each.status === "failed"));
    const failed = (await log(id)).find((each) => each.status === "failed");
    expect(failed?.error).toEqual({ message: "exit 3", type: "exit", stack: "broken\n" });
    const refused = await cli(["listen", "--once"], { BRIEFKASTEN_TOKEN: WORKERS });
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("briefkasten listen --ack");
  }, 120_000);

  it("8. a restart keeps the lease of an instance that comes back: its done settles the event, no second attempt", async () => {
    await policy({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: 1,
      receipts: RECEIPTS,
    });
    let finish: () => void = NOTHING;
    const worker = instance(
      "a",
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      { receipts: true },
    );
    await sleep(300);
    const [id = ""] = await emit("restart");
    await until(async () => (await log(id)).some((each) => each.status === "pending"));
    const port = running?.main.port ?? 0;
    await running?.close();
    await start(port);
    // The client reconnects within the grace as the same instance, and then answers.
    await sleep(1500);
    finish();
    await until(async () => (await log(id)).some((each) => each.status === "done"), 20_000);
    expect((await log(id)).map((each) => [each.attempt, each.status])).toEqual([[1, "done"]]);
    worker.kill();
  }, 60_000);

  it("9. the meter counts outcomes per subscriber, and receipts cost about a message a second", async () => {
    const usage = await api.call("usage", { by: ["subscriber"] });
    const workers = usage.rows.find((row) => row.subscriber === "workers");
    expect(workers?.deliveryFailures).toBeGreaterThan(0);
    expect(workers?.deadLetters).toBeGreaterThan(0);
    expect(workers?.redeliveries).toBeGreaterThan(0);
    expect(workers?.deliveriesDone).toBeGreaterThan(0);

    await policy({
      mode: "one",
      strategy: { kind: "round-robin" },
      prefetch: 50,
      receipts: RECEIPTS,
    });
    const busy = instance("a", undefined, { receipts: true });
    await sleep(300);
    const before = busy.sent;
    for (let second = 0; second < 5; second += 1) {
      await emit("rate", 10);
      await sleep(1000);
    }
    await until(() => busy.handled.length === 50);
    await sleep(1500);
    // 50 events in about 5 s at 10 a second: about one receipts message a second.
    expect(busy.sent - before).toBeLessThanOrEqual(8);
    console.warn(`message ratio: ${busy.sent - before} client messages for 50 events at 10/s`);
    busy.kill();
  }, 60_000);
});
