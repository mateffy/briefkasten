import { z } from "zod";

/**
 * Curated subsets of the GitHub webhook payloads. Keeping the schemas in
 * their own module keeps the adapter file under the line budget; the event
 * table drives the SDK's typed hooks and the webhook registration defaults.
 */

const authorSchema = z.object({
  name: z.string(),
  email: z.string().nullish(),
  username: z.string().nullish(),
});

const commitSchema = z.object({
  id: z.string(),
  message: z.string(),
  timestamp: z.string(),
  url: z.string(),
  author: authorSchema,
  committer: authorSchema,
  added: z.array(z.string()).default([]),
  removed: z.array(z.string()).default([]),
  modified: z.array(z.string()).default([]),
});

const repositorySchema = z.object({
  id: z.number(),
  full_name: z.string(),
  html_url: z.string(),
  default_branch: z.string(),
  private: z.boolean().optional(),
  description: z.string().nullish(),
});

const userSchema = z.object({
  login: z.string(),
  html_url: z.string().nullish(),
  type: z.string().nullish(),
});

/** A push's sender is a GitHub user; its pusher is a name and an email. */
const pushSchema = z.object({
  ref: z.string(),
  before: z.string(),
  after: z.string(),
  created: z.boolean().optional(),
  deleted: z.boolean().optional(),
  forced: z.boolean().optional(),
  pusher: authorSchema.nullish(),
  repository: repositorySchema,
  commits: z.array(commitSchema).default([]),
  head_commit: commitSchema.nullish(),
  sender: userSchema.nullish(),
});

/**
 * A pull request as its events carry it: what a consumer applies to the pull request it holds
 * (its state, title, labels, the reviews asked, its sizes, when it was last updated), so a change
 * shows before any call to GitHub.
 */
const pullRequestSchema = z.object({
  html_url: z.string(),
  title: z.string(),
  body: z.string().nullish(),
  state: z.string(),
  merged: z.boolean().nullish(),
  mergeable: z.boolean().nullish(),
  draft: z.boolean().optional(),
  number: z.number(),
  updated_at: z.string().optional(),
  additions: z.number().optional(),
  deletions: z.number().optional(),
  changed_files: z.number().optional(),
  comments: z.number().optional(),
  labels: z.array(z.object({ name: z.string(), color: z.string().nullish() })).optional(),
  requested_reviewers: z.array(z.object({ login: z.string() })).optional(),
  requested_teams: z.array(z.object({ slug: z.string() })).optional(),
  base: z.object({ ref: z.string() }),
  head: z.object({ ref: z.string(), sha: z.string().nullish() }),
  user: userSchema.nullish(),
});

const pullRequestEventSchema = z.object({
  action: z.string(),
  number: z.number(),
  repository: repositorySchema,
  pull_request: pullRequestSchema,
  sender: userSchema.nullish(),
});

const issueSchema = z.object({
  html_url: z.string(),
  title: z.string(),
  body: z.string().nullish(),
  state: z.string(),
  number: z.number(),
  user: userSchema.nullish(),
  /** Present when the issue is a pull request: a comment on a pull request's conversation. */
  pull_request: z.object({ html_url: z.string().nullish() }).nullish(),
});

const issuesEventSchema = z.object({
  action: z.string(),
  issue: issueSchema,
  repository: repositorySchema,
  sender: userSchema.nullish(),
  /** Present on `labeled` / `unlabeled` actions — consumers route on it. */
  label: z.object({ name: z.string() }).nullish(),
});

/** The pull requests a check or a workflow run names: those whose head is its commit (none for a fork's). */
const checkPullRequestsSchema = z.array(z.object({ number: z.number() })).default([]);

const workflowRunSchema = z.object({
  id: z.number(),
  name: z.string().nullish(),
  head_branch: z.string().nullish(),
  head_sha: z.string(),
  status: z.string(),
  conclusion: z.string().nullish(),
  html_url: z.string(),
  run_number: z.number(),
  event: z.string(),
  pull_requests: checkPullRequestsSchema,
});

const workflowRunEventSchema = z.object({
  action: z.string(),
  repository: repositorySchema,
  workflow_run: workflowRunSchema,
  sender: userSchema.nullish(),
});

const pingSchema = z.object({
  zen: z.string().optional(),
  hook_id: z.number().optional(),
  repository: repositorySchema.optional(),
});

const commentSchema = z.object({
  id: z.number(),
  body: z.string().nullish(),
  html_url: z.string().nullish(),
  user: userSchema.nullish(),
});

const issueCommentEventSchema = z.object({
  action: z.string(),
  issue: issueSchema,
  comment: commentSchema,
  repository: repositorySchema,
  sender: userSchema.nullish(),
});

