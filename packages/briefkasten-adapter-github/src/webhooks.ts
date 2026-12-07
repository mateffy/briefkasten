import { recordOf, stringField } from "briefkasten";
import type { TokenFor } from "./app-auth";

/**
 * Declarative webhook registration for the github adapter (when the gateway
 * starts a source). Given the adapter options and the source's hook URL, ensure
 * a webhook pointing at that URL exists per repo in `repos`. Idempotent: creating is a no-op when a hook with the same URL
 * already exists; an existing hook is repaired (events/active) but foreign
 * hooks are never touched and a "*" (all events) subscription is never
 * downgraded.
 */

const GITHUB_API = "https://api.github.com";

export interface RegisterWebhooksInput {
  /** Per-repo token source; a GitHub App mints an installation token per repo. */
  readonly tokenFor: TokenFor;
  readonly webhookSecret: string;
  /** GitHub Enterprise Server base URL override. */
  readonly apiUrl?: string;
  /** Repos to provision; the adapter's allowlist doubles as the target list. */
  readonly repos?: readonly string[];
  readonly webhookEvents?: readonly string[];
  /** The adapter's declared event table (used for the default event set). */
  readonly eventsTable: Readonly<Record<string, unknown>>;
}

export function githubApiRequest(
  baseUrl: string,
  token: string,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<unknown> {
  const init: RequestInit = {
    method,
    headers: {
      authorization: `token ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "briefkasten",
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
  return fetch(`${baseUrl.replace(/\/+$/, "")}${path}`, init).then(async (response) => {
    const text = await response.text();
    let parsed: unknown = undefined;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!response.ok) {
      const message =
        typeof parsed === "object" && parsed !== null && "message" in parsed
          ? String(parsed.message)
          : `HTTP ${response.status}`;
      throw new Error(`${method} ${path}: ${message} (${response.status})`);
    }
    return parsed;
  });
}

export function registeredWebhookEvents(table: Readonly<Record<string, unknown>>): string[] {
  // The `ping` event cannot be subscribed via the API — it is GitHub's
  // built-in test payload.
  return Object.keys(table)
    .filter((name) => name !== "ping")
    .toSorted();
}

function sameEvents(a: readonly string[], b: readonly string[]): boolean {
  const sortedA = a.toSorted();
  const sortedB = b.toSorted();
  return sortedA.length === sortedB.length && sortedA.every((value, i) => value === sortedB[i]);
}

function coversAll(names: readonly string[]): boolean {
  // A "*" subscription receives every event; never downgrade it.
  return names.includes("*");
}

function hookField(entry: unknown, field: string): unknown {
  return recordOf(entry)[field];
}

function hookId(entry: unknown): number | undefined {
  const id = hookField(entry, "id");
  return typeof id === "number" ? id : undefined;
}

function hookActive(entry: unknown): boolean {
  return hookField(entry, "active") === true;
}

function hookUrl(entry: unknown): string {
  return stringField(recordOf(hookField(entry, "config")), "url");
}

function hookEvents(entry: unknown): string[] {
  const raw = hookField(entry, "events");
  return Array.isArray(raw)
    ? raw.filter((value): value is string => typeof value === "string")
    : [];
}

function repoPath(repo: string): string {
  const segments = repo.split("/");
  const owner = segments.slice(0, 1).join("");
  const name = segments.slice(1).join("/");
  return `${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

export async function registerWebhooks(
  input: RegisterWebhooksInput,
  context: { readonly hookUrl?: string },
): Promise<void> {
  const webhookUrl = context.hookUrl;
  if (webhookUrl === undefined || webhookUrl.length === 0) {
    throw new Error("github: registerWebhooks needs server.publicUrl (declare it in the config)");
  }
  const subscribedEvents = (input.webhookEvents ?? registeredWebhookEvents(input.eventsTable))
    .filter((name) => name !== "ping")
    .toSorted();
  const apiBase = input.apiUrl ?? GITHUB_API;
  for (const repo of input.repos ?? []) {
    const token = await input.tokenFor(repo);
    const ctx = repoPath(repo);
    const existing = await githubApiRequest(apiBase, token, "GET", `/repos/${ctx}/hooks`);
    const found = Array.isArray(existing)
      ? existing.find((entry) => hookUrl(entry) === webhookUrl)
      : undefined;
    const payload: Record<string, unknown> = {
      name: "web",
      config: {
        url: webhookUrl,
        content_type: "json",
        secret: input.webhookSecret,
      },
      events: subscribedEvents,
      active: true,
    };
    if (found === undefined) {
      await githubApiRequest(apiBase, token, "POST", `/repos/${ctx}/hooks`, payload);
    } else if (
      !hookActive(found) ||
      (!coversAll(hookEvents(found)) && !sameEvents(hookEvents(found), subscribedEvents))
    ) {
      const id = hookId(found);
      if (id !== undefined) {
        await githubApiRequest(apiBase, token, "PATCH", `/repos/${ctx}/hooks/${id}`, payload);
      }
    }
  }
}
