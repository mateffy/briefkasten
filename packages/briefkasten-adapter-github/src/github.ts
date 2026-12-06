import {
  defineBinding,
  recordOf,
  stringField,
  type Action,
  type Adapter,
  type AdapterContext,
  type AdapterInstance,
  type AdapterBinding,
  type NewEvent,
  type StartContext,
  type WebhookResult,
} from "briefkasten";
import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  checkRunEventSchema,
  checkSuiteEventSchema,
  eventTable,
  events,
  issueCommentEventSchema,
  issuesEventSchema,
  pullRequestEventSchema,
  pullRequestSchema,
  pushSchema,
  statusEventSchema,
  workflowRunEventSchema,
} from "./github-schemas";
import { githubAppAuthSchema, githubAppTokenSource, type TokenFor } from "./app-auth";
import { deliveries, samples } from "./samples";
import { registerWebhooks } from "./webhooks";
const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_BAD_REQUEST = 400;
const HTTP_UNAUTHORIZED = 401;
const HEX_RADIX = 16;
const SHA256_ALGORITHM = "sha256";
const SIGNATURE_HEADER = "x-hub-signature-256";

// ──────────────────────────────────────────────────────────────
// Signature verification (x-hub-signature-256)
// ──────────────────────────────────────────────────────────────

function hmacSha256Hex(secret: string, bytes: Uint8Array): string {
  return createHmac(SHA256_ALGORITHM, secret).update(bytes).digest("hex");
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), HEX_RADIX);
  }
  return bytes;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return timingSafeEqual(a, b);
}

/** Constant-time comparison of two "sha256=…" signature strings. */
function signaturesEqual(expected: string, provided: string): boolean {
  if (expected.length !== provided.length || expected.length === 0) {
    return false;
  }
  return sameBytes(hexToBytes(expected), hexToBytes(provided));
}

function verifySignature(raw: Uint8Array, header: string | null, secret: string): boolean {
  if (header === null) {
    return false;
  }
  const expected = `${SHA256_ALGORITHM}=${hmacSha256Hex(secret, raw)}`;
  return signaturesEqual(expected, header);
}

// ──────────────────────────────────────────────────────────────
// Actions (GitHub REST API)
// ──────────────────────────────────────────────────────────────

const dispatchSchema = z.object({
  workflow_file: z.string().min(1),
  ref: z.string().default("main"),
  inputs: z.record(z.string(), z.string()).optional(),
});

const commentSchema = z.object({
  number: z.number(),
  body: z.string().min(1),
});

export function actionsFor(tokenFor: TokenFor, apiUrl?: string): Readonly<Record<string, Action>> {
  const apiBase = (apiUrl ?? "https://api.github.com").replace(/\/+$/, "");

  async function postJson(repo: string, path: string, body: unknown): Promise<unknown> {
    const url = `${apiBase}/repos/${encodeURIComponent(repo)}/${path}`;
    const token = await tokenFor(repo);
    const response = await fetch(url, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "@briefkasten/adapter-github",
      },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new Error(`github action failed (${response.status}): ${text}`);
    }
    return response.json().catch(() => undefined);
  }

  return {
    dispatchWorkflow: {
      inputSchema: dispatchSchema,
      run: (input): Promise<unknown> => {
        const parsed = dispatchSchema.safeParse(input.args);
        if (!parsed.success) {
          throw new Error(`invalid dispatchWorkflow args: ${JSON.stringify(parsed.error)}`);
        }
        const { workflow_file, ref, inputs } = parsed.data;
        const body = inputs === undefined ? { ref } : { ref, inputs };
        return postJson(
          input.target,
          `actions/workflows/${encodeURIComponent(workflow_file)}/dispatches`,
          body,
        );
      },
    },
    createComment: {
      inputSchema: commentSchema,
      run: (input): Promise<unknown> => {
        const parsed = commentSchema.safeParse(input.args);
        if (!parsed.success) {
          throw new Error(`invalid createComment args: ${JSON.stringify(parsed.error)}`);
        }
        return postJson(input.target, `issues/${parsed.data.number}/comments`, {
          body: parsed.data.body,
        });
      },
    },
  };
}

/** The auth half of the options: a static PAT or a GitHub App. */
export const githubAuthSchema = z.union([
  z.object({ kind: z.literal("token"), token: z.string().min(1) }),
  z.object({ kind: z.literal("app"), app: githubAppAuthSchema }),
]);

export type GithubAuth = z.infer<typeof githubAuthSchema>;

