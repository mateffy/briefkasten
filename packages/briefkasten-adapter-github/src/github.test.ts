import { describe, expect, it } from "vitest";
import { actionsFor, adapter, github, githubOptionsSchema, tokenSourceFor } from "./github";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { AdapterBinding, EventsTable, StartContext, WebhookResult } from "briefkasten";

function sign(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

const SECRET = "whsec";
const TOKEN = "ghp_token";

const APP_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs1", format: "pem" })
  .toString();

interface AppApiStub {
  readonly base: string;
  readonly requests: Array<{
    readonly method: string;
    readonly path: string;
    readonly authorization: string;
  }>;
  close(): Promise<void>;
}

/** A minimal GitHub API that answers installation lookups and token mints. */
async function appApiStub(): Promise<AppApiStub> {
  const requests: AppApiStub["requests"] = [];
  const server = createServer((message, response) => {
    const chunks: string[] = [];
    message.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
    message.on("end", () => {
      requests.push({
        method: message.method ?? "",
        path: message.url ?? "",
        authorization: message.headers.authorization ?? "",
      });
      const status = message.method === "GET" ? 200 : 201;
      const body =
        message.method === "GET"
          ? { id: 99 }
          : { token: "ghs_action", expires_at: new Date(Date.now() + 3_600_000).toISOString() };
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

interface TestInstance {
  handleWebhook(request: Request): Promise<WebhookResult>;
  start(context: StartContext): Promise<void>;
}

function instanceFor(binding: AdapterBinding<"github", EventsTable>): TestInstance {
  const instance = binding.definition.create(githubOptionsSchema.parse(binding.options), {
    tenant: "default",
    project: "default",
    source: "github",
    secrets: binding.secrets.map((each) => each.value),
  });
  return {
    handleWebhook: (incoming) => instance.handleWebhook(incoming, { rest: "" }),
    start: async (context) => {
      await instance.start?.(context);
    },
  };
}

function pushPayload(): Record<string, unknown> {
  return {
    ref: "refs/heads/main",
    before: "0".repeat(40),
    after: "a".repeat(40),
    created: false,
    deleted: false,
    forced: false,
    pusher: { name: "alice", email: "alice@example.com" },
    repository: {
      id: 1,
      full_name: "octo/app",
      html_url: "https://github.com/octo/app",
      default_branch: "main",
    },
    commits: [],
    // GitHub's sender is a user; the pusher is a name and an email.
    sender: { login: "alice", html_url: "https://github.com/alice", type: "User" },
  };
}

function request(body: Record<string, unknown>, headers: Record<string, string> = {}): Request {
  const raw = JSON.stringify(body);
  return new Request("http://x/webhooks/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-github-event": "push",
      "x-hub-signature-256": sign(SECRET, raw),
      ...headers,
    },
    body: raw,
  });
}

// ──────────────────────────────────────────────────────────────
// Stub GitHub REST API for the declarative webhook registration tests
describe("github adapter", () => {
  it("verifies the signature and publishes a push event", async () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    const result = await instanceFor(binding).handleWebhook(request(pushPayload()));
    expect(result.response.status).toBe(202);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.event).toBe("push");
    expect(result.events[0]?.target).toBe("octo/app:refs/heads/main");
  });

  it("receives webhooks without auth, which only the actions and webhook registration need", async () => {
    const binding = github({ secrets: [SECRET] });
    const result = await instanceFor(binding).handleWebhook(request(pushPayload()));
    expect(result.response.status).toBe(202);
    await expect(tokenSourceFor(undefined)("octo/app")).rejects.toThrow(
      "this GitHub source has no auth",
    );
    expect(githubOptionsSchema.safeParse({ repos: ["acme/shop"] }).success).toBe(true);
    expect(
      githubOptionsSchema.safeParse({ registerWebhooks: true }).error?.issues[0]?.message,
    ).toBe("registerWebhooks needs auth: a token or a GitHub App to create the webhooks with");
  });

  it("rejects a missing or wrong signature", async () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    const unsigned = request(pushPayload(), { "x-hub-signature-256": "sha256=deadbeef" });
    const result = await instanceFor(binding).handleWebhook(unsigned);
    expect(result.response.status).toBe(401);
    expect(result.events).toHaveLength(0);
  });

  it("acks unknown events without publishing", async () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    const result = await instanceFor(binding).handleWebhook(
      request({}, { "x-github-event": "star" }),
    );
    expect(result.response.status).toBe(200);
    expect(result.events).toHaveLength(0);
  });

  it("publishes a ping under its repository, and acks a delivery that names no event", async () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    const ping = await instanceFor(binding).handleWebhook(
      request(
        {
          zen: "Design for failure.",
          hook_id: 1,
          repository: { id: 1, full_name: "octo/app", html_url: "u", default_branch: "main" },
        },
        { "x-github-event": "ping" },
      ),
    );
    expect(ping.response.status).toBe(202);
    expect(ping.events.map((each) => [each.event, each.target])).toEqual([
      ["ping", "octo/app:ping"],
    ]);
    const raw = JSON.stringify(pushPayload());
    const unnamed = await instanceFor(binding).handleWebhook(
      new Request("http://x/webhooks/github", {
        method: "POST",
        headers: { "content-type": "application/json", "x-hub-signature-256": sign(SECRET, raw) },
        body: raw,
      }),
    );
    expect(unnamed.response.status).toBe(200);
    expect(unnamed.events).toEqual([]);
  });

  it("drops events for repos outside the allowlist", async () => {
    const binding = github({
      secrets: [SECRET],
      auth: { kind: "token", token: TOKEN },
      repos: ["other/repo"],
    });
    const result = await instanceFor(binding).handleWebhook(request(pushPayload()));
    expect(result.response.status).toBe(200);
    expect(result.events).toHaveLength(0);
  });

  it("builds pull_request targets with the issue number", async () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    const payload: Record<string, unknown> = {
      action: "opened",
      number: 12,
      repository: { id: 1, full_name: "octo/app", html_url: "u", default_branch: "main" },
      pull_request: {
        html_url: "https://github.com/octo/app/pull/12",
        title: "T",
        state: "open",
        number: 12,
        base: { ref: "main" },
        head: { ref: "feature" },
      },
    };
    const result = await instanceFor(binding).handleWebhook(
      request(payload, { "x-github-event": "pull_request" }),
    );
    expect(result.response.status).toBe(202);
    expect(result.events[0]?.target).toBe("octo/app:pull:12");
  });

  it("keeps what a pull request's event carries of it: its update, labels and reviews asked", async () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    const pull = {
      html_url: "https://github.com/octo/app/pull/12",
      title: "T",
      state: "closed",
      merged: true,
      number: 12,
      updated_at: "2026-11-30T10:00:00Z",
      comments: 3,
      labels: [{ name: "bug", color: "d73a4a" }],
      requested_reviewers: [{ login: "bob" }],
      requested_teams: [{ slug: "core" }],
      base: { ref: "main" },
      head: { ref: "feature", sha: "c".repeat(40) },
    };
    const result = await instanceFor(binding).handleWebhook(
      request(
        {
          action: "closed",
          number: 12,
          repository: { id: 1, full_name: "octo/app", html_url: "u", default_branch: "main" },
          pull_request: pull,
        },
        { "x-github-event": "pull_request" },
      ),
    );
    expect(result.events[0]?.body["pull_request"]).toEqual(pull);
    const review = await instanceFor(binding).handleWebhook(
      request(
        {
          action: "submitted",
          pull_request: pull,
          review: { state: "approved", user: { login: "bob" } },
          repository: { id: 1, full_name: "octo/app", html_url: "u", default_branch: "main" },
        },
        { "x-github-event": "pull_request_review" },
      ),
    );
    expect(review.events[0]?.body["review"]).toEqual({ state: "approved", user: { login: "bob" } });
  });

  it("builds issues targets from issue.number (not top-level)", async () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    const payload: Record<string, unknown> = {
      action: "opened",
      repository: {
        id: 1,
        full_name: "octo/app",
        html_url: "u",
        default_branch: "main",
      },
      issue: {
        html_url: "https://github.com/octo/app/issues/42",
        title: "Bug",
        state: "open",
        number: 42,
      },
    };
    const result = await instanceFor(binding).handleWebhook(
      request(payload, { "x-github-event": "issues" }),
    );
    expect(result.response.status).toBe(202);
    expect(result.events[0]?.target).toBe("octo/app:issue:42");
  });

  it("accepts payloads where GitHub sends explicit nulls", async () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    const payload: Record<string, unknown> = {
      action: "opened",
      repository: {
        id: 1,
        full_name: "octo/app",
        html_url: "u",
        default_branch: "main",
        description: null,
      },
      issue: {
        html_url: "https://github.com/octo/app/issues/31",
        title: "no body at all",
        body: null,
        state: "open",
        number: 31,
        user: null,
      },
      label: null,
      sender: null,
    };
    const result = await instanceFor(binding).handleWebhook(
      request(payload, { "x-github-event": "issues" }),
    );
    expect(result.response.status).toBe(202);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.target).toBe("octo/app:issue:31");
  });

  it("accepts a push with no head commit and a running workflow", async () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    const push: Record<string, unknown> = {
      ref: "refs/heads/gone",
      before: "a".repeat(40),
      after: "0".repeat(40),
      deleted: true,
      pusher: null,
      repository: {
        id: 1,
        full_name: "octo/app",
        html_url: "u",
        default_branch: "main",
      },
      commits: [],
      head_commit: null,
      sender: null,
    };
    const pushed = await instanceFor(binding).handleWebhook(request(push));
    expect(pushed.response.status).toBe(202);

    const workflowRun = {
      id: 5,
      name: "ci",
      head_branch: "main",
      head_sha: "b".repeat(40),
      status: "queued",
      conclusion: null,
      html_url: "u",
      run_number: 1,
      event: "push",
    };
    const run: Record<string, unknown> = {
      action: "requested",
      repository: {
        id: 1,
        full_name: "octo/app",
        html_url: "u",
        default_branch: "main",
      },
      workflow_run: workflowRun,
      sender: null,
    };
    const requested = await instanceFor(binding).handleWebhook(
      request(run, { "x-github-event": "workflow_run" }),
    );
    expect(requested.response.status).toBe(202);
    expect(requested.events[0]?.target).toBe("octo/app:run:5");
    // A run keeps the pull requests it names, and GitHub may send it without a name.
    const named = await instanceFor(binding).handleWebhook(
      request(
        {
          ...run,
          workflow_run: {
            ...workflowRun,
            name: null,
            pull_requests: [{ number: 12 }],
          },
        },
        { "x-github-event": "workflow_run" },
      ),
    );
    expect(named.events[0]?.body["workflow_run"]).toMatchObject({
      pull_requests: [{ number: 12 }],
    });
  });

  it("publishes issue comments under the issue address", async () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    const payload: Record<string, unknown> = {
      action: "created",
      issue: {
        html_url: "https://github.com/octo/app/issues/42",
        title: "Bug",
        state: "open",
        number: 42,
      },
      comment: {
        id: 9,
        body: "please also handle retries",
        html_url: "u",
        user: { login: "alice" },
      },
      repository: { id: 1, full_name: "octo/app", html_url: "u", default_branch: "main" },
      sender: { login: "alice" },
    };
    const result = await instanceFor(binding).handleWebhook(
      request(payload, { "x-github-event": "issue_comment" }),
    );
    expect(result.response.status).toBe(202);
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.target).toBe("octo/app:issue:42");
    // A comment on a pull request's conversation is the pull request's.
    const onPull = await instanceFor(binding).handleWebhook(
      request(
        {
          ...payload,
          issue: {
            html_url: "https://github.com/octo/app/pull/43",
            title: "Fix",
            state: "open",
            number: 43,
            pull_request: { html_url: "https://github.com/octo/app/pull/43" },
          },
        },
        { "x-github-event": "issue_comment" },
      ),
    );
    expect(onPull.events[0]?.target).toBe("octo/app:pull:43");
  });

  it("publishes review comments and reviews under the pull address", async () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    const pull = {
      html_url: "https://github.com/octo/app/pull/12",
      title: "T",
      state: "open",
      number: 12,
      base: { ref: "main" },
      head: { ref: "feature" },
    };
    const repository = { id: 1, full_name: "octo/app", html_url: "u", default_branch: "main" };

    const comment = await instanceFor(binding).handleWebhook(
      request(
        {
          action: "created",
          pull_request: pull,
          comment: { id: 3, body: null, html_url: null, user: null },
          repository,
          sender: null,
        },
        { "x-github-event": "pull_request_review_comment" },
      ),
    );
    expect(comment.response.status).toBe(202);
    expect(comment.events[0]?.target).toBe("octo/app:pull:12");

    const review = await instanceFor(binding).handleWebhook(
      request(
        {
          action: "submitted",
          pull_request: pull,
          review: { state: "changes_requested", body: "rename this" },
          repository,
          sender: { login: "bob" },
        },
        { "x-github-event": "pull_request_review" },
      ),
    );
    expect(review.response.status).toBe(202);
    expect(review.events[0]?.target).toBe("octo/app:pull:12");

    const thread = await instanceFor(binding).handleWebhook(
      request(
        {
          action: "resolved",
          pull_request: pull,
          thread: { node_id: "PRRT_1" },
          repository,
          sender: { login: "bob" },
        },
        { "x-github-event": "pull_request_review_thread" },
      ),
    );
    expect(thread.response.status).toBe(202);
    expect(thread.events[0]?.event).toBe("pull_request_review_thread.resolved");
    expect(thread.events[0]?.target).toBe("octo/app:pull:12");
  });

  it("publishes checks under their one pull request, else under their commit", async () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    const repository = { id: 1, full_name: "octo/app", html_url: "u", default_branch: "main" };
    const sha = "d".repeat(40);
    const deliver = async (event: string, body: Record<string, unknown>) => {
      const result = await instanceFor(binding).handleWebhook(
        request(
          { ...body, repository, sender: { login: "github-actions" } },
          {
            "x-github-event": event,
          },
        ),
      );
      expect(result.response.status).toBe(202);
      return result.events[0];
    };
    const suite = (pulls: readonly number[]) => ({
      action: "completed",
      check_suite: {
        id: 7,
        head_branch: "feature",
        head_sha: sha,
        status: "completed",
        conclusion: "success",
        pull_requests: pulls.map((number) => ({ number })),
      },
    });
    expect((await deliver("check_suite", suite([12])))?.target).toBe("octo/app:pull:12");
    expect((await deliver("check_suite", suite([])))?.target).toBe(`octo/app:commit:${sha}`);
    const run = await deliver("check_run", {
      action: "completed",
      check_run: {
        id: 8,
        name: "test",
        head_sha: sha,
        status: "completed",
        conclusion: "failure",
        check_suite: { id: 7, head_branch: "feature" },
        pull_requests: [{ number: 12 }, { number: 13 }],
      },
    });
    expect(run?.target).toBe(`octo/app:commit:${sha}`);
    expect(run?.body["check_run"]).toMatchObject({
      pull_requests: [{ number: 12 }, { number: 13 }],
    });
    const status = await deliver("status", {
      sha,
      state: "success",
      context: "ci/legacy",
      branches: [{ name: "feature" }],
    });
    expect(status?.target).toBe(`octo/app:commit:${sha}`);
    expect(status?.body["branches"]).toEqual([{ name: "feature" }]);
  });

  it("publishes releases, labels, branches made or removed, and sub-issues under their address", async () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    const repository = { id: 1, full_name: "octo/app", html_url: "u", default_branch: "main" };
    const deliver = async (event: string, body: Record<string, unknown>) => {
      const result = await instanceFor(binding).handleWebhook(
        request({ ...body, repository, sender: { login: "mia" } }, { "x-github-event": event }),
      );
      expect(result.response.status).toBe(202);
      return result.events[0];
    };
    const release = await deliver("release", {
      action: "published",
      release: { id: 3, tag_name: "v1.2.0", name: "1.2" },
    });
    expect(release?.event).toBe("release.published");
    expect(release?.target).toBe("octo/app:release:v1.2.0");
    expect(
      (await deliver("label", { action: "edited", label: { name: "bug", color: "d73a4a" } }))
        ?.target,
    ).toBe("octo/app:label:bug");
    expect((await deliver("create", { ref: "feature", ref_type: "branch" }))?.target).toBe(
      "octo/app:refs/heads/feature",
    );
    expect((await deliver("delete", { ref: "v1", ref_type: "tag" }))?.target).toBe(
      "octo/app:refs/tags/v1",
    );
    expect(
      (
        await deliver("sub_issues", {
          action: "sub_issue_added",
          parent_issue: { number: 7 },
          sub_issue: { number: 9 },
        })
      )?.target,
    ).toBe("octo/app:issue:7");
  });

  it("exposes actions bound to the instance", () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    expect(binding.actions["dispatchWorkflow"]).not.toBeUndefined();
    expect(binding.actions["createComment"]).not.toBeUndefined();
  });

  it("start() is a no-op unless registerWebhooks is set", async () => {
    const binding = github({
      secrets: [SECRET],
      auth: { kind: "token", token: TOKEN },
      repos: ["octo/app"],
    });
    const instance = instanceFor(binding);
    await instance.start({ source: "github", hookUrl: "https://bk.example.com/hooks/github" });
  });
});

