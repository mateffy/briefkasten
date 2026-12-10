import {
  deliveryAnswer,
  forwardRequestOf,
  forwardsThatMatch,
  messageOf,
  PUSH_JITTER,
  PUSH_SCHEDULE_SECONDS,
  type BriefkastenEvent,
  type Delivered,
  type Forward,
} from "briefkasten";
import type { Deps } from "./deps";
import type { Forwarding } from "./forward-targets";
import type { Notice } from "./output";

/**
 * Forward mode: a listener hands its events to HTTP targets instead of printing them. The pure
 * shape (the file, what a forward may say, which forwards take an event, the request, what an
 * answer means) is `briefkasten`'s, and which targets a run has is `./forward-targets.ts`; this is the
 * sending: the fetch, the timeout, the retries, and the status lines.
 *
 * With receipts (`--ack`, the default) the gateway owns retries: this sends one `done` when every
 * selected forward accepted and one `failed` otherwise, and the gateway redelivers. With
 * `--no-ack` there is no gateway retry, so this retries on the first waits of the Standard
 * Webhooks schedule and then gives the event up as dead: at most once.
 */

/**
 * The waits between a forward's attempts without receipts: the Standard Webhooks schedule's first
 * three (5 s, 5 min, 30 min). Events are forwarded one at a time, in order, so a longer schedule
 * would hold every later event for days behind one target that is down.
 */
export const NO_ACK_WAITS_SECONDS: readonly number[] = PUSH_SCHEDULE_SECONDS.slice(0, 3);

/** One forward's answer for an event: nothing when it accepted, else what to say and when to retry. */
interface Outcome {
  readonly error?: string;
  readonly retryIn?: number;
}

/** Forwards an event to every forward that takes it, and settles the delivery on the outcome. */
export async function forwardEvent(
  deps: Deps,
  forwarding: Forwarding,
  delivered: Delivered<BriefkastenEvent>,
  notice: Notice,
): Promise<void> {
  const { event } = delivered;
  const { tally } = forwarding;
  tally.seen += 1;
  const matching = forwardsThatMatch(forwarding.forwards, event);
  if (matching.length === 0) {
    if (forwarding.verbose) {
      notice("forward", `no forward takes ${event.id} ${event.source}:${event.event}`, {
        event: event.id,
      });
    }
    tally.skipped += 1;
    delivered.ack();
    return;
  }
  const selected = matching.filter((forward) => !forwarding.disabled.has(forward.name));
  // An event for forwards that turned themselves off fails: with receipts it ends a dead letter,
  // which can be replayed once the target is back, rather than being taken as delivered.
  const outcomes: readonly Outcome[] =
    selected.length === 0
      ? [
          {
            error: `every forward that takes it answered 410 Gone during this run: ${namesOf(matching)}`,
          },
        ]
      : await Promise.all(
          selected.map((forward) => attemptAll(deps, forwarding, forward, delivered, notice)),
        );
  const failed = outcomes.find((outcome) => outcome.error !== undefined);
  if (failed === undefined) {
    tally.forwarded += 1;
    delivered.ack();
    return;
  }
  tally.failed += 1;
  if (selected.length === 0) {
    line(
      forwarding,
      notice,
      `forward ${event.id} ${event.source}:${event.event}: ${String(failed.error)}`,
      {
        event: event.id,
        failed: true,
      },
    );
  }
  delivered.nack({
    error: failed.error,
    ...(failed.retryIn === undefined ? {} : { retryIn: failed.retryIn }),
  });
}

/** The line a run ends with: how many events it forwarded, and which forwards are off. */
export function forwardSummary(forwarding: Forwarding, notice: Notice): void {
  const { tally } = forwarding;
  const off = [...forwarding.disabled];
  notice(
    "summary",
    `forwarded ${String(tally.forwarded)} of ${String(tally.seen)} events: ${String(tally.failed)} failed, ${String(tally.skipped)} taken by no forward, ${String(tally.dead)} dead${off.length === 0 ? "" : `; off: ${off.join(", ")}`}`,
    { ...tally, disabled: off },
  );
}

function namesOf(forwards: readonly Forward[]): string {
  return forwards.map((forward) => forward.name).join(", ");
}

