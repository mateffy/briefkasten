import { sha256Hex } from "briefkasten";
import { describe, expect, it } from "vitest";
import { Directory, directoryClient } from "./directory";
import { fakeEnv, fakeNamespace, fakeState } from "./test/fakes";
import type { Env, ObjectStub } from "./runtime";
import { INSTANCE, OBJECT_HEADER } from "./tenant";
import { createWorker } from "./worker";

const ADMIN = "admin-token";

interface Seen {
  readonly object: string;
  readonly method: string;
  readonly url: string;
  readonly header: string | null;
  readonly body: string;
}

function setup(
  answer: (object: string, request: Request) => Response | Promise<Response> = () =>
    Response.json({ ok: true }),
): {
  readonly env: Env;
  readonly seen: Seen[];
} {
  const seen: Seen[] = [];
  const tenants = fakeNamespace(
    (object): ObjectStub => ({
      fetch: async (request) => {
        seen.push({
          object,
          method: request.method,
          url: request.url,
          header: request.headers.get(OBJECT_HEADER),
          body: await request.clone().text(),
        });
        return answer(object, request);
      },
    }),
  );
  const env = fakeEnv({
    TENANTS: tenants,
    DIRECTORY: fakeNamespace(() => new Directory(fakeState())),
    ADMIN_TOKEN: ADMIN,
    MAX_BODY_BYTES: "16",
  });
  return { env, seen };
}

const worker = createWorker();
const admin = { authorization: `Bearer ${ADMIN}` };