export const githubOptionsSchema = z
  .object({
    /**
     * How the adapter calls GitHub: a static token or a GitHub App. Receiving webhooks needs only
     * the source's secret; the actions and `registerWebhooks` need this.
     */
    auth: githubAuthSchema.optional(),
    /** Optional allowlist of "owner/repo" — events for other repos are acked but dropped. */
    repos: z.array(z.string().min(1)).optional(),
    /**
     * When true, starting the source provisions the repository webhooks declared by `repos`
     * (creates missing, repairs events/active on existing) at the source's hook URL, so the
     * wiring is declarative instead of manual API calls.
     */
    registerWebhooks: z.boolean().optional(),
    /** Events to subscribe when auto-registering. Default: the event table minus `ping`. */
    webhookEvents: z.array(z.string().min(1)).optional(),
    /** API base URL override (GitHub Enterprise Server). Default: https://api.github.com */
    apiUrl: z.string().optional(),
  })
  .refine((options) => options.registerWebhooks !== true || options.auth !== undefined, {
    message: "registerWebhooks needs auth: a token or a GitHub App to create the webhooks with",
    path: ["auth"],
  });

export type GithubOptions = z.infer<typeof githubOptionsSchema>;

/**
 * Turns an auth declaration into a per-repo token source. A GitHub App source
 * caches installation tokens, so it is created once and shared.
 */
export function tokenSourceFor(auth: GithubAuth | undefined): TokenFor {
  if (auth === undefined) {
    return () =>
      Promise.reject(new Error("this GitHub source has no auth: set auth to call GitHub"));
  }
  if (auth.kind === "token") {
    const token = auth.token;
    return () => Promise.resolve(token);
  }
  return githubAppTokenSource(auth.app).tokenFor;
}

function pushBody(body: Record<string, unknown>): { ref: string } {
  return pushSchema.parse(body);
}

function workflowBody(body: Record<string, unknown>): { workflow_run: { id: number } } {
  return workflowRunEventSchema.parse(body);
}

function pullRequestNumber(body: Record<string, unknown>): number {
  // `pull_request` carries the number at the top level; review payloads only
  // guarantee it inside `pull_request`, so fall back to the nested schema.
  const top = body["number"];
  if (typeof top === "number") {
    return top;
  }
  const parsed = pullRequestEventSchema.safeParse(body);
  if (parsed.success) {
    return parsed.data.number;
  }
  return pullRequestSchema.parse(recordOf(body["pull_request"])).number;
}

function issueNumber(body: Record<string, unknown>): number {
  // The `issues` payload nests its number under `issue` — validated schema.
  return issuesEventSchema.parse(body).issue.number;
}

/**
 * A check's address: its pull request when it names exactly one, else its commit, which the
 * consumer maps to the pull requests whose head it is (a fork's checks name none, a commit on
 * two pull requests names both).
 */
function checkTarget(
  repo: string,
  check: { readonly head_sha: string; readonly pull_requests: readonly { number: number }[] },
): string {
  const [only, ...more] = check.pull_requests;
  return only !== undefined && more.length === 0
    ? `${repo}:pull:${only.number}`
    : `${repo}:commit:${check.head_sha}`;
}

/** A comment's address: its pull request's when the issue is one, else the issue's. */
function commentTarget(repo: string, body: Record<string, unknown>): string {
  const { issue } = issueCommentEventSchema.parse(body);
  const kind = issue.pull_request === undefined || issue.pull_request === null ? "issue" : "pull";
  return `${repo}:${kind}:${issue.number}`;
}

/**
 * The event's name: GitHub's `X-GitHub-Event` and, where the payload has one, its `action`
 * (`pull_request.opened`, `issues.labeled`, `push`), so a pattern can name the action.
 */
export function eventName(header: string, body: Record<string, unknown>): string {
  const action = body["action"];
  return typeof action === "string" && action !== "" ? `${header}.${action}` : header;
}

function targetFor(event: string, body: Record<string, unknown>): string {
  const repo = stringField(recordOf(body["repository"]), "full_name");
  const repoLabel = repo.length > 0 ? repo : "unknown";
  switch (event) {
    case "push":
      return `${repoLabel}:${pushBody(body).ref}`;
    case "pull_request":
      return `${repoLabel}:pull:${pullRequestNumber(body)}`;
    case "issues":
      return `${repoLabel}:issue:${issueNumber(body)}`;
    case "workflow_run":
      return `${repoLabel}:run:${workflowBody(body).workflow_run.id}`;
    case "issue_comment":
      // Same address as the issue or pull request itself, so a run parked on its own issue is
      // woken by comments without having to know about a second namespace.
      return commentTarget(repoLabel, body);
    case "pull_request_review":
    case "pull_request_review_comment":
    case "pull_request_review_thread":
      return `${repoLabel}:pull:${pullRequestNumber(body)}`;
    case "check_suite":
      return checkTarget(repoLabel, checkSuiteEventSchema.parse(body).check_suite);
    case "check_run":
      return checkTarget(repoLabel, checkRunEventSchema.parse(body).check_run);
    case "status":
      return `${repoLabel}:commit:${statusEventSchema.parse(body).sha}`;
    default:
      return `${repo}:${event}`;
  }
}

class GithubInstance implements AdapterInstance {
  readonly actions: Readonly<Record<string, Action>>;
  private readonly tokenFor: TokenFor;