/** One forward's attempts: once with receipts, or with the listener's own retries without them. */
async function attemptAll(
  deps: Deps,
  forwarding: Forwarding,
  forward: Forward,
  delivered: Delivered<BriefkastenEvent>,
  notice: Notice,
): Promise<Outcome> {
  const { event } = delivered;
  // A revoked delivery, and the person stopping the listener, both end the attempts.
  const signal = AbortSignal.any([delivered.signal, deps.stopped()]);
  const waits = forwarding.noAck ? NO_ACK_WAITS_SECONDS : [];
  let outcome = await send(deps, forwarding, forward, event, signal, notice, 1);
  for (const [index, wait] of waits.entries()) {
    if (outcome.error === undefined || forwarding.disabled.has(forward.name) || signal.aborted) {
      break;
    }
    // The schedule, moved by ±10% so a fleet of listeners does not return at once.
    const jittered = wait * 1000 * (1 + PUSH_JITTER * (deps.random() * 2 - 1));
    if (forwarding.verbose) {
      notice("forward", `  retrying ${forward.name} in ${String(Math.round(jittered / 1000))}s`, {
        target: forward.name,
        event: event.id,
        retryInMs: Math.round(jittered),
      });
    }
    await deps.sleep(Math.round(jittered), signal);
    outcome = await send(deps, forwarding, forward, event, signal, notice, index + 2);
  }
  if (forwarding.noAck && outcome.error !== undefined) {
    forwarding.tally.dead += 1;
    notice("dead", `forward ${forward.name} gave up on ${event.id}: ${outcome.error}`, {
      target: forward.name,
      event: event.id,
      error: outcome.error,
    });
  }
  return outcome;
}

/** One POST to one forward, with its timeout, and the line that says how it went. */
async function send(
  deps: Deps,
  forwarding: Forwarding,
  forward: Forward,
  event: BriefkastenEvent,
  signal: AbortSignal,
  notice: Notice,
  attempt: number,
): Promise<Outcome> {
  const started = deps.now();
  const request = await forwardRequestOf(forward, event, {
    now: started,
    userAgent: `briefkasten/${deps.version}`,
  });
  const timeout = deps.timeout(forward.timeoutSeconds * 1000);
  const fields = {
    event: event.id,
    source: event.source,
    event_name: event.event,
    target: forward.name,
    attempt,
  };
  const said = `forward ${event.id} ${event.source}:${event.event} -> ${forward.name}`;
  let response: Response;
  try {
    response = await deps.fetch(
      new Request(request.url, {
        method: "POST",
        headers: request.headers,
        body: request.body,
        // A redirect is a failure: the answer has to come from the target itself.
        redirect: "manual",
        signal: AbortSignal.any([signal, timeout]),
      }),
    );
  } catch (error) {
    const ms = deps.now() - started;
    const timedOut = timeout.aborted;
    const message = timedOut
      ? `forward ${forward.name}: timed out after ${String(forward.timeoutSeconds)}s`
      : `forward ${forward.name}: ${messageOf(error)}`;
    line(forwarding, notice, `${said} ${timedOut ? "timed out" : "failed"} ${String(ms)}ms`, {
      ...fields,
      ms,
      failed: true,
    });
    verbose(forwarding, notice, request.headers, request.url, message);
    return { error: message };
  }
  const answer = await deliveryAnswer(response, deps.now());
  const ms = deps.now() - started;
  const status = String(answer.status);
  if (answer.ok) {
    line(forwarding, notice, `${said} ${status} ${String(ms)}ms`, {
      ...fields,
      status: answer.status,
      ms,
    });
    return {};
  }
  if (answer.gone) {
    forwarding.disabled.add(forward.name);
    notice("forward", `forward ${forward.name} answered 410 Gone: it is off for this run`, {
      target: forward.name,
      status: answer.status,
    });
  }
  line(forwarding, notice, `${said} ${status} ${String(ms)}ms (failed)`, {
    ...fields,
    status: answer.status,
    ms,
    failed: true,
  });
  verbose(forwarding, notice, request.headers, request.url, answer.head ?? "");
  const why = answer.redirect
    ? `HTTP ${status}, a redirect: redirects are not followed`
    : `HTTP ${status}${answer.head === undefined ? "" : `: ${answer.head}`}`;
  return {
    error: `forward ${forward.name}: ${why}`,
    ...(answer.retryIn === undefined ? {} : { retryIn: answer.retryIn }),
  };
}

/** A `forward` line, unless `--quiet` asked for only the errors. */
function line(
  forwarding: Forwarding,
  notice: Notice,
  words: string,
  fields: Record<string, unknown>,
): void {
  if (!forwarding.quiet) {
    notice("forward", words, fields);
  }
}

/**
 * With `--verbose`, where the request went (no query string, which may hold a token), the
 * headers' names (never a value) and the answer's head.
 */
function verbose(
  forwarding: Forwarding,
  notice: Notice,
  headers: Readonly<Record<string, string>>,
  url: string,
  answer: string,
): void {
  if (!forwarding.verbose) {
    return;
  }
  const { origin, pathname } = new URL(url);
  const where = `${origin}${pathname}`;
  notice("forward", `  ${where} (headers: ${Object.keys(headers).join(", ")}) ${answer}`, {
    url: where,
    headers: Object.keys(headers),
    answer,
  });
}
