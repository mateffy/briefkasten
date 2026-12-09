import type { DeliveryPolicy, EndpointView, EventSummary } from "briefkasten";
import type { Io } from "./deps";
import type { Field } from "./ops";
import { table } from "./output";
import { printer, type Group } from "./print";

/** The commands of delivery: a subscriber's status, and the dead letters. */

/** A delivery policy in a few words: `one, sticky {target}, prefetch 10, receipts 30s ×5`. */
export function policyLine(policy: DeliveryPolicy): string {
  const parts: string[] = [policy.mode];
  if (policy.mode === "one") {
    parts.push(
      policy.strategy.kind === "sticky" ? `sticky ${policy.strategy.key}` : policy.strategy.kind,
    );
    if (policy.prefetch !== null) {
      parts.push(`prefetch ${policy.prefetch}`);
    }
  }
  parts.push(
    policy.receipts === null
      ? "no receipts"
      : `receipts ${policy.receipts.timeoutSeconds}s ×${policy.receipts.attempts}${policy.receipts.errors ? "" : " (no errors)"}`,
  );
  return parts.join(", ");
}

/** Where a push subscriber's events go, and whether they do: `POSTs to https://… (disabled: …)`. */
export function endpointLine(endpoint: EndpointView): string {
  const state =
    endpoint.status === "active"
      ? ""
      : ` (disabled since ${endpoint.disabledAt ?? "-"}: ${endpoint.disabledReason ?? "-"})`;
  return `POSTs to ${endpoint.url}${state}`;
}

/** What a command that made a push endpoint secret prints: the secret, once. */
export function showEndpointSecret(secret: string | null, io: Io): void {
  if (secret !== null) {
    io.out(`  signing secret: ${secret}`);
    io.out("  The signing secret is shown only now: the endpoint verifies with it.");
  }
}

/** An event's outcomes in a few words: `2 done, 1 failed, 1 dead`. */
export function statusLine(deliveries: EventSummary["deliveries"]): string {
  const parts = (
    [
      ["delivered", deliveries.delivered],
      ["done", deliveries.done],
      ["failed", deliveries.failed],
      ["pending", deliveries.pending],
      ["dead-lettered", deliveries.dead],
    ] as const
  )
    .filter(([, count]) => count > 0)
    .map(([name, count]) => `${count} ${name}`);
  return parts.length === 0 ? "no deliveries" : parts.join(", ");
}

/** Which dead letters a replay or drop takes: the subscriber, and ids or `--all`. */
const deadLetterFields: readonly Field[] = [
  { arg: "ids", description: "Event ids, comma-separated", kind: "positional" },
  { arg: "subscriber", description: "The subscriber (required)", kind: "string" },
  { arg: "all", description: "Every dead letter of the subscriber", kind: "boolean" },
];

function selection(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { ids, ...rest } = input;
  return typeof ids === "string"
    ? { ...rest, ids: ids.split(",").filter((each) => each !== "") }
    : rest;
}

/** A failure rate as a percentage, `-` without outcomes. */
function rate(value: number | null): string {
  return value === null ? "-" : `${Math.round(value * 100)}%`;
}

/** `briefkasten subscriber …` */
export const SUBSCRIBER_GROUP = {
  description: "Subscribers: how their instances share events, and how delivery goes",
  specs: [
    {
      name: "status",
      op: "delivery.status",
      description:
        "A subscriber's connected instances and what each has in flight, its backlog, retries, dead letters and error rate",
      fields: [{ arg: "subscriber", description: "The subscriber's name", kind: "positional" }],
      print: printer("delivery.status", (output, io) => {
        io.out(`${output.subscriber}: ${policyLine(output.delivery)}`);
        if (output.endpoint !== null) {
          io.out(`  ${endpointLine(output.endpoint)}`);
        }
        for (const line of table(
          output.instances.map((each) => [
            each.instance,
            `${each.inFlight} in flight`,
            `since ${each.connectedAt}`,
            each.lastReceiptAt === null ? "no receipt yet" : `last receipt ${each.lastReceiptAt}`,
          ]),
        )) {
          io.out(`  ${line}`);
        }
        if (output.instances.length === 0 && output.endpoint === null) {
          io.out("  no instance connected");
        }
        io.out(
          `  backlog ${output.backlog ?? "-"}, parked ${output.parked}, retrying ${output.retrying}, dead ${output.dead}`,
        );
        io.out(
          `  failure rate: ${rate(output.errorRate.lastHour.rate)} last hour, ${rate(output.errorRate.lastDay.rate)} last 24 hours`,
        );
      }),
    },
    {
      name: "enable",
      op: "subscribers.enableEndpoint",
      description:
        "POST to a subscriber's endpoint again after it answered 410 Gone: what waited goes out",
      fields: [{ arg: "subscriber", description: "The subscriber's name", kind: "positional" }],
      print: printer("subscribers.enableEndpoint", (output, io) => {
        io.out(
          `${output.enabled ? "enabled" : "was not disabled"}: ${endpointLine(output.endpoint)}`,
        );
      }),
    },
    {
      name: "verify",
      op: "subscribers.verifyEndpoint",
      description:
        "Check that a subscriber's endpoint answers a Standard Webhooks challenge with its secret",
      fields: [{ arg: "subscriber", description: "The subscriber's name", kind: "positional" }],
      print: printer("subscribers.verifyEndpoint", (output, io) => {
        io.out(output.verified ? "verified" : `not verified: ${output.error ?? "-"}`);
      }),
    },
  ],
} as const satisfies Group;

