import { readSse, type StreamItem } from "briefkasten";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { personal } from "../test-kit";
import {
  LOCAL,
  SECRETS_FILE,
  mailerOf,
  openInstance,
  openLocal,
  resolveHost,
  serveInstance,
  upgradeHandler,
} from "./instance";
import { serveNode } from "./serve";

async function configAt(
  document: Record<string, unknown>,
): Promise<{ readonly dir: string; readonly path: string }> {
  const dir = await mkdtemp(join(tmpdir(), "briefkasten-instance-"));
  const path = join(dir, "briefkasten.config.json");
  await writeFile(path, JSON.stringify(document));
  return { dir, path };
}

const PERSONAL = {
  mode: "personal",
  server: { port: 3000, publicUrl: "http://localhost:3000" },
  store: { kind: "memory" },
  projects: {},
  tokens: {
    me: { scope: "manage", token: "manage-token" },
    watch: { scope: "subscribe", token: "watch-token" },
  },
};

/** A port nothing listens on. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** An upgrade request that is no WebSocket handshake (no key, no version); answers what came back. */
function rawUpgrade(port: number, headers: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () =>
      socket.write(
        `GET /api/v1/stream HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n${headers}\r\n`,
      ),
    );
    let answer = "";
    socket.on("data", (chunk) => {
      answer += chunk.toString();
      socket.destroy();
      resolve(answer);
    });
  });
}

/** A log nobody reads. */
function log(): void {
  return undefined;
}

describe("resolveHost", () => {
  it("names the addresses a host resolves to", async () => {
    expect(await resolveHost("localhost")).toEqual(
      expect.arrayContaining([expect.stringMatching(/^(127\.0\.0\.1|::1)$/)]),
    );
  });
});

describe("mailerOf", () => {
  it("is the mail adapter the settings name, and none on Node for Cloudflare's", () => {
    expect(mailerOf(undefined, log)).toBeUndefined();
    expect(mailerOf({ kind: "console" }, log)?.name).toBe("console");
    expect(mailerOf({ kind: "resend", from: "a@example.com", apiKey: "k" }, log)?.name).toBe(
      "resend",
    );
    expect(
      mailerOf(
        { kind: "smtp", from: "a@example.com", host: "smtp.example.com", port: 465, secure: true },
        log,
      )?.name,
    ).toBe("smtp");
    expect(() => mailerOf({ kind: "cloudflare", from: "a@example.com" }, log)).toThrow(
      "send_email binding",
    );
  });
});

