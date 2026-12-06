import {
  builtSample,
  type AdapterSample,
  type DeliveryBuilder,
  type DeliveryFields,
  type WebhookDelivery,
} from "briefkasten";
import { createHmac } from "node:crypto";

/**
 * GitHub's deliveries, typed: a builder per event makes a realistic payload, with the fields a
 * caller gives (`deliveries.pullRequest.opened({ repo: "acme/shop", number: 42 })`), signed the
 * way GitHub signs (`x-hub-signature-256`). `source test` sends them as the samples, `send` and
 * `briefkasten send` post them to a hook URL.
 */

const SHA = "6dcb09b5b57875f334f61aebed695e2e4193db5e";
const BEFORE = "0d1a26e67d8f5eaf1f6ba5c57fc3c7d91ac0fd1c";
const NOW = "2026-12-03T12:00:00.000Z";
const DEFAULTS = {
  repo: "acme/shop",
  pull: 42,
  issue: 7,
  pullTitle: "Letterbox jams on Mondays",
  issueTitle: "Parcels pile up behind the door",
  author: "octocat",
};

/** Signs a payload as GitHub does: HMAC-SHA256 of the raw body, hex, in `x-hub-signature-256`. */
function signer(header: string): WebhookDelivery["sign"] {
  return (payload, context) => {
    const body = JSON.stringify(payload);
    const signature = createHmac("sha256", context.secret).update(body).digest("hex");
    return {
      headers: {
        "content-type": "application/json",
        "user-agent": "GitHub-Hookshot/7c3a1f2",
        "x-github-event": header,
        "x-github-delivery": context.id,
        "x-hub-signature-256": `sha256=${signature}`,
      },
      body,
    };
  };
}

function delivery(
  header: string,
  event: string,
  payload: Record<string, unknown>,
): WebhookDelivery {
  return { adapter: "github", event, payload, sign: signer(header) };
}

function repository(fields: DeliveryFields): Record<string, unknown> {
  const full = fields.repo ?? DEFAULTS.repo;
  return {
    id: 712_334_908,
    name: full.split("/").at(-1),
    full_name: full,
    private: true,
    html_url: `https://github.com/${full}`,
    default_branch: "main",
  };
}

function user(fields: DeliveryFields): Record<string, unknown> {
  const login = fields.author ?? DEFAULTS.author;
  return { login, html_url: `https://github.com/${login}`, type: "User" };
}

function pull(fields: DeliveryFields, merged: boolean): Record<string, unknown> {
  const number = fields.number ?? DEFAULTS.pull;
  return {
    number,
    state: merged ? "closed" : "open",
    merged,
    title: fields.title ?? DEFAULTS.pullTitle,
    body: "Sorts the Monday mail first.",
    html_url: `https://github.com/${fields.repo ?? DEFAULTS.repo}/pull/${number}`,
    draft: false,
    user: user(fields),
    head: { ref: "fix/monday-jam", sha: SHA },
    base: { ref: "main" },
    updated_at: NOW,
  };
}

function issue(fields: DeliveryFields): Record<string, unknown> {
  const number = fields.number ?? DEFAULTS.issue;
  return {
    number,
    title: fields.title ?? DEFAULTS.issueTitle,
    body: "Since Tuesday the slot is full.",
    state: "open",
    html_url: `https://github.com/${fields.repo ?? DEFAULTS.repo}/issues/${number}`,
    user: user(fields),
  };
}

const push: DeliveryBuilder = (fields = {}) => {
  const author = fields.author ?? DEFAULTS.author;
  const person = { name: author, email: `${author}@example.com`, username: author };
  const commit = {
    id: SHA,
    message: fields.title ?? "Sort the Monday mail first",
    timestamp: NOW,
    url: `https://github.com/${fields.repo ?? DEFAULTS.repo}/commit/${SHA}`,
    author: person,
    committer: person,
    added: [],
    removed: [],
    modified: ["src/sort.ts"],
  };
  return delivery("push", "push", {
    ref: "refs/heads/main",
    before: BEFORE,
    after: SHA,
    created: false,
    deleted: false,
    forced: false,
    pusher: { name: author, email: person.email },
    repository: repository(fields),
    commits: [commit],
    head_commit: commit,
    sender: user(fields),
  });
};