const reviewCommentEventSchema = z.object({
  action: z.string(),
  pull_request: pullRequestSchema,
  comment: commentSchema,
  repository: repositorySchema,
  sender: userSchema.nullish(),
});

const reviewEventSchema = z.object({
  action: z.string(),
  pull_request: pullRequestSchema,
  review: z.object({ state: z.string(), body: z.string().nullish(), user: userSchema.nullish() }),
  repository: repositorySchema,
  sender: userSchema.nullish(),
});

/** A review thread resolved or opened again. */
const reviewThreadEventSchema = z.object({
  action: z.string(),
  pull_request: pullRequestSchema,
  thread: z.object({ node_id: z.string().nullish() }).nullish(),
  repository: repositorySchema,
  sender: userSchema.nullish(),
});

const checkSuiteSchema = z.object({
  id: z.number(),
  head_branch: z.string().nullish(),
  head_sha: z.string(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  pull_requests: checkPullRequestsSchema,
});

const checkSuiteEventSchema = z.object({
  action: z.string(),
  check_suite: checkSuiteSchema,
  repository: repositorySchema,
  sender: userSchema.nullish(),
});

const checkRunEventSchema = z.object({
  action: z.string(),
  check_run: z.object({
    id: z.number(),
    name: z.string(),
    head_sha: z.string(),
    status: z.string(),
    conclusion: z.string().nullish(),
    html_url: z.string().nullish(),
    check_suite: z.object({ id: z.number(), head_branch: z.string().nullish() }).nullish(),
    pull_requests: checkPullRequestsSchema,
  }),
  repository: repositorySchema,
  sender: userSchema.nullish(),
});

/** A commit status (the older checks API): it names a commit and its branches, no pull request. */
const statusEventSchema = z.object({
  sha: z.string(),
  state: z.string(),
  context: z.string(),
  description: z.string().nullish(),
  target_url: z.string().nullish(),
  branches: z.array(z.object({ name: z.string() })).default([]),
  repository: repositorySchema,
  sender: userSchema.nullish(),
});

/** A release published, edited or removed. */
const releaseEventSchema = z.object({
  action: z.string(),
  release: z.object({
    id: z.number(),
    tag_name: z.string(),
    name: z.string().nullish(),
    html_url: z.string().nullish(),
    draft: z.boolean().optional(),
    prerelease: z.boolean().optional(),
  }),
  repository: repositorySchema,
  sender: userSchema.nullish(),
});

/** A repository's label made, changed or removed: every issue that carries it shows it. */
const labelEventSchema = z.object({
  action: z.string(),
  label: z.object({ name: z.string(), color: z.string().nullish() }),
  repository: repositorySchema,
  sender: userSchema.nullish(),
});

/** A branch or a tag made (`create`) or removed (`delete`): `ref` is its bare name. */
const refEventSchema = z.object({
  ref: z.string(),
  ref_type: z.string(),
  repository: repositorySchema,
  sender: userSchema.nullish(),
});

/** A sub-issue added to or removed from its parent issue. */
const subIssuesEventSchema = z.object({
  action: z.string(),
  parent_issue: z.object({ number: z.number() }),
  sub_issue: z.object({ number: z.number() }).nullish(),
  repository: repositorySchema,
  sender: userSchema.nullish(),
});

export const events = {
  ping: pingSchema,
  push: pushSchema,
  pull_request: pullRequestEventSchema,
  issues: issuesEventSchema,
  workflow_run: workflowRunEventSchema,
  issue_comment: issueCommentEventSchema,
  pull_request_review: reviewEventSchema,
  pull_request_review_comment: reviewCommentEventSchema,
  pull_request_review_thread: reviewThreadEventSchema,
  check_suite: checkSuiteEventSchema,
  check_run: checkRunEventSchema,
  status: statusEventSchema,
  release: releaseEventSchema,
  label: labelEventSchema,
  create: refEventSchema,
  delete: refEventSchema,
  sub_issues: subIssuesEventSchema,
};

/** Record-typed view of the event table for runtime lookup by header name. */
export const eventTable: Readonly<Record<string, z.ZodType>> = events;

export {
  checkRunEventSchema,
  checkSuiteEventSchema,
  issueCommentEventSchema,
  pullRequestSchema,
  issuesEventSchema,
  labelEventSchema,
  pullRequestEventSchema,
  refEventSchema,
  releaseEventSchema,
  subIssuesEventSchema,
  pushSchema,
  reviewCommentEventSchema,
  reviewEventSchema,
  reviewThreadEventSchema,
  statusEventSchema,
  workflowRunEventSchema,
};
