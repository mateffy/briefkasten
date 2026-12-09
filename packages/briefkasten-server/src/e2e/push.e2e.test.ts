import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createApiClient,
  newWebhookKeyPair,
  verifyWebhook,
  type ApiCaller,
  type WebhookVerifying,
} from "briefkasten";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { serveInstance, type RunningInstance } from "../node/instance";

/**
 * Push endpoints end to end: a real Node gateway POSTs each event to an HTTP server in this
 * process, which verifies it the way a consumer does, with `verifyWebhook`. Run by the e2e job:
 * `npx vitest run --config vitest.e2e.config.ts src/e2e/push.e2e.test.ts`.
 */

const MANAGE = "bk_pat_e2e_manage_0123456789abcdef";
const FIRST_SECRET = `whsec_${Buffer.from("e2e-push-secret-0123456789abcdef").toString("base64")}`;

interface Received {
  readonly id: string;
  readonly type: string;
  readonly target: string;
  /** Whether it verified with what the test expected it to verify with at the time. */
  readonly verified: boolean;
}

let dir = "";
let running: RunningInstance | undefined;
let api: ApiCaller;
let server: Server;
let endpointUrl = "";
let publicKey = "";
/** What the endpoint verifies with now. */
let verifying: WebhookVerifying = { secrets: [FIRST_SECRET] };
/** The statuses the endpoint answers next; 204 once there are none. */
const answers: number[] = [];
const received: Received[] = [];

beforeAll(async () => {
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (typeof value === "string") {
          headers.set(name, value);
        }
      }
      void (async (): Promise<void> => {
        const result = await verifyWebhook(headers, body, verifying);
        const payload: { type: string; data: { target: string } } = JSON.parse(body);
        received.push({
          id: headers.get("webhook-id") ?? "",
          type: payload.type,
          target: payload.data.target,
          verified: result.ok,
        });
        response.writeHead(answers.shift() ?? 204).end();
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the endpoint listens on no port");
  }
  endpointUrl = `http://127.0.0.1:${address.port}/hook`;
  const pair = await newWebhookKeyPair((size) => crypto.getRandomValues(new Uint8Array(size)));
  publicKey = pair.publicKey;
  dir = await mkdtemp(join(tmpdir(), "briefkasten-push-e2e-"));
  await writeFile(
    join(dir, "briefkasten.config.json"),
    JSON.stringify({
      mode: "single",
      endpoints: { signingKey: pair.secretKey },
      sources: { ci: { adapter: "generic", secrets: ["e2e-secret-0123456789"] } },
      tokens: {
        ops: { scope: "manage", token: MANAGE },
        hooks: {
          scope: "subscribe",
          token: "bk_sub_e2e_hooks_0123456789abcdef",
          endpoint: { url: endpointUrl, secrets: [FIRST_SECRET] },
        },
      },
    }),
  );
  running = await serveInstance({
    configPath: join(dir, "briefkasten.config.json"),
    port: 0,
    host: "127.0.0.1",
    log: () => undefined,
  });
  api = createApiClient({
    url: `http://127.0.0.1:${running.main.port}`,
    token: () => Promise.resolve(MANAGE),
  });
}, 60_000);

afterAll(async () => {
  await running?.close();
  await new Promise((resolve) => server.close(resolve));
});

async function emit(target: string): Promise<string> {
  const { id } = await api.call("events.emit", {
    project: "default",
    source: "ci",
    event: "job.done",
    target,
    body: { target },
  });
  return id;
}

/** Waits until the endpoint got `count` requests. */
async function receivedCount(count: number, timeoutMs = 20_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (received.length < count) {
    if (Date.now() > until) {
      throw new Error(`the endpoint got ${received.length} requests, not ${count}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("push endpoints, end to end", () => {
  it("POST each event, signed with the endpoint's secret and the gateway's key", async () => {
    const id = await emit("a");
    await receivedCount(1);
    expect(received[0]).toEqual({ id, type: "ci.job.done", target: "a", verified: true });
    const status = await api.call("delivery.status", { subscriber: "hooks" });
    expect(status.endpoint).toMatchObject({ id: "ep_hooks", status: "active", publicKey });
    // The same request also verifies with the gateway's public key alone (v2a).
    verifying = { publicKeys: [publicKey], endpointId: "ep_hooks" };
    await emit("b");
    await receivedCount(2);
    expect(received[1]).toMatchObject({ target: "b", verified: true });
  });

  it("keep verifying with the old secret while a rotation's grace runs", async () => {
    const rotated = await api.call("tokens.update", {
      id: "hooks",
      rotateSecret: true,
      graceSeconds: 3600,
    });
    expect(rotated.endpoint?.liveSecrets).toBe(2);
    verifying = { secrets: [FIRST_SECRET] };
    await emit("c");
    await receivedCount(3);
    expect(received[2]).toMatchObject({ target: "c", verified: true });
    verifying = { secrets: [rotated.endpointSecret ?? ""] };
    await emit("d");
    await receivedCount(4);
    expect(received[3]).toMatchObject({ target: "d", verified: true });
  });

  it("disable an endpoint that answers 410, hold its events, and send them once enabled", async () => {
    answers.push(410);
    const gone = await emit("e");
    await receivedCount(5);
    const disabled = await api.call("delivery.status", { subscriber: "hooks" });
    expect(disabled.endpoint).toMatchObject({
      status: "disabled",
      disabledReason: "the endpoint answered 410 Gone",
    });
    const held = await emit("f");
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(received).toHaveLength(5);
    expect(await api.call("subscribers.enableEndpoint", { subscriber: "hooks" })).toMatchObject({
      enabled: true,
      endpoint: { status: "active" },
    });
    // The held event at once; the one that met the 410 after its retry wait (5 s, ±10%).
    await receivedCount(7);
    expect(
      received
        .slice(5)
        .map((each) => each.id)
        .toSorted(),
    ).toEqual([gone, held].toSorted());
    expect(received.slice(5).every((each) => each.verified)).toBe(true);
  });
});