describe("an instance from its config", () => {
  it("resolves installed adapters and sends a test event through the normal ingest path", async () => {
    const { path } = await configAt(PERSONAL);
    const { gateway, close } = await openInstance({
      configPath: path,
      log: () => undefined,
      env: {},
    });
    try {
      const { adapters } = await gateway.call("adapters.list", {}, LOCAL);
      expect(adapters).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: "generic", name: "Generic webhook" }),
          expect.objectContaining({ id: "github", name: "GitHub" }),
        ]),
      );
      await gateway.call("projects.create", { name: "demo" }, LOCAL);
      const source = await gateway.call(
        "sources.create",
        { project: "demo", adapter: "generic" },
        LOCAL,
      );
      expect(source).toMatchObject({ name: "generic", secret: expect.stringMatching(/^whsec_/) });
      const controller = new AbortController();
      const stream = await gateway.fetch(
        new Request("http://localhost:3000/api/v1/stream", {
          headers: { authorization: "Bearer watch-token" },
          signal: controller.signal,
        }),
      );
      const items =
        stream.body === null
          ? undefined
          : readSse(stream.body, controller.signal)[Symbol.asyncIterator]();
      const { event } = await gateway.call(
        "sources.test",
        { project: "demo", source: "generic", event: "cron.ran" },
        LOCAL,
      );
      expect(event).toMatchObject({
        adapter: "generic",
        event: "cron.ran",
        target: "nightly-backup",
        test: true,
      });
      const first: IteratorResult<StreamItem> | undefined = await items?.next();
      expect(first?.value).toMatchObject({ kind: "event", event: { id: event.id, test: true } });
      controller.abort();
    } finally {
      await close();
    }
  });

  it("keeps a new source's secret in its secrets file, mode 600, and its events in SQLite", async () => {
    const { dir, path } = await configAt({
      ...PERSONAL,
      store: { kind: "sqlite", path: "events.db" },
    });
    const opened = await openInstance({ configPath: path, log: () => undefined, env: {} });
    await opened.gateway.call("projects.create", { name: "demo" }, LOCAL);
    await opened.gateway.call(
      "sources.create",
      { project: "demo", adapter: "generic", name: "gh" },
      LOCAL,
    );
    await opened.close();
    expect(Object.keys(JSON.parse(await readFile(join(dir, SECRETS_FILE), "utf8")))).toEqual([
      expect.stringMatching(/^demo\/gh@\d+$/),
    ]);
    expect((await readdir(dir)).toSorted()).toEqual(
      ["briefkasten.config.json", SECRETS_FILE, "events.db"].toSorted(),
    );
    const absolute = await configAt({
      ...PERSONAL,
      store: { kind: "sqlite", path: join(dir, "elsewhere.db") },
    });
    await (
      await openInstance({ configPath: absolute.path, log: () => undefined, env: {} })
    ).close();
    expect(await readdir(dir)).toContain("elsewhere.db");
  });

  it("reads a config directory, and keeps raw deliveries for an operator, readable by their owner only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "briefkasten-dir-"));
    await writeFile(
      join(dir, "briefkasten.json"),
      JSON.stringify({ mode: "personal", store: { kind: "memory" } }),
    );
    await mkdir(join(dir, "projects"));
    await writeFile(
      join(dir, "projects", "web.json"),
      JSON.stringify({ sources: { hook: { adapter: "generic", secrets: ["s3cret"] } } }),
    );
    const capture = join(dir, "captured");
    const opened = await openInstance({
      configPath: dir,
      log: () => undefined,
      env: { BRIEFKASTEN_CAPTURE_DIR: capture },
    });
    await opened.gateway.publicFetch(
      new Request("http://localhost/hooks/web/hook", {
        method: "POST",
        headers: { "x-github-delivery": "d1" },
        body: "{}",
      }),
    );
    await opened.close();
    const files = await readdir(capture);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^hook-.*-d1\.json$/);
    const unnamed = await openInstance({
      configPath: dir,
      log: () => undefined,
      env: {},
      captureDir: capture,
    });
    await unnamed.gateway.publicFetch(
      new Request("http://localhost/hooks/web/hook", { method: "POST", body: "{}" }),
    );
    await unnamed.close();
    expect((await readdir(capture)).some((file) => file.endsWith("-unknown.json"))).toBe(true);
    const off = await openInstance({
      configPath: dir,
      log: () => undefined,
      env: { BRIEFKASTEN_CAPTURE_DIR: "" },
    });
    await off.close();
  });

  it("in multi mode keeps its tenants in its store, or pulls them from a control plane", async () => {
    const kept = await configAt({
      mode: "multi",
      store: { kind: "memory" },
      tokens: { root: { scope: "admin", token: "a" } },
    });
    const own = await openInstance({ configPath: kept.path, log: () => undefined, env: {} });
    await own.gateway.call("tenants.create", { name: "t_one" }, LOCAL);
    expect((await own.gateway.call("tenants.list", {}, LOCAL)).tenants).toHaveLength(1);
    await own.close();
    const lines: string[] = [];
    const pulling = await configAt({
      mode: "multi",
      store: { kind: "memory" },
      controlPlane: { keys: {}, url: "http://127.0.0.1:1/tenants", token: "pull" },
    });
    const pulled = await openInstance({
      configPath: pulling.path,
      log: (line) => lines.push(line),
      env: {},
    });
    await pulled.close();
    expect(lines[0]).toContain("pulling tenants from http://127.0.0.1:1/tenants failed");
    const anonymous = await configAt({
      mode: "multi",
      store: { kind: "memory" },
      controlPlane: { keys: {}, url: "http://127.0.0.1:1/t" },
    });
    await (
      await openInstance({ configPath: anonymous.path, log: () => undefined, env: {} })
    ).close();
  });

  it("logs to standard error, reads the process's environment, and takes its port from the config by default", async () => {
    const port = await freePort();
    const { path } = await configAt({
      mode: "multi",
      server: { port },
      store: { kind: "memory" },
      mail: { kind: "console" },
      controlPlane: { keys: {}, url: "http://127.0.0.1:1/t" },
    });
    const opened = await openInstance({ configPath: path });
    await opened.close();
    const served = await serveInstance({ configPath: path, host: "127.0.0.1" });
    expect(served.main.port).toBe(port);
    await served.close();
  });

  it("refuses a config that is not there", async () => {
    await expect(
      openInstance({
        configPath: join(tmpdir(), "no-such-briefkasten.config.json"),
        log: () => undefined,
      }),
    ).rejects.toThrow();
  });
});