function pullRequest(action: "opened" | "closed"): DeliveryBuilder {
  return (fields = {}) =>
    delivery("pull_request", `pull_request.${action}`, {
      action,
      number: fields.number ?? DEFAULTS.pull,
      pull_request: pull(fields, action === "closed"),
      repository: repository(fields),
      sender: user(fields),
    });
}

const issueOpened: DeliveryBuilder = (fields = {}) =>
  delivery("issues", "issues.opened", {
    action: "opened",
    issue: issue(fields),
    repository: repository(fields),
    sender: user(fields),
  });

const commentCreated: DeliveryBuilder = (fields = {}) => {
  const number = fields.number ?? DEFAULTS.issue;
  const url = `https://github.com/${fields.repo ?? DEFAULTS.repo}/issues/${number}`;
  return delivery("issue_comment", "issue_comment.created", {
    action: "created",
    issue: issue(fields),
    comment: {
      id: 1_840_112_337,
      body: "Seen it too, on the second floor.",
      html_url: `${url}#issuecomment-1840112337`,
      user: user(fields),
    },
    repository: repository(fields),
    sender: user(fields),
  });
};

const checkRunCompleted: DeliveryBuilder = (fields = {}) =>
  delivery("check_run", "check_run.completed", {
    action: "completed",
    check_run: {
      id: 21_830_441_112,
      name: fields.title ?? "test",
      head_sha: SHA,
      status: "completed",
      conclusion: "success",
      html_url: `https://github.com/${fields.repo ?? DEFAULTS.repo}/runs/21830441112`,
      check_suite: { id: 30_118_224_901, head_branch: "fix/monday-jam" },
      pull_requests: [{ number: fields.number ?? DEFAULTS.pull }],
    },
    repository: repository(fields),
    sender: user(fields),
  });

const workflowRunCompleted: DeliveryBuilder = (fields = {}) =>
  delivery("workflow_run", "workflow_run.completed", {
    action: "completed",
    workflow_run: {
      id: 12_093_884_201,
      name: fields.title ?? "CI",
      head_branch: "main",
      head_sha: SHA,
      status: "completed",
      conclusion: "failure",
      html_url: `https://github.com/${fields.repo ?? DEFAULTS.repo}/actions/runs/12093884201`,
      run_number: fields.number ?? 318,
      event: "push",
      pull_requests: [],
    },
    repository: repository(fields),
    sender: user(fields),
  });

/** GitHub's typed event builders: `github.events.pullRequest.opened({ repo, number, title })`. */
export const deliveries = {
  push,
  pullRequest: { opened: pullRequest("opened"), closed: pullRequest("closed") },
  issues: { opened: issueOpened },
  issueComment: { created: commentCreated },
  checkRun: { completed: checkRunCompleted },
  workflowRun: { completed: workflowRunCompleted },
} as const;

export const samples: readonly AdapterSample[] = [
  builtSample("push", "Commits pushed to main", deliveries.push),
  builtSample("pull_request.opened", "A pull request was opened", deliveries.pullRequest.opened),
  builtSample("pull_request.closed", "A pull request was merged", deliveries.pullRequest.closed),
  builtSample("issues.opened", "An issue was opened", deliveries.issues.opened),
  builtSample("issue_comment.created", "A comment on an issue", deliveries.issueComment.created),
  builtSample("check_run.completed", "A CI check finished", deliveries.checkRun.completed),
  builtSample(
    "workflow_run.completed",
    "A workflow run finished",
    deliveries.workflowRun.completed,
  ),
];
