import { z } from "zod";
import { loopbackAddress, privateAddress, webhookPayload } from "./endpoint";
import type { BriefkastenEvent } from "./events";
import type { Route } from "./model";
import { routeMatches } from "./routing";
import { secretBytes, signWebhook, WEBHOOK_HEADERS } from "./standard-webhooks";

/**
 * Forwarding: a listener that hands its events to HTTP targets instead of printing them. What is
 * the same wherever it runs is here: the file's shape, what a forward may say, which forwards take
 * an event, and the request each forward sends. The IO (the fetch, the retries, the status lines)
 * is the CLI's, in `packages/briefkasten-cli/src/forward.ts`.
 *
 * A forward is not a route: a `Route` says which subscriber of a project gets an event on the
 * gateway; a forward says where this machine sends a copy. It reuses the route's `match` globs and
 * the gateway's own outbound shape (a push endpoint's body, signed per Standard Webhooks), so a
 * receiver verifies a forwarded event with the same `verifyWebhook` as a delivered one.
 */

/** The file a person keeps a project's forwards in, in the directory the command runs from. */
export const FORWARD_FILE = "briefkasten.forward.json";

/** How long one forwarded request may take by default, and at most. */
export const DEFAULT_FORWARD_SECONDS = 30;
export const MAX_FORWARD_SECONDS = 3600;

/** How many forwards one file may hold. */
export const MAX_FORWARDS = 100;

/** The headers that say which event a target got, beside the signed body. They are not signed. */
export const FORWARD_HEADERS = {
  source: "x-briefkasten-source",
  event: "x-briefkasten-event",
  project: "x-briefkasten-project",
  target: "x-briefkasten-target",
  forward: "x-briefkasten-forward",
} as const;

/** A forward's body: the delivery a push endpoint gets, or the event as `listen` prints it. */
export const FORWARD_SHAPES = ["standard-webhooks", "raw"] as const;
export type ForwardShape = (typeof FORWARD_SHAPES)[number];

const NAME = /^[A-Za-z0-9._-]{1,64}$/;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;

/** The headers a forward may not set: the delivery's own, and the ones the URL and fetch decide. */
const RESERVED_HEADERS: readonly string[] = [
  "authorization",
  "content-length",
  "content-type",
  "host",
  ...Object.values(WEBHOOK_HEADERS),
  ...Object.values(FORWARD_HEADERS),
];

const MatchShape = z.strictObject({
  source: z.string().min(1).max(200).optional(),
  event: z.string().min(1).max(200).optional(),
  target: z.string().min(1).max(200).optional(),
});

const ForwardShape = z.strictObject({
  name: z.string().regex(NAME, "a forward's name is 1-64 of A-Z a-z 0-9 . _ -"),
  to: z.string().min(1),
  match: MatchShape.optional(),
  as: z.enum(FORWARD_SHAPES).optional(),
  secret: z.union([z.string().min(1), z.array(z.string().min(1)).min(1).max(10)]).optional(),
  timeoutSeconds: z.number().int().min(1).max(MAX_FORWARD_SECONDS).optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

const ForwardsShape = z.strictObject({
  forwards: z.array(ForwardShape).min(1).max(MAX_FORWARDS),
});

/** One destination of a listener's events, as the file names it. */
export interface Forward {
  readonly name: string;
  readonly to: string;
  /** The gateway's route globs; omitted globs take everything. */
  readonly match: Route["match"];
  readonly as: ForwardShape;
  /** `whsec_` secrets, newest first; empty for a raw forward. */
  readonly secrets: readonly string[];
  readonly timeoutSeconds: number;
  readonly headers: Readonly<Record<string, string>>;
}

/** A file's forwards, read and validated; throws with every problem it found, not just the first. */
export function parseForwards(
  value: unknown,
  options: { readonly allowPrivate?: boolean } = {},
): readonly Forward[] {
  const parsed = ForwardsShape.safeParse(value);
  if (!parsed.success) {
    throw new Error(issuesOf(parsed.error));
  }
  const seen = new Set<string>();
  return parsed.data.forwards.map((input) => {
    if (seen.has(input.name)) {
      throw new Error(`two forwards are named "${input.name}"`);
    }
    seen.add(input.name);
    const as = input.as ?? "standard-webhooks";
    const secrets =
      input.secret === undefined
        ? []
        : typeof input.secret === "string"
          ? [input.secret]
          : input.secret;
    if (as === "raw" && secrets.length > 0) {
      throw new Error(
        `the forward "${input.name}" is raw: a raw forward is not signed, so it takes no secret`,
      );
    }
    if (as === "standard-webhooks" && secrets.length === 0) {
      throw new Error(
        `the forward "${input.name}" needs a secret: give a whsec_ secret, or "as": "raw" for an unsigned forward`,
      );
    }
    for (const secret of secrets) {
      if (secretBytes(secret) === undefined) {
        throw new Error(`the forward "${input.name}" has a secret that is not a whsec_ secret`);
      }
    }
    const refusal = forwardTargetRefusal(input.to, options.allowPrivate === true);
    if (refusal !== undefined) {
      throw new Error(`the forward "${input.name}": ${refusal}`);
    }
    const headers = input.headers ?? {};
    for (const [name, header] of Object.entries(headers)) {
      if (!HEADER_NAME.test(name)) {
        throw new Error(
          `the forward "${input.name}" has a header name that is not [A-Za-z0-9-]{1,64}: ${name}`,
        );
      }
      if (RESERVED_HEADERS.includes(name.toLowerCase())) {
        throw new Error(
          `the forward "${input.name}" may not set the header "${name}": the delivery sets it`,
        );
      }
      if (/\r|\n|\0/.test(header)) {
        throw new Error(`the forward "${input.name}" has a line break in the header "${name}"`);
      }
    }
    return {
      name: input.name,
      to: input.to,
      match: input.match ?? {},
      as,
      secrets,
      timeoutSeconds: input.timeoutSeconds ?? DEFAULT_FORWARD_SECONDS,
      headers,
    };
  });
}

/** Why a forward's target is refused; nothing when it is fine. */
export function forwardTargetRefusal(url: string, allowPrivate: boolean): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "not a URL";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "a forward's target is an http or https URL";
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return "a target is a URL with no user:pass@";
  }
  if (!privateAddress(parsed.hostname)) {
    return undefined;
  }
  if (loopbackAddress(parsed.hostname) || allowPrivate) {
    return undefined;
  }
  return `${parsed.hostname} is a private or link-local address: a target is loopback by default (--allow-private allows a private one)`;
}