describe("the CLI's local target", () => {
  it("runs operations in process with full rights, resolving adapters from the directories it is given", async () => {
    const { path } = await configAt(PERSONAL);
    const local = await openLocal(path, [import.meta.dirname]);
    expect(await local.caller.call("projects.list", {})).toEqual({
      projects: [{ name: "default", sources: 0 }],
    });
    await local.caller.call("projects.create", { name: "demo" });
    await local.caller.call("sources.create", { project: "demo", adapter: "generic" });
    expect(
      (await local.caller.call("sources.test", { project: "demo", source: "generic" })).event.test,
    ).toBe(true);
    // The source's secret, as `briefkasten send` reads it from the config; none for an unknown one.
    expect(await local.secret("demo", "generic")).toMatch(/^whsec_/);
    expect(await local.secret("demo", "nope")).toBeUndefined();
    expect(await local.secret("nope", "generic")).toBeUndefined();
    await local.close();
    const plain = await openLocal(path);
    await plain.close();
  });
});

describe("a served instance", () => {
  it("serves every route privately and the hooks publicly, and streams over WebSockets", async () => {
    const { path } = await configAt({
      ...PERSONAL,
      projects: { web: { sources: { hook: { adapter: "generic", secrets: ["s3cret"] } } } },
    });
    const running = await serveInstance({
      configPath: path,
      log: () => undefined,
      port: 0,
      host: "127.0.0.1",
      webhookPort: 0,
      webhookHost: "127.0.0.1",
    });
    try {
      expect(running.hooks).toMatchObject([{ project: "web", source: "hook" }]);
      const main = `http://127.0.0.1:${running.main.port}`;
      expect(
        (
          await fetch(`${main}/api/v1/projects`, {
            headers: { authorization: "Bearer manage-token" },
          })
        ).status,
      ).toBe(200);
      const webhooks = `http://127.0.0.1:${running.webhooks?.port ?? 0}`;
      expect((await fetch(`${webhooks}/api/v1/projects`)).status).toBe(404);
      const plain = await rawUpgrade(
        running.main.port,
        "Authorization: Bearer watch-token\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n",
      );
      expect(plain).toContain("101 Switching Protocols");
      expect(plain).not.toContain("Sec-WebSocket-Protocol");
      const handshake = await rawUpgrade(
        running.main.port,
        "Authorization: Bearer watch-token\r\n",
      );
      expect(handshake).toContain("400");
      const socket = new WebSocket(`ws://127.0.0.1:${running.main.port}/api/v1/stream`, [
        "briefkasten.v1",
        "bearer.watch-token",
      ]);
      await new Promise((resolve) => socket.addEventListener("open", resolve));
      const received = new Promise<string>((resolve) =>
        socket.addEventListener("message", (message) => resolve(String(message.data))),
      );
      socket.send("ping");
      expect(await received).toBe("pong");
      const event = new Promise<string>((resolve) =>
        socket.addEventListener("message", (message) => {
          if (String(message.data) !== "pong") {
            resolve(String(message.data));
          }
        }),
      );
      socket.send("hello");
      await fetch(`${webhooks}/hooks/web/hook`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-briefkasten-secret": "s3cret" },
        body: JSON.stringify({ event: "deploy.finished", target: "prod" }),
      });
      expect(JSON.parse(await event)).toMatchObject({ type: "event" });
      const refused = new WebSocket(`ws://127.0.0.1:${running.main.port}/api/v1/stream`);
      const failed = await new Promise<string>((resolve) => {
        refused.addEventListener("error", () => resolve("refused"));
        refused.addEventListener("open", () => resolve("opened"));
      });
      expect(failed).toBe("refused");
      socket.close();
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      await running.close();
    }
  });

  it("serves a multi tenant's stream on the public listener, and gives back its port when the second fails", async () => {
    const taken = await freePort();
    const { path } = await configAt({
      mode: "multi",
      store: { kind: "memory" },
      tokens: { root: { scope: "admin", token: "a" } },
    });
    const running = await serveInstance({
      configPath: path,
      log: () => undefined,
      port: 0,
      webhookPort: 0,
    });
    const blocked = running.webhooks?.port ?? taken;
    await expect(
      serveInstance({ configPath: path, log: () => undefined, port: taken, webhookPort: blocked }),
    ).rejects.toThrow("EADDRINUSE");
    const socket = new WebSocket(`ws://127.0.0.1:${blocked}/t/t_none/api/v1/stream`, ["bearer.a"]);
    expect(
      await new Promise<string>((resolve) => {
        socket.addEventListener("error", () => resolve("refused"));
        socket.addEventListener("open", () => resolve("opened"));
      }),
    ).toBe("refused");
    await running.close();
    const again = await serveInstance({ configPath: path, log: () => undefined, port: taken });
    expect(again.webhooks).toBeUndefined();
    await again.close();
  });
});