describe("the Worker", () => {
  it("answers its health itself", async () => {
    const { env, seen } = setup();
    expect(
      await (await worker.fetch(new Request("https://inbox.example/health"), env)).json(),
    ).toEqual({ ok: true });
    expect(
      await (
        await worker.fetch(new Request("https://inbox.example/health/"), {
          ...env,
          VERSION: "1.0.0",
        })
      ).json(),
    ).toEqual({
      ok: true,
      version: "1.0.0",
    });
    expect(seen).toEqual([]);
  });

  it("sends a hook to its tenant's object, body and all", async () => {
    const { env, seen } = setup();
    const response = await worker.fetch(
      new Request("https://inbox.example/t/acme/hooks/acme-shop/github", {
        method: "POST",
        body: "{}",
      }),
      env,
    );
    expect(response.status).toBe(200);
    expect(seen).toEqual([
      {
        object: "acme",
        method: "POST",
        url: "https://inbox.example/t/acme/hooks/acme-shop/github",
        header: "acme",
        body: "{}",
      },
    ]);
    // Every tenant's object, and the directory, is made and kept in the EU.
    expect(env.TENANTS).toMatchObject({ reached: ["eu"] });
  });

  it("refuses a hook that is not a POST, names no valid tenant, or is too large", async () => {
    const { env, seen } = setup();
    expect(
      (await worker.fetch(new Request("https://inbox.example/t/acme/hooks/p/s"), env)).status,
    ).toBe(404);
    expect(
      (
        await worker.fetch(
          new Request("https://inbox.example/t/Not_A_Name/hooks/p/s", { method: "POST" }),
          env,
        )
      ).status,
    ).toBe(404);
    const declared = await worker.fetch(
      new Request("https://inbox.example/t/acme/hooks/p/s", {
        method: "POST",
        body: "x",
        headers: { "content-length": "100" },
      }),
      env,
    );
    expect(declared.status).toBe(413);
    const streamed = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
        controller.enqueue(new Uint8Array(10));
        controller.close();
      },
    });
    const chunked = await worker.fetch(
      new Request("https://inbox.example/t/acme/hooks/p/s", {
        method: "POST",
        body: streamed,
        duplex: "half",
      }),
      env,
    );
    expect(chunked.status).toBe(413);
    expect(await chunked.json()).toEqual({
      error: { code: "payload_too_large", message: "the body is larger than 16 bytes" },
    });
    expect(seen).toEqual([]);
  });

  it("forwards a hook without a body, and passes on a failure to read one", async () => {
    const { env, seen } = setup();
    await worker.fetch(
      new Request("https://inbox.example/t/acme/hooks/p/s", { method: "POST" }),
      env,
    );
    expect(seen[0]?.body).toBe("");
    const broken = new ReadableStream<Uint8Array>({
      pull() {
        throw new Error("the connection dropped");
      },
    });
    await expect(
      worker.fetch(
        new Request("https://inbox.example/t/acme/hooks/p/s", {
          method: "POST",
          body: broken,
          duplex: "half",
        }),
        env,
      ),
    ).rejects.toThrow("the connection dropped");
  });

  it("holds back a tenant over the Worker's rate", async () => {
    const { env, seen } = setup();
    const keys: string[] = [];
    const limit = ({ key }: { readonly key: string }): Promise<{ success: boolean }> => {
      keys.push(key);
      return Promise.resolve({ success: false });
    };
    const limited = { ...env, HOOK_LIMITER: { limit } };
    const response = await worker.fetch(
      new Request("https://inbox.example/t/acme/hooks/p/s", { method: "POST", body: "{}" }),
      limited,
    );
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("60");
    expect(keys).toEqual(["tenant:acme"]);
    const allowed = { ...env, HOOK_LIMITER: { limit: () => Promise.resolve({ success: true }) } };
    expect(
      (
        await worker.fetch(
          new Request("https://inbox.example/t/acme/hooks/p/s", { method: "POST", body: "{}" }),
          allowed,
        )
      ).status,
    ).toBe(200);
    expect(seen).toHaveLength(1);
  });

  it("sends a tenant's stream URL to its object", async () => {
    const { env, seen } = setup();
    await worker.fetch(new Request("https://inbox.example/t/acme/api/v1/stream?since=e1"), env);
    await worker.fetch(new Request("https://inbox.example/t/t_3k0xbc77rdvz/api/v1/stream"), env);
    expect(seen[0]).toMatchObject({
      object: "acme",
      url: "https://inbox.example/t/acme/api/v1/stream?since=e1",
    });
  });

  it("sends an SSE client's receipts to its tenant's object, body and all", async () => {
    const { env, seen } = setup();
    await worker.fetch(
      new Request("https://inbox.example/t/acme/api/v1/stream/receipts", {
        method: "POST",
        body: '{"instance":"a"}',
      }),
      env,
    );
    expect(seen.at(-1)).toMatchObject({
      object: "acme",
      url: "https://inbox.example/t/acme/api/v1/stream/receipts",
    });
  });

  it("sends an admin's call to the tenant its path or Briefkasten-Tenant names", async () => {
    const { env, seen } = setup();
    await worker.fetch(
      new Request("https://inbox.example/api/v1/tenants/acme/config", {
        method: "PUT",
        headers: admin,
        body: "{}",
      }),
      env,
    );
    await worker.fetch(
      new Request("https://inbox.example/api/v1/events", {
        headers: { ...admin, "briefkasten-tenant": "globex" },
      }),
      env,
    );
    expect(seen.map((each) => [each.object, each.body])).toEqual([
      ["acme", "{}"],
      ["globex", ""],
    ]);
    expect(
      (
        await worker.fetch(
          new Request("https://inbox.example/api/v1/events", {
            headers: { "briefkasten-tenant": "Bad Name" },
          }),
          env,
        )
      ).status,
    ).toBe(404);
  });

  it("sends an admin's create to the tenant it creates, or to the instance when the body names none", async () => {
    const { env, seen } = setup();
    for (const body of [
      JSON.stringify({ name: "acme" }),
      JSON.stringify({ plan: "free" }),
      "not json",
    ]) {
      await worker.fetch(
        new Request("https://inbox.example/api/v1/tenants", {
          method: "POST",
          headers: admin,
          body,
        }),
        env,
      );
    }
    expect(seen.map((each) => each.object)).toEqual(["acme", INSTANCE, INSTANCE]);
  });

  it("sends a tenant token's call to its tenant, asking the directory once a minute", async () => {
    const { env, seen } = setup();
    let now = 0;
    const timed = createWorker({ now: () => now });
    await directoryClient(env).register("acme", {
      status: "active",
      tokens: [await sha256Hex("bk_sub_x")],
    });
    const call = (): Promise<Response> =>
      timed.fetch(
        new Request("https://inbox.example/api/v1/stream", {
          headers: { "sec-websocket-protocol": "briefkasten.v1, bearer.bk_sub_x" },
        }),
        env,
      );
    await call();
    await directoryClient(env).forget("acme");
    await call();
    now = 61_000;
    await call();
    await timed.fetch(new Request("https://inbox.example/api/v1/auth/methods"), env);
    await timed.fetch(new Request("https://inbox.example/device"), env);
    await timed.fetch(new Request("https://inbox.example/"), env);
    expect(seen.map((each) => each.object)).toEqual([
      "acme",
      "acme",
      INSTANCE,
      INSTANCE,
      INSTANCE,
      INSTANCE,
    ]);
  });

  it("lists the tenants and their usage across their objects, for the admin only", async () => {
    const { env, seen } = setup((object, request) => {
      const url = new URL(request.url);
      if (object === "gone") {
        return new Response("", { status: 404 });
      }
      if (url.pathname.endsWith("/usage")) {
        return Response.json({
          from: "f",
          to: "t",
          by: ["day"],
          rows: [{ tenant: object, events: 1 }],
        });
      }
      return Response.json({ tenants: [{ name: object }] });
    });
    const directory = directoryClient(env);
    for (const name of ["acme", "globex", "gone"]) {
      await directory.register(name, { status: "active", tokens: [] });
    }
    const usage = await worker.fetch(
      new Request("https://inbox.example/api/v1/tenants/usage?by=day", { headers: admin }),
      env,
    );
    expect(await usage.json()).toEqual({
      from: "f",
      to: "t",
      by: ["day"],
      rows: [
        { tenant: "acme", events: 1 },
        { tenant: "globex", events: 1 },
      ],
    });
    expect(seen.filter((each) => each.object === "acme").map((each) => each.url)).toEqual([
      "https://inbox.example/api/v1/tenants/usage?by=day&tenant=acme",
    ]);
    const one = await worker.fetch(
      new Request("https://inbox.example/api/v1/tenants/usage?tenant=globex", { headers: admin }),
      env,
    );
    expect(await one.json()).toMatchObject({ rows: [{ tenant: "globex", events: 1 }] });
    const list = await worker.fetch(
      new Request("https://inbox.example/api/v1/tenants", { headers: admin }),
      env,
    );
    expect(await list.json()).toEqual({ tenants: [{ name: "acme" }, { name: "globex" }] });
  });

  it("asks the instance when there are no tenants, and fails when a tenant's object does", async () => {
    const { env, seen } = setup((object) =>
      object === "acme" ? new Response("", { status: 500 }) : Response.json({ tenants: [] }),
    );
    await worker.fetch(
      new Request("https://inbox.example/api/v1/tenants", { headers: admin }),
      env,
    );
    expect(seen.map((each) => each.object)).toEqual([INSTANCE]);
    await directoryClient(env).register("acme", { status: "active", tokens: [] });
    const failed = await worker.fetch(
      new Request("https://inbox.example/api/v1/tenants", { headers: admin }),
      env,
    );
    expect(failed.status).toBe(502);
  });

  it("refuses the calls across tenants without the admin token", async () => {
    const { env } = setup();
    expect(
      (await worker.fetch(new Request("https://inbox.example/api/v1/tenants"), env)).status,
    ).toBe(401);
    expect(
      (
        await worker.fetch(
          new Request("https://inbox.example/api/v1/tenants", {
            headers: { authorization: "Bearer nope" },
          }),
          env,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await worker.fetch(
          new Request("https://inbox.example/api/v1/tenants", { headers: admin }),
          { ...env, ADMIN_TOKEN: "" },
        )
      ).status,
    ).toBe(401);
  });
});