// ──────────────────────────────────────────────────────────────
// Auth: PAT and GitHub App

describe("githubOptionsSchema auth", () => {
  it("accepts a static token under `auth`", () => {
    const parsed = githubOptionsSchema.safeParse({ auth: { kind: "token", token: TOKEN } });
    expect(parsed.success).toBe(true);
  });

  it("accepts an app under `auth`", () => {
    const parsed = githubOptionsSchema.safeParse({
      auth: { kind: "app", app: { appId: "1", privateKey: "pk" } },
    });
    expect(parsed.success).toBe(true);
  });

  it("takes options without auth, and refuses an auth that is neither a token nor an app", () => {
    expect(githubOptionsSchema.safeParse({}).success).toBe(true);
    expect(githubOptionsSchema.safeParse({ auth: { kind: "pat", token: TOKEN } }).success).toBe(
      false,
    );
  });
});

describe("adapter", () => {
  it("is the github definition a JSON config names by id", () => {
    expect(adapter.id).toBe("github");
    expect(adapter.events).toBe(
      github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } }).events,
    );
  });

  it("keeps the secret out of the binding's options", () => {
    const binding = github({ secrets: [SECRET], auth: { kind: "token", token: TOKEN } });
    expect(binding.secrets).toEqual([{ value: SECRET, expiresAt: null }]);
    expect(binding.options).toEqual({ auth: { kind: "token", token: TOKEN } });
    expect(binding.definition).toBe(adapter);
  });
});

