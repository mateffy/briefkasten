import { afterEach, describe, expect, it, vi } from "vitest";
import { API } from "./api";
import { DeviceFlowError, createApiClient, requestFor } from "./api-client";
import { BriefkastenError } from "./errors";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** A fake instance: keeps the requests and answers what it is given. */
function instance(answer: Response): {
  readonly requests: Request[];
  readonly fetch: (request: Request) => Promise<Response>;
} {
  const requests: Request[] = [];
  return {
    requests,
    fetch: (request) => {
      requests.push(request);
      return Promise.resolve(answer.clone());
    },
  };
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

describe("requestFor", () => {
  it("fills path parameters and puts the rest of a GET in the query", () => {
    const request = requestFor(
      API["events.list"],
      { project: "web", limit: 5, by: ["a", "b"], skipped: undefined },
      "https://h.example/",
      undefined,
    );
    expect(request.method).toBe("GET");
    expect(request.url).toBe("https://h.example/api/v1/events?project=web&limit=5&by=a%2Cb");
  });

  it("sends the rest of a POST as a JSON body", async () => {
    const request = requestFor(
      API["sources.create"],
      { project: "my web", name: "gh", adapter: "github" },
      "https://h.example",
      undefined,
    );
    expect(request.url).toBe("https://h.example/api/v1/projects/my%20web/sources");
    expect(request.headers.get("content-type")).toBe("application/json");
    expect(await request.json()).toEqual({ name: "gh", adapter: "github" });
  });

  it("names a tenant in the Briefkasten-Tenant header, only for tenant operations", () => {
    const scoped = requestFor(API["projects.list"], {}, "https://h", "t_acme");
    expect(scoped.url).toBe("https://h/api/v1/projects");
    expect(scoped.headers.get("briefkasten-tenant")).toBe("t_acme");
    const posted = requestFor(API["projects.create"], { name: "web" }, "https://h", "t_acme");
    expect(posted.headers.get("briefkasten-tenant")).toBe("t_acme");
    expect(posted.headers.get("content-type")).toBe("application/json");
    const admin = requestFor(API["tenants.list"], {}, "https://h", "t_acme");
    expect(admin.url).toBe("https://h/api/v1/tenants");
    expect(admin.headers.get("briefkasten-tenant")).toBeNull();
  });
});

describe("createApiClient", () => {
  it("parses the input, sends the token and parses the answer", async () => {
    const fake = instance(json(200, { instance: "self-hosted", methods: ["token"] }));
    const client = createApiClient({
      url: "https://h",
      token: () => Promise.resolve("bk_1"),
      fetch: fake.fetch,
    });
    expect(await client.call("auth.methods", {})).toEqual({
      instance: "self-hosted",
      methods: ["token"],
    });
    expect(fake.requests[0]?.headers.get("authorization")).toBe("Bearer bk_1");
  });

  it("sends no token when it has none", async () => {
    const fake = instance(json(200, { instance: "self-hosted", methods: [] }));
    await createApiClient({ url: "https://h", fetch: fake.fetch }).call("auth.methods", {});
    await createApiClient({
      url: "https://h",
      token: () => Promise.resolve(undefined),
      fetch: fake.fetch,
    }).call("auth.methods", {});
    expect(fake.requests.map((request) => request.headers.get("authorization"))).toEqual([
      null,
      null,
    ]);
  });

  it("refuses an invalid input before sending it", async () => {
    const fake = instance(json(200, {}));
    const client = createApiClient({ url: "https://h", fetch: fake.fetch });
    const error = await failure(client.call("projects.create", { name: "Not A Name" }));
    expect(error).toBeInstanceOf(BriefkastenError);
    expect(fake.requests).toHaveLength(0);
  });

  it("turns a refusal into an BriefkastenError", async () => {
    const fake = instance(json(409, { error: { code: "read_only", message: "a TS config" } }));
    const client = createApiClient({ url: "https://h", fetch: fake.fetch });
    const error = await failure(client.call("projects.create", { name: "web" }));
    expect(error).toBeInstanceOf(BriefkastenError);
    expect(error instanceof BriefkastenError && error.code).toBe("read_only");
  });

  it("turns a refusal without a JSON body into an BriefkastenError of its status", async () => {
    const fake = instance(new Response("oops", { status: 404 }));
    const client = createApiClient({ url: "https://h", fetch: fake.fetch });
    const error = await failure(client.call("projects.list", {}));
    expect(error instanceof BriefkastenError && error.code).toBe("not_found");
  });

  it("turns an RFC 8628 error into a DeviceFlowError", async () => {
    const fake = instance(json(400, { error: "authorization_pending" }));
    const client = createApiClient({ url: "https://h", fetch: fake.fetch });
    const error = await failure(
      client.call("auth.token", {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code: "d",
      }),
    );
    expect(error).toBeInstanceOf(DeviceFlowError);
    expect(error instanceof DeviceFlowError && error.code).toBe("authorization_pending");
    expect(error instanceof DeviceFlowError && error.name).toBe("DeviceFlowError");
  });

  it("refuses an answer of the wrong shape", async () => {
    const fake = instance(json(200, { nope: true }));
    const client = createApiClient({ url: "https://h", fetch: fake.fetch });
    const error = await failure(client.call("whoami", {}));
    expect(error instanceof BriefkastenError && error.message).toMatch(
      /whoami: the instance answered/,
    );
  });
});

describe("createApiClient without a fetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("uses the platform's fetch", async () => {
    const fake = instance(json(200, { instance: "self-hosted", methods: [] }));
    vi.stubGlobal("fetch", fake.fetch);
    await createApiClient({ url: "https://h" }).call("auth.methods", {});
    expect(fake.requests).toHaveLength(1);
  });
});