/** `briefkasten dead-letters …` */
export const DEAD_LETTERS_GROUP = {
  description: "Dead letters: events whose attempts are used up",
  specs: [
    {
      name: "list",
      op: "deadLetters.list",
      description: "The dead letters, newest first",
      fields: [
        { arg: "subscriber", description: "Only this subscriber's", kind: "string" },
        { arg: "limit", description: "At most this many (1–200)", kind: "string" },
        { arg: "before", description: "Older than this event id", kind: "string" },
      ],
      print: printer("deadLetters.list", (output, io) => {
        for (const each of output.deadLetters) {
          io.out(
            `${each.id} ${each.subscriber} ${each.event.source}:${each.event.event} died ${each.diedAt} after ${each.attempts} attempt(s)${each.key === null ? "" : ` (key ${each.key}: later events went on)`}`,
          );
          if (each.lastError !== null) {
            io.out(
              `  ${each.lastError.type === undefined ? "" : `${each.lastError.type}: `}${each.lastError.message}`,
            );
            if (each.lastError.stack !== undefined) {
              io.out(each.lastError.stack.replaceAll(/^/gm, "  "));
            }
          }
        }
        if (output.deadLetters.length === 0) {
          io.out("no dead letters");
        }
        if (output.next !== null) {
          io.out(`more: --before ${output.next}`);
        }
      }),
    },
    {
      name: "replay",
      op: "deadLetters.replay",
      description: "Deliver dead letters again, from attempt 1: event ids (commas) or --all",
      fields: deadLetterFields,
      prepare: selection,
      print: printer("deadLetters.replay", (output, io) => {
        io.out(`replaying ${output.replayed} dead letter(s)`);
      }),
    },
    {
      name: "drop",
      op: "deadLetters.drop",
      description: "Drop dead letters for good: event ids (commas) or --all",
      fields: deadLetterFields,
      prepare: selection,
      print: printer("deadLetters.drop", (output, io) => {
        io.out(`dropped ${output.dropped} dead letter(s)`);
      }),
    },
  ],
} as const satisfies Group;

/**
 * What an event's line adds after its target: unverified, held, test, and its outcomes. A stream's
 * event has only `test`; a stored one has them all.
 */
export function marks(event: {
  readonly verification?: { readonly ok: boolean };
  readonly held?: boolean;
  readonly test?: boolean | undefined;
  readonly deliveries?: Pick<EventSummary["deliveries"], "failed" | "dead" | "done">;
}): string {
  const outcomes = event.deliveries;
  const outcome =
    outcomes === undefined
      ? ""
      : `${outcomes.done > 0 ? ` ✓${outcomes.done}` : ""}${outcomes.failed > 0 ? ` ✗${outcomes.failed}` : ""}${outcomes.dead > 0 ? ` ☠${outcomes.dead}` : ""}`;
  return `${event.verification?.ok === false ? " (unverified)" : ""}${event.held === true ? " (held)" : ""}${event.test === true ? " (test)" : ""}${outcome}`;
}

/** `briefkasten event …`: one event with every attempt, or a redelivery. */
export const EVENT_GROUP = {
  description: "One event: its details, or a redelivery",
  specs: [
    {
      name: "show",
      op: "events.get",
      description: "An event with its deliveries: every attempt, its instance, outcome and error",
      fields: [{ arg: "id", description: "The event's id", kind: "positional" }],
      print: printer("events.get", (output, io) => {
        io.out(
          `${output.id} ${output.project}/${output.source} ${output.event} ${output.target ?? "-"}${marks(output)}`,
        );
        io.out(`  at ${output.at}, ${output.sizeBytes} bytes; ${statusLine(output.deliveries)}`);
        for (const line of table(
          output.deliveryLog.map((each) => [
            each.subscriber,
            `#${each.attempt}`,
            each.instance ?? "-",
            each.status,
            each.durationMs === null ? "-" : `${each.durationMs} ms`,
            each.at,
            each.error?.message ?? "",
          ]),
        )) {
          io.out(`  ${line}`);
        }
        const failed = output.deliveryLog.findLast((each) => each.error !== null)?.error;
        if (failed !== undefined && failed !== null) {
          io.out(
            `last error: ${failed.type === undefined ? "" : `${failed.type}: `}${failed.message}`,
          );
          if (failed.stack !== undefined) {
            io.out(failed.stack);
          }
        }
      }),
    },
    {
      name: "redeliver",
      op: "events.redeliver",
      description:
        "Send an event again: to every connection of a subscriber in mode all, to one instance in mode one",
      fields: [
        { arg: "id", description: "The event's id", kind: "positional" },
        { arg: "subscriber", description: "Only to this subscriber", kind: "string" },
      ],
      // 0 is no error: in mode one the event goes out when an instance connects; in mode all a
      // server that reconnects with `since` collects it. With receipts it is tracked as ever.
      print: printer("events.redeliver", (output, io) =>
        io.out(
          output.queued === 0
            ? "no instance is connected right now; the event is kept: in mode one it goes out when an instance connects, in mode all when a server reconnects with since"
            : `sent again to ${output.queued} connected instance${output.queued === 1 ? "" : "s"}`,
        ),
      ),
    },
  ],
} as const satisfies Group;