describe("tokenSourceFor", () => {
  it("returns the static token for a token auth", async () => {
    await expect(tokenSourceFor({ kind: "token", token: TOKEN })("octo/app")).resolves.toBe(TOKEN);
  });

  it("mints an installation token for an app auth", async () => {
    const stub = await appApiStub();
    try {
      const source = tokenSourceFor({
        kind: "app",
        app: { appId: "1", privateKey: APP_PRIVATE_KEY, installationId: 42, apiUrl: stub.base },
      });
      await expect(source("octo/app")).resolves.toBe("ghs_action");
    } finally {
      await stub.close();
    }
  });
});

describe("actionsFor", () => {
  it("resolves the token source on every call", async () => {
    const stub = await appApiStub();
    let calls = 0;
    try {
      const actions = actionsFor(() => {
        calls += 1;
        return Promise.resolve(TOKEN);
      }, stub.base);
      await actions["createComment"]?.run({ target: "octo/app", args: { number: 1, body: "hi" } });
      await actions["createComment"]?.run({ target: "octo/app", args: { number: 1, body: "hi" } });
      expect(calls).toBe(2);
      const auth = stub.requests[0]?.authorization ?? "";
      expect(auth).toBe(`Bearer ${TOKEN}`);
    } finally {
      await stub.close();
    }
  });
});