/**
 * Why a target named by a host name is refused, once the name is resolved: every address it
 * resolves to must pass the rule a literal address passes (loopback, or public, or private with
 * `--allow-private`). A name is checked once, when the forwards are read; a name that changes its
 * address later is not caught (that would need the connection itself pinned to the address).
 */
export function resolvedTargetRefusal(
  hostname: string,
  addresses: readonly string[],
  allowPrivate: boolean,
): string | undefined {
  if (addresses.length === 0) {
    return `${hostname} does not resolve`;
  }
  const refused = addresses.find(
    (address) => privateAddress(address) && !loopbackAddress(address) && !allowPrivate,
  );
  return refused === undefined
    ? undefined
    : `${hostname} resolves to ${refused}, a private or link-local address: a target is loopback by default (--allow-private allows a private one)`;
}

/** The host name a target's URL names, or nothing when it names an address (no lookup needed). */
export function targetHostName(url: string): string | undefined {
  const { hostname } = new URL(url);
  return /^\d+\.\d+\.\d+\.\d+$/.test(hostname) || hostname.startsWith("[") ? undefined : hostname;
}

/** The forwards that take this event, by the gateway's own route globs. */
export function forwardsThatMatch(
  forwards: readonly Forward[],
  event: Pick<BriefkastenEvent, "source" | "event" | "target">,
): readonly Forward[] {
  return forwards.filter((forward) => routeMatches({ match: forward.match }, event));
}

/** What a forward sends: where, the body, and every header. */
export interface ForwardRequest {
  readonly url: string;
  readonly body: string;
  readonly headers: Readonly<Record<string, string>>;
}

/** The body a forward posts: a push endpoint's delivery, or the event as `listen` prints it. */
export function forwardBodyOf(forward: Forward, event: BriefkastenEvent): string {
  return forward.as === "raw" ? JSON.stringify(event) : JSON.stringify(webhookPayload(event));
}

/**
 * The request a forward sends for an event. A standard-webhooks forward is signed with every
 * secret, newest first, at this attempt's time, over the exact body; a raw forward is not signed.
 */
export async function forwardRequestOf(
  forward: Forward,
  event: BriefkastenEvent,
  attempt: { readonly now: number; readonly userAgent: string },
): Promise<ForwardRequest> {
  const body = forwardBodyOf(forward, event);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": attempt.userAgent,
    [FORWARD_HEADERS.source]: event.source,
    [FORWARD_HEADERS.event]: event.event,
    [FORWARD_HEADERS.project]: event.project,
    [FORWARD_HEADERS.target]: event.target,
    [FORWARD_HEADERS.forward]: forward.name,
  };
  if (forward.as === "standard-webhooks") {
    Object.assign(
      headers,
      await signWebhook(
        { secrets: forward.secrets },
        { id: event.id, timestamp: Math.floor(attempt.now / 1000), payload: body },
      ),
    );
  }
  return { url: forward.to, body, headers: { ...headers, ...forward.headers } };
}

/** Every problem a zod parse found, one per line, naming the field. */
function issuesOf(error: z.ZodError): string {
  return error.issues
    .map(
      (issue) => `${issue.path.length === 0 ? "forwards" : issue.path.join(".")}: ${issue.message}`,
    )
    .join("; ");
}
