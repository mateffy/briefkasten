import {
  defineBinding,
  presetAdapter,
  recordOf,
  stringField,
  type Action,
  type AdapterBinding,
  type NewEvent,
  type Refine,
  type SecretInput,
  type StartContext,
} from "briefkasten";
import { z } from "zod";
import {
  checkRunEventSchema,
  checkSuiteEventSchema,
  events,
  issueCommentEventSchema,
  issuesEventSchema,
  labelEventSchema,
  pullRequestSchema,
  pushSchema,
  refEventSchema,
  releaseEventSchema,
  statusEventSchema,
  subIssuesEventSchema,
  workflowRunEventSchema,
} from "./github-schemas";
import { githubAppAuthSchema, githubAppTokenSource, type TokenFor } from "./app-auth";
import { githubPreset } from "./preset";
import { deliveries, samples } from "./samples";
import { registerWebhooks } from "./webhooks";

/**
 * The GitHub adapter: the preset (`./preset.ts`) receives, verifies and names a delivery; the
 * code here is what is GitHub's alone: the target of each event (a check's pull request when it
 * names exactly one, else its commit), the repository allowlist, the actions it offers
 * (`dispatchWorkflow`, `createComment`) and the webhook registration.
 */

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
      const text = await response.text();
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

/** A made or removed branch's or tag's ref in full: `refs/heads/feat`, `refs/tags/v1`. */
function refOf(made: { readonly ref: string; readonly ref_type: string }): string {
  return `refs/${made.ref_type === "tag" ? "tags" : "heads"}/${made.ref}`;
}

function targetFor(event: string, body: Record<string, unknown>): string {
  const repo = stringField(recordOf(body["repository"]), "full_name");
  switch (event) {
    case "push":
      return `${repo}:${pushBody(body).ref}`;
    case "pull_request":
      return `${repo}:pull:${pullRequestNumber(body)}`;
    case "issues":
      return `${repo}:issue:${issueNumber(body)}`;
    case "workflow_run":
      return `${repo}:run:${workflowBody(body).workflow_run.id}`;
    case "issue_comment":
      // Same address as the issue or pull request itself, so a run parked on its own issue is
      // woken by comments without having to know about a second namespace.
      return commentTarget(repo, body);
    case "pull_request_review":
    case "pull_request_review_comment":
    case "pull_request_review_thread":
      return `${repo}:pull:${pullRequestNumber(body)}`;
    case "check_suite":
      return checkTarget(repo, checkSuiteEventSchema.parse(body).check_suite);
    case "check_run":
      return checkTarget(repo, checkRunEventSchema.parse(body).check_run);
    case "status":
      return `${repo}:commit:${statusEventSchema.parse(body).sha}`;
    case "release":
      return `${repo}:release:${releaseEventSchema.parse(body).release.tag_name}`;
    case "label":
      return `${repo}:label:${labelEventSchema.parse(body).label.name}`;
    case "create":
    case "delete":
      // Addressed as a push is: the ref in full (`refs/heads/feat`, `refs/tags/v1`).
      return `${repo}:${refOf(refEventSchema.parse(body))}`;
    case "sub_issues":
      // About the parent: its list of sub-issues changed.
      return `${repo}:issue:${subIssuesEventSchema.parse(body).parent_issue.number}`;
    default:
      return `${repo}:${event}`;
  }
}

/**
 * What the code adds to an event the preset made: its target, and nothing for a repository
 * outside the allowlist (acknowledged, so GitHub does not retry).
 */
function refineFor(options: GithubOptions): Refine {
  return (event, context): readonly NewEvent[] | { readonly ignored: string } => {
    const body = recordOf(context.json);
    const repo = stringField(recordOf(body["repository"]), "full_name");
    const allowlist = options.repos;
    if (allowlist !== undefined && allowlist.length > 0 && !allowlist.includes(repo)) {
      return { ignored: "repo" };
    }
    // The event's name is GitHub's (`x-github-event`), then `.action` when the payload has one.
    return [{ ...event, target: targetFor(event.event.replace(/\..*$/, ""), body) }];
  };
}

/** The `github` adapter's definition, which a JSON config names as `"adapter": "github"`. */
export const adapter = presetAdapter(githubPreset, {
  options: githubOptionsSchema,
  deliveries,
  samples,
  actions: (options) => {
    const parsed = githubOptionsSchema.parse(options);
    return actionsFor(tokenSourceFor(parsed.auth), parsed.apiUrl);
  },
  refine: (options) => refineFor(githubOptionsSchema.parse(options)),
  /**
   * Declarative webhook registration: for each repo in `repos`, ensure a webhook pointing at the
   * source's hook URL exists with the source's newest secret and the event set. Idempotent:
   * creating is a no-op when a hook with the same URL already exists; an existing hook is
   * repaired (events/active) but foreign hooks are never touched.
   */
  start:
    (options, context) =>
    async (start: StartContext): Promise<void> => {
      const parsed = githubOptionsSchema.parse(options);
      if (parsed.registerWebhooks !== true) {
        return;
      }
      await registerWebhooks(
        {
          tokenFor: tokenSourceFor(parsed.auth),
          webhookSecret: context.secrets[0] ?? "",
          eventsTable: events,
          // exactOptionalPropertyTypes: omit keys rather than pass undefined.
          ...(parsed.apiUrl === undefined ? {} : { apiUrl: parsed.apiUrl }),
          ...(parsed.repos === undefined ? {} : { repos: parsed.repos }),
          ...(parsed.webhookEvents === undefined ? {} : { webhookEvents: parsed.webhookEvents }),
        },
        start,
      );
    },
});

/**
 * The `github` adapter builder, for a source in a TypeScript config or an embedded app:
 *
 *   sources: {
 *     github: github({ secrets: [env("GITHUB_WEBHOOK_SECRET")], auth: { kind: "token", token: env("GITHUB_TOKEN") } }),
 *   }
 *
 * `github.events` builds GitHub's deliveries, typed and signed the way GitHub signs:
 * `send({ url, secret, delivery: github.events.pullRequest.opened({ repo: "acme/shop" }) })`.
 */
export const github = Object.assign(
  (
    input: GithubOptions & { readonly secrets: readonly SecretInput[] },
  ): AdapterBinding<"github", typeof events> => {
    const { secrets, ...options } = input;
    return defineBinding({
      id: "github",
      events,
      options,
      secrets,
      definition: adapter,
      actions: actionsFor(tokenSourceFor(options.auth), options.apiUrl),
    });
  },
  { events: deliveries },
);

/** GitHub's event tables, for a client's typed handlers: `connect<{ github: GithubEvents }>(…)`. */
export type GithubEvents = typeof events;