/** A GitHub API that answers every request with one status and body, and keeps what it was sent. */
async function replyStub(
  status: number,
  body: string,
): Promise<{
  readonly base: string;
  readonly sent: { readonly path: string; readonly body: string }[];
  close(): Promise<void>;
}> {
  const sent: { path: string; body: string }[] = [];
  const server = createServer((message, response) => {
    const chunks: string[] = [];
    message.on("data", (chunk: Buffer) => chunks.push(chunk.toString()));
    message.on("end", () => {
      sent.push({ path: message.url ?? "", body: chunks.join("") });
      response.writeHead(status);
      response.end(body);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return {
    base: `http://127.0.0.1:${port}/`,
    sent,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("actionsFor's actions", () => {
  it("dispatches a workflow on main by default, with its inputs when given", async () => {
    const stub = await replyStub(204, "");
    try {
      const dispatch = actionsFor(() => Promise.resolve(TOKEN), stub.base)["dispatchWorkflow"];
      await expect(
        dispatch?.run({ target: "octo/app", args: { workflow_file: "ci.yml" } }),
      ).resolves.toBeUndefined();
      await dispatch?.run({
        target: "octo/app",
        args: { workflow_file: "ci.yml", ref: "dev", inputs: { level: "2" } },
      });
      expect(stub.sent).toEqual([
        { path: "/repos/octo%2Fapp/actions/workflows/ci.yml/dispatches", body: '{"ref":"main"}' },
        {
          path: "/repos/octo%2Fapp/actions/workflows/ci.yml/dispatches",
          body: '{"ref":"dev","inputs":{"level":"2"}}',
        },
      ]);
    } finally {
      await stub.close();
    }
  });

  it("refuses invalid arguments before it calls GitHub", () => {
    const actions = actionsFor(() => Promise.resolve(TOKEN));
    expect(() => actions["dispatchWorkflow"]?.run({ target: "octo/app", args: {} })).toThrow(
      "invalid dispatchWorkflow args",
    );
    expect(() =>
      actions["createComment"]?.run({ target: "octo/app", args: { number: 1, body: "" } }),
    ).toThrow("invalid createComment args");
  });

  it("names GitHub's status and answer when the call fails", async () => {
    const stub = await replyStub(422, "Unprocessable Entity");
    try {
      const comment = actionsFor(() => Promise.resolve(TOKEN), stub.base)["createComment"];
      await expect(
        comment?.run({ target: "octo/app", args: { number: 1, body: "hi" } }),
      ).rejects.toThrow("github action failed (422): Unprocessable Entity");
    } finally {
      await stub.close();
    }
  });
});

describe("tokenSourceFor without auth", () => {
  it("refuses to call GitHub", async () => {
    await expect(tokenSourceFor(undefined)("octo/app")).rejects.toThrow(
      "this GitHub source has no auth: set auth to call GitHub",
    );
  });
});

describe("the adapter's start", () => {
  const hookUrl = "https://bk.example.com/hooks/github";

  it("registers its repositories' webhooks at the source's hook URL, with its newest secret", async () => {
    const stub = await replyStub(200, "[]");
    try {
      const options = githubOptionsSchema.parse({
        auth: { kind: "token", token: TOKEN },
        registerWebhooks: true,
        repos: ["octo/app"],
        webhookEvents: ["push"],
        apiUrl: stub.base,
      });
      const instance = adapter.create(options, {
        tenant: "default",
        project: "default",
        source: "github",
        secrets: [SECRET, "older"],
      });
      await instance.start?.({ source: "github", hookUrl });
      expect(stub.sent.map((each) => each.path)).toEqual([
        "/repos/octo/app/hooks",
        "/repos/octo/app/hooks",
      ]);
      const created: unknown = JSON.parse(stub.sent[1]?.body ?? "{}");
      expect(created).toMatchObject({
        events: ["push"],
        config: { url: hookUrl, secret: SECRET },
      });
    } finally {
      await stub.close();
    }
  });

  it("registers nothing without repositories, even once every secret expired", async () => {
    const options = githubOptionsSchema.parse({
      auth: { kind: "token", token: TOKEN },
      registerWebhooks: true,
    });
    const instance = adapter.create(options, {
      tenant: "default",
      project: "default",
      source: "github",
      secrets: [],
    });
    await expect(instance.start?.({ source: "github", hookUrl })).resolves.toBeUndefined();
  });
});