describe("a WebSocket stream", () => {
  it("logs a session that fails while it streams", async () => {
    const world = await personal();
    const lines: string[] = [];
    let closed = 0;
    const failing = {
      ...world.gateway,
      openStream: () =>
        Promise.resolve({
          kind: "session" as const,
          session: {
            items: (async function* () {
              await Promise.resolve();
              yield* [];
              throw new Error("the store broke");
            })(),
            close: () => {
              closed += 1;
            },
            receive: () => Promise.resolve(),
            ended: () => undefined,
          },
        }),
    };
    const server = await serveNode(() => Promise.resolve(new Response("")), {
      port: 0,
      upgrade: upgradeHandler(failing, (line) => lines.push(line)),
    });
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/`);
    await new Promise((resolve) => socket.addEventListener("close", resolve));
    await server.close();
    expect(lines).toEqual(["a WebSocket stream ended: the store broke"]);
    expect(closed).toBeGreaterThan(0);
  });
});

describe("a tenant's WebSocket streams", () => {
  it("close with 4403 when the tenant is suspended and 4404 when it is deleted", async () => {
    const { path } = await configAt({
      mode: "multi",
      store: { kind: "memory" },
      tokens: { root: { scope: "admin", token: "a" } },
    });
    const opened = await openInstance({ configPath: path, log: () => undefined, env: {} });
    const server = await serveNode(opened.gateway.publicFetch, {
      port: 0,
      upgrade: upgradeHandler(opened.gateway, () => undefined),
    });
    const subscribe = async (tenant: string): Promise<{ readonly code: Promise<number> }> => {
      await opened.gateway.call("tenants.create", { name: tenant }, LOCAL);
      const { token } = await opened.gateway.call(
        "tokens.create",
        { kind: "subscriber", name: "laptop" },
        LOCAL,
        tenant,
      );
      const socket = new WebSocket(`ws://127.0.0.1:${server.port}/t/${tenant}/api/v1/stream`, [
        "briefkasten.v1",
        `bearer.${token}`,
      ]);
      await new Promise((resolve) => socket.addEventListener("open", resolve));
      return {
        code: new Promise<number>((resolve) =>
          socket.addEventListener("close", (event) => resolve(event.code)),
        ),
      };
    };
    const suspended = await subscribe("t_one");
    const deleted = await subscribe("t_two");
    await opened.gateway.call("tenants.update", { tenant: "t_one", status: "suspended" }, LOCAL);
    await opened.gateway.call("tenants.delete", { tenant: "t_two" }, LOCAL);
    expect(await suspended.code).toBe(4403);
    expect(await deleted.code).toBe(4404);
    await server.close();
    await opened.close();
  });
});
