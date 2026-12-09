import type { DesiredConfig } from "briefkasten";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  ADMIN_TOKEN,
  SUBSCRIBER_TOKEN,
  desiredConfig,
  githubDelivery,
  signingKeys,
  startWorker,
  subscribe,
  type Keys,
  type RunningWorker,
} from "./kit";

/**
 * The Worker under `wrangler dev`: a control plane pushes a signed config, a provider posts a
 * signed delivery, a subscriber gets it over a hibernating WebSocket, resumes after a reconnect,
 * and the limits and a suspension hold.
 */

let keys: Keys;
let worker: RunningWorker;
let persist: string;

beforeAll(async () => {
  keys = await signingKeys();
  persist = await mkdtemp(join(tmpdir(), "briefkasten-cloudflare-"));
  worker = await startWorker(keys.publicKey, persist);
});

afterAll(async () => {
  await worker.dispose();
  await rm(persist, { recursive: true, force: true });
});

const admin = { authorization: `Bearer ${ADMIN_TOKEN}`, "content-type": "application/json" };

async function push(config: DesiredConfig, signature?: string): Promise<Response> {
  const envelope = {
    config,
    signature: { alg: "Ed25519", keyId: "dev", value: signature ?? (await keys.sign(config)) },
  };
  return fetch(`${worker.url}/api/v1/tenants/${config.tenant}/config`, {
    method: "PUT",
    headers: admin,
    body: JSON.stringify(envelope),
  });
}

async function deliver(tenant: string, event?: string): Promise<Response> {
  const delivery = await githubDelivery(event);
  return fetch(`${worker.url}/t/${tenant}/hooks/acme-shop/github`, {
    method: "POST",
    headers: delivery.headers,
    body: delivery.body,
  });
}

const WireEvent = z.object({
  type: z.string(),
  event: z.object({ id: z.string(), tenant: z.string(), adapter: z.string() }),
});

function wire(message: unknown): z.infer<typeof WireEvent> {
  return WireEvent.parse(message);
}

const Events = z.object({ events: z.array(z.unknown()) });
const Projects = z.object({ projects: z.array(z.object({ name: z.string() })) });
const Usage = z.object({ rows: z.array(z.object({ tenant: z.string(), events: z.number() })) });

describe("the Worker", () => {
  it("answers its health without a tenant", async () => {
    const response = await fetch(`${worker.url}/health`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true });
  });

  it("refuses a config whose signature does not verify, and keeps nothing", async () => {
    const config = await desiredConfig("acme", 1);
    const forged = await keys.sign({ ...config, plan: "unlimited" });
    const response = await push(config, forged);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "bad_signature" } });
    expect((await deliver("acme")).status).toBe(404);
  });

  it("takes a signed config, and answers an old version with the one it keeps", async () => {
    const config = await desiredConfig("acme", 2);
    const first = await push(config);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ version: 2 });
    const again = await push(await desiredConfig("acme", 1));
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ version: 2 });
  });

  it("hands a signed GitHub delivery to a WebSocket subscriber, and resumes after a reconnect", async () => {
    const subscriber = await subscribe(`${worker.url}/t/acme/api/v1/stream`, SUBSCRIBER_TOKEN);
    const delivered = await deliver("acme");
    expect(delivered.status).toBeLessThan(300);
    const [first] = await subscriber.received(1);
    expect(wire(first)).toMatchObject({
      type: "event",
      event: { tenant: "acme", adapter: "github" },
    });
    subscriber.close();
    await subscriber.closed;

    expect((await deliver("acme")).status).toBeLessThan(300);
    const since = wire(first).event.id;
    const resumed = await subscribe(
      `${worker.url}/t/acme/api/v1/stream?since=${since}`,
      SUBSCRIBER_TOKEN,
    );
    const [second] = await resumed.received(1);
    expect(wire(second).event.id > since).toBe(true);
    resumed.close();
  });

  it("finds a subscriber token's tenant without the tenant in the URL", async () => {
    const subscriber = await subscribe(`${worker.url}/api/v1/stream`, SUBSCRIBER_TOKEN);
    expect((await deliver("acme")).status).toBeLessThan(300);
    expect(wire((await subscriber.received(1))[0]).event.tenant).toBe("acme");
    subscriber.close();
  });

  it("lets the admin read a tenant's events with Briefkasten-Tenant, and usage across tenants", async () => {
    const events = await fetch(`${worker.url}/api/v1/events?limit=10`, {
      headers: { ...admin, "briefkasten-tenant": "acme" },
    });
    expect(events.status).toBe(200);
    expect(Events.parse(await events.json()).events.length).toBeGreaterThanOrEqual(3);
    const from = new Date(Date.now() - 86_400_000).toISOString();
    const usage = await fetch(
      `${worker.url}/api/v1/tenants/usage?from=${from}&to=${new Date().toISOString()}&by=day`,
      {
        headers: admin,
      },
    );
    expect(usage.status).toBe(200);
    const { rows } = Usage.parse(await usage.json());
    expect(rows.find((row) => row.tenant === "acme")?.events).toBeGreaterThanOrEqual(3);
  });

  it("gives every tenant the default project, and answers a tenant operation without the header with 400", async () => {
    const projects = await fetch(`${worker.url}/api/v1/projects`, {
      headers: { ...admin, "briefkasten-tenant": "acme" },
    });
    expect(projects.status).toBe(200);
    expect(Projects.parse(await projects.json()).projects.map((each) => each.name)).toContain(
      "default",
    );
    const unnamed = await fetch(`${worker.url}/api/v1/projects`, { headers: admin });
    expect(unnamed.status).toBe(400);
  });

  it("refuses a body over the limit before the tenant's object, and a rate over the tenant's", async () => {
    const config = await desiredConfig("acme-limits", 1);
    await push({ ...config, limits: { ...config.limits, ratePerSourcePerMinute: 2 } });
    const big = await fetch(`${worker.url}/t/acme-limits/hooks/acme-shop/github`, {
      method: "POST",
      body: "x".repeat(70_000),
    });
    expect(big.status).toBe(413);
    expect((await deliver("acme-limits")).status).toBeLessThan(300);
    expect((await deliver("acme-limits")).status).toBeLessThan(300);
    expect((await deliver("acme-limits")).status).toBe(429);
  });

  it("refuses everything of a suspended tenant and closes its open streams", async () => {
    const subscriber = await subscribe(`${worker.url}/t/acme/api/v1/stream`, SUBSCRIBER_TOKEN);
    expect((await push(await desiredConfig("acme", 3, { status: "suspended" }))).status).toBe(200);
    expect(await subscriber.closed).toMatchObject({ code: 4403 });
    const hook = await deliver("acme");
    expect(hook.status).toBe(403);
    expect(await hook.json()).toMatchObject({ error: { code: "tenant_suspended" } });
    const stream = await fetch(`${worker.url}/t/acme/api/v1/stream`, {
      headers: { authorization: `Bearer ${SUBSCRIBER_TOKEN}`, accept: "text/event-stream" },
    });
    expect(stream.status).toBe(403);
  });

  it("answers a tenant nobody pushed with 404 and keeps nothing", async () => {
    expect((await deliver("nobody")).status).toBe(404);
    const unknown = await fetch(`${worker.url}/api/v1/whoami`, {
      headers: { authorization: "Bearer bk_sub_unknown" },
    });
    expect(unknown.status).toBe(401);
  });
});