  constructor(
    private readonly options: GithubOptions,
    private readonly context: AdapterContext,
  ) {
    this.tokenFor = tokenSourceFor(options.auth);
    this.actions = actionsFor(this.tokenFor, options.apiUrl);
  }

  async handleWebhook(request: Request): Promise<WebhookResult> {
    const raw = new Uint8Array(await request.arrayBuffer());
    const signature = request.headers.get(SIGNATURE_HEADER);
    if (!verifySignature(raw, signature, this.context.secret)) {
      return {
        response: new Response(JSON.stringify({ error: "invalid signature" }), {
          status: HTTP_UNAUTHORIZED,
          headers: { "content-type": "application/json" },
        }),
        events: [],
      };
    }
    const event = request.headers.get("x-github-event") ?? "";
    const schema = eventTable[event];
    if (schema === undefined) {
      // Unknown event: ack so GitHub does not retry; nothing to publish.
      return {
        response: new Response(JSON.stringify({ accepted: true, event }), {
          status: HTTP_OK,
          headers: { "content-type": "application/json" },
        }),
        events: [],
      };
    }
    const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
    if (typeof parsed !== "object" || parsed === null) {
      return {
        response: new Response(JSON.stringify({ error: "invalid payload" }), {
          status: HTTP_BAD_REQUEST,
          headers: { "content-type": "application/json" },
        }),
        events: [],
      };
    }
    const bodyRecord = recordOf(parsed);
    const validated = schema.safeParse(bodyRecord);
    if (!validated.success) {
      return {
        response: new Response(JSON.stringify({ error: "payload failed validation" }), {
          status: HTTP_BAD_REQUEST,
          headers: { "content-type": "application/json" },
        }),
        events: [],
      };
    }
    const body = recordOf(validated.data);
    const repo = stringField(recordOf(body["repository"]), "full_name");
    const allowlist = this.options.repos;
    if (allowlist !== undefined && allowlist.length > 0 && !allowlist.includes(repo)) {
      return {
        response: new Response(JSON.stringify({ accepted: true, ignored: "repo" }), {
          status: HTTP_OK,
          headers: { "content-type": "application/json" },
        }),
        events: [],
      };
    }
    const newEvent: NewEvent = {
      event: eventName(event, body),
      target: targetFor(event, body),
      body,
    };
    return {
      response: new Response(JSON.stringify({ accepted: true }), {
        status: HTTP_ACCEPTED,
        headers: { "content-type": "application/json" },
      }),
      events: [newEvent],
    };
  }

  /**
   * Declarative webhook registration: for each repo in `repos`, ensure a
   * webhook pointing at the source's hook URL exists with
   * the configured secret and event set. Idempotent: creating is a no-op
   * when a hook with the same URL already exists; an existing hook is
   * repaired (events/active) but foreign hooks are never touched.
   */
  async start(context: StartContext): Promise<void> {
    if (this.options.registerWebhooks !== true) {
      return;
    }
    await registerWebhooks(
      {
        tokenFor: this.tokenFor,
        webhookSecret: this.context.secret,
        eventsTable: events,
        // exactOptionalPropertyTypes: omit keys rather than pass undefined.
        ...(this.options.apiUrl === undefined ? {} : { apiUrl: this.options.apiUrl }),
        ...(this.options.repos === undefined ? {} : { repos: this.options.repos }),
        ...(this.options.webhookEvents === undefined
          ? {}
          : { webhookEvents: this.options.webhookEvents }),
      },
      context,
    );
  }
}

/** The `github` adapter's definition, which a JSON config names as `"adapter": "github"`. */
export const adapter: Adapter<GithubOptions> = {
  id: "github",
  name: "GitHub",
  samples,
  optionsSchema: githubOptionsSchema,
  events,
  create: (options: GithubOptions, context: AdapterContext): AdapterInstance =>
    new GithubInstance(options, context),
};

/**
 * The `github` adapter builder, for a source in a TypeScript config or an embedded app:
 *
 *   sources: {
 *     github: github({ secret: env("GITHUB_WEBHOOK_SECRET"), auth: { kind: "token", token: env("GITHUB_TOKEN") } }),
 *   }
 *
 * `github.events` builds GitHub's deliveries, typed and signed the way GitHub signs:
 * `send({ url, secret, delivery: github.events.pullRequest.opened({ repo: "acme/shop" }) })`.
 */
export const github = Object.assign(
  (
    input: GithubOptions & { readonly secret: string | undefined },
  ): AdapterBinding<"github", typeof events> => {
    const { secret, ...options } = input;
    return defineBinding({
      id: "github",
      events,
      options,
      secret,
      definition: adapter,
      actions: actionsFor(tokenSourceFor(options.auth), options.apiUrl),
    });
  },
  { events: deliveries },
);

/** GitHub's event tables, for a client's typed handlers: `connect<{ github: GithubEvents }>(…)`. */
export type GithubEvents = typeof events;
