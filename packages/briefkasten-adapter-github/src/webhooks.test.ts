import { messageOf, recordOf } from "briefkasten";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { registeredWebhookEvents, registerWebhooks, type RegisterWebhooksInput } from "./webhooks";

const SECRET = "whsec";
const TOKEN = "ghp_token";
const TABLE: Record<string, unknown> = {
  ping: {},
  push: {},
  pull_request: {},
  issues: {},
  workflow_run: {},
};

// ──────────────────────────────────────────────────────────────
// Stub GitHub REST API
// ──────────────────────────────────────────────────────────────

interface StubRequest {
  readonly method: string;
  readonly path: string;
  readonly body: string;
}

interface HooksStub {
  readonly base: string;
  readonly requests: StubRequest[];
  close(): Promise<void>;
}

async function readBody(message: IncomingMessage): Promise<string> {
  const parts: string[] = [];
  for await (const chunk of message) {
    parts.push(String(chunk));
  }
  return parts.join("");
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

async function hooksStub(
  hooks: Array<Record<string, unknown>> = [],
  options: { readonly failStatus?: number } = {},
): Promise<HooksStub> {
  const requests: StubRequest[] = [];
  const server = createServer(async (message, response) => {
    const body = await readBody(message);
    requests.push({ method: message.method ?? "", path: message.url ?? "", body });
    if (options.failStatus !== undefined) {
      json(response, options.failStatus, { message: "oops" });
      return;
    }
    if (message.method === "GET") {
      json(response, 200, hooks);
      return;
    }
    if (message.method === "POST") {
      const parsed = body.length > 0 ? JSON.parse(body) : {};
      const created = { id: hooks.length + 1, ...parsed };
      hooks.push(created);
      json(response, 201, created);
      return;
    }
    if (message.method === "PATCH") {
      json(response, 200, { id: 1, ...(body.length > 0 ? JSON.parse(body) : {}) });
      return;
    }
    json(response, 404, { message: "method not supported" });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : undefined;
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

/** A GitHub API that answers its requests, in order, with these statuses and raw bodies. */
async function scriptedStub(
  replies: readonly { readonly status: number; readonly body: string }[],
): Promise<HooksStub> {
  const requests: StubRequest[] = [];
  const server = createServer(async (message, response) => {
    const body = await readBody(message);
    const reply = replies[requests.length] ?? { status: 404, body: "" };
    requests.push({ method: message.method ?? "", path: message.url ?? "", body });
    response.writeHead(reply.status);
    response.end(reply.body);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : undefined;
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function input(
  apiUrl: string,
  overrides: Partial<RegisterWebhooksInput> = {},
): RegisterWebhooksInput {
  return {
    tokenFor: () => Promise.resolve(TOKEN),
    webhookSecret: SECRET,
    eventsTable: TABLE,
    apiUrl,
    ...overrides,
  };
}

// ──────────────────────────────────────────────────────────────
// Tests
// ──────────────────────────────────────────────────────────────

describe("registeredWebhookEvents", () => {
  it("lists the event table minus ping, sorted", () => {
    expect(registeredWebhookEvents(TABLE)).toEqual([
      "issues",
      "pull_request",
      "push",
      "workflow_run",
    ]);
  });
});

describe("registerWebhooks", () => {
  const CONTEXT = { hookUrl: "https://bk.example.com/hooks/github" };

  it("creates a missing webhook for each configured repo", async () => {
    const stub = await hooksStub();
    try {
      await registerWebhooks(input(stub.base, { repos: ["octo/app"] }), CONTEXT);
      const post = stub.requests.find((entry) => entry.method === "POST");
      expect(post).not.toBeUndefined();
      expect(post?.path).toBe("/repos/octo/app/hooks");
      const payload: Record<string, unknown> = JSON.parse(post?.body ?? "{}");
      expect(payload["name"]).toBe("web");
      expect(payload["active"]).toBe(true);
      expect(JSON.stringify(payload["events"])).toBe(
        JSON.stringify(["issues", "pull_request", "push", "workflow_run"]),
      );
      const config = recordOf(payload["config"]);
      expect(config["url"]).toBe("https://bk.example.com/hooks/github");
      expect(config["content_type"]).toBe("json");
      expect(config["secret"]).toBe(SECRET);
      expect(stub.requests.filter((entry) => entry.method !== "GET")).toHaveLength(1);
    } finally {
      await stub.close();
    }
  });

  it("does not duplicate an existing webhook with the same url", async () => {
    const stub = await hooksStub([
      {
        id: 7,
        name: "web",
        active: true,
        events: ["issues", "pull_request", "push", "workflow_run"],
        config: { url: "https://bk.example.com/hooks/github" },
      },
    ]);
    try {
      await registerWebhooks(input(stub.base, { repos: ["octo/app"] }), CONTEXT);
      expect(stub.requests.filter((entry) => entry.method !== "GET")).toHaveLength(0);
    } finally {
      await stub.close();
    }
  });

  it("repairs an existing hook whose events differ", async () => {
    const stub = await hooksStub([
      {
        id: 7,
        name: "web",
        active: true,
        events: ["push"],
        config: { url: "https://bk.example.com/hooks/github" },
      },
    ]);
    try {
      await registerWebhooks(input(stub.base, { repos: ["octo/app"] }), CONTEXT);
      const patch = stub.requests.find((entry) => entry.method === "PATCH");
      expect(patch?.path).toBe("/repos/octo/app/hooks/7");
      expect(JSON.stringify(JSON.parse(patch?.body ?? "{}")["events"])).toBe(
        JSON.stringify(["issues", "pull_request", "push", "workflow_run"]),
      );
    } finally {
      await stub.close();
    }
  });

  it("creates our hook even when a foreign hook exists", async () => {
    const stub = await hooksStub([
      {
        id: 9,
        name: "web",
        active: true,
        events: ["*"],
        config: { url: "https://elsewhere.example.com/hook" },
      },
    ]);
    try {
      await registerWebhooks(input(stub.base, { repos: ["octo/app"] }), CONTEXT);
      expect(stub.requests.filter((entry) => entry.method === "POST")).toHaveLength(1);
    } finally {
      await stub.close();
    }
  });

  it('never downgrades an existing "*" subscription', async () => {
    const stub = await hooksStub([
      {
        id: 9,
        name: "web",
        active: true,
        events: ["*"],
        config: { url: "https://bk.example.com/hooks/github" },
      },
    ]);
    try {
      await registerWebhooks(input(stub.base, { repos: ["octo/app"] }), CONTEXT);
      expect(stub.requests.filter((entry) => entry.method !== "GET")).toHaveLength(0);
    } finally {
      await stub.close();
    }
  });

  it("honors webhookEvents overrides", async () => {
    const stub = await hooksStub();
    try {
      await registerWebhooks(
        input(stub.base, { repos: ["octo/app"], webhookEvents: ["push"] }),
        CONTEXT,
      );
      const post = stub.requests.find((entry) => entry.method === "POST");
      expect(JSON.stringify(JSON.parse(post?.body ?? "{}")["events"])).toBe(
        JSON.stringify(["push"]),
      );
    } finally {
      await stub.close();
    }
  });

  it("makes no calls when no repos are configured", async () => {
    const stub = await hooksStub();
    try {
      await registerWebhooks(input(stub.base), CONTEXT);
      expect(stub.requests).toHaveLength(0);
    } finally {
      await stub.close();
    }
  });

  it("throws a helpful error when publicUrl is not configured", async () => {
    let failed = "";
    try {
      await registerWebhooks(input("http://x", { repos: ["octo/app"] }), {});
    } catch (error) {
      failed = messageOf(error);
    }
    expect(failed).toContain("registerWebhooks needs server.publicUrl");
    failed = "";
    try {
      await registerWebhooks(input("http://x", { repos: ["octo/app"] }), { hookUrl: "" });
    } catch (error) {
      failed = messageOf(error);
    }
    expect(failed).toContain("registerWebhooks needs server.publicUrl");
  });

  it("surfaces GitHub API errors", async () => {
    const stub = await hooksStub([], { failStatus: 403 });
    try {
      let failed = "";
      try {
        await registerWebhooks(input(stub.base, { repos: ["octo/app"] }), CONTEXT);
      } catch (error) {
        failed = messageOf(error);
      }
      expect(failed).toContain("GET /repos/octo/app/hooks");
      expect(failed).toContain("403");
    } finally {
      await stub.close();
    }
  });

  it("repairs an inactive hook, and leaves a hook to repair alone when it has no id", async () => {
    const url = CONTEXT.hookUrl;
    const stub = await scriptedStub([
      { status: 200, body: JSON.stringify([{ id: 7, active: false, config: { url } }]) },
      { status: 204, body: "" },
      { status: 200, body: JSON.stringify([{ active: true, events: "push", config: { url } }]) },
    ]);
    try {
      await registerWebhooks(input(stub.base, { repos: ["octo/app", "octo/other"] }), CONTEXT);
      expect(stub.requests.map((each) => `${each.method} ${each.path}`)).toEqual([
        "GET /repos/octo/app/hooks",
        "PATCH /repos/octo/app/hooks/7",
        "GET /repos/octo/other/hooks",
      ]);
    } finally {
      await stub.close();
    }
  });

  it("takes an answer that is no list as no hooks, and a created hook's answer that is not JSON", async () => {
    const stub = await scriptedStub([
      { status: 200, body: "{}" },
      { status: 201, body: "created" },
    ]);
    try {
      await registerWebhooks(input(stub.base, { repos: ["octo/app"] }), CONTEXT);
      expect(stub.requests.map((each) => each.method)).toEqual(["GET", "POST"]);
    } finally {
      await stub.close();
    }
  });

  it("names the status of an error that has no message", async () => {
    const stub = await scriptedStub([{ status: 500, body: "" }]);
    try {
      await expect(
        registerWebhooks(input(stub.base, { repos: ["octo/app"] }), CONTEXT),
      ).rejects.toThrow("GET /repos/octo/app/hooks: HTTP 500 (500)");
    } finally {
      await stub.close();
    }
  });

  it("needs no API URL when it has no repositories", async () => {
    await expect(
      registerWebhooks(
        { tokenFor: () => Promise.resolve(TOKEN), webhookSecret: SECRET, eventsTable: TABLE },
        CONTEXT,
      ),
    ).resolves.toBeUndefined();
  });
});
