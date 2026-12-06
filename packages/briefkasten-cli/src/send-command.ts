import {
  DEFAULT_PROJECT,
  randomFields,
  recordOf,
  send,
  stringField,
  withValues,
  type DeliveryBuilder,
  type SourceView,
  type WebhookDelivery,
} from "briefkasten";
import type { CommandDef } from "citty";
import { withConnection } from "./connect";
import { buildersOf } from "./deliveries";
import type { Deps } from "./deps";
import { TARGET_ARGS, cliCommand, optionsOf, paramsOf, repeated, targetFlags, text } from "./ops";
import { guarded } from "./output";

/**
 * `briefkasten send <source>`: posts a real, signed delivery to a source's hook URL, as its
 * provider would: it goes through the receiver's verification end to end. The delivery is one of
 * the adapter's typed builders (`--event`), with values set (`--set pull_request.title=…`) or a
 * whole payload (`--json`). `--every 5s` keeps sending, `--count N` stops after N, and `--random`
 * picks random events with random repositories, numbers, titles and authors, to simulate traffic.
 *
 * It needs the source's secret: a local target's config has it; a remote target never shows it
 * again, so it is `--secret` there. `source test` is the other way: the gateway injects a sample
 * itself, no secret needed (what the dashboard and the MCP tools use).
 */

const UNITS: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };

/** `5s`, `500ms`, `2m`, `1h`: milliseconds. */
export function durationOf(given: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(given.trim());
  const unit = match === null ? undefined : UNITS[String(match[2])];
  if (match === null || unit === undefined || Number(match[1]) <= 0) {
    throw new Error(`--every takes a duration such as 5s, 500ms or 2m, not ${given}`);
  }
  return Number(match[1]) * unit;
}

function countOf(given: string | undefined): number | undefined {
  if (given === undefined) {
    return undefined;
  }
  const count = Number(given);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`--count takes a whole number of deliveries, not ${given}`);
  }
  return count;
}

interface Plan {
  readonly source: SourceView;
  readonly secret: string;
  readonly builders: ReadonlyMap<string, DeliveryBuilder>;
}

/** The repositories a source names in its options (`repos`), for random traffic. */
function reposOf(source: SourceView): string[] {
  const repos = source.options["repos"];
  return Array.isArray(repos) ? repos.filter((each) => typeof each === "string") : [];
}

/** The delivery to send next: the event asked for (or the first, or a random one), set up. */
function nextDelivery(
  deps: Deps,
  plan: Plan,
  record: Readonly<Record<string, unknown>>,
  values: Readonly<Record<string, unknown>>,
): WebhookDelivery {
  const random = record["random"] === true;
  const names = [...plan.builders.keys()];
  const asked = text(record, "event");
  const pick = random ? Math.floor(deps.random() * names.length) : 0;
  // An adapter always has a builder, so the pick names one.
  const name = asked ?? String(names[pick]);
  const build = plan.builders.get(name);
  if (build === undefined) {
    throw new Error(
      `${plan.source.adapter} has no event ${name} to send (it has: ${names.join(", ")})`,
    );
  }
  const built = build(random ? randomFields(deps.random, reposOf(plan.source)) : {});
  const json = text(record, "json");
  const whole = json === undefined ? built : { ...built, payload: paramsOf(json) };
  return withValues(whole, values);
}

export function sendCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: {
      name: "send",
      description: "Post a real signed delivery to a source's hook URL (or simulate traffic)",
    },
    args: {
      ...TARGET_ARGS,
      source: { type: "positional", required: true, description: "The source's name" },
      project: { type: "string", description: `The project (default: ${DEFAULT_PROJECT})` },
      event: {
        type: "string",
        description: "The event, e.g. pull_request.opened (default: the first)",
      },
      set: { type: "string", description: "Set a payload value: path=value (repeatable)" },
      json: { type: "string", description: "The whole payload, as JSON" },
      secret: {
        type: "string",
        description: "The source's secret (a remote target never shows it)",
      },
      url: { type: "string", description: "Post here instead of the source's hook URL" },
      every: { type: "string", description: "Keep sending, e.g. every 5s" },
      count: { type: "string", description: "Stop after this many deliveries" },
      random: { type: "boolean", description: "Random events and fields, to simulate traffic" },
    },
    run: async ({ args, rawArgs }) => {
      const record = recordOf(args);
      await guarded(deps.io, false, async () => {
        const project = text(record, "project") ?? DEFAULT_PROJECT;
        const name = stringField(record, "source");
        const every = text(record, "every");
        const pause = every === undefined ? undefined : durationOf(every);
        const count = countOf(text(record, "count")) ?? (pause === undefined ? 1 : undefined);
        const values = optionsOf(repeated(rawArgs, "set"), "set");
        const plan = await withConnection(deps, targetFlags(record), async (connection) => {
          const { sources } = await connection.caller.call("sources.list", { project });
          const source = sources.find((each) => each.name === name);
          if (source === undefined) {
            throw new Error(`no source ${name} in project ${project}`);
          }
          const secret = text(record, "secret") ?? (await connection.secret(project, name));
          if (secret === undefined) {
            throw new Error(
              `the target does not show ${name}'s secret: pass it with --secret (or use \`briefkasten source test\`, which needs none)`,
            );
          }
          return { source, secret, builders: buildersOf(source.adapter) };
        });
        const url = text(record, "url") ?? plan.source.hookUrl;
        const stopped = deps.stopped();
        let failed = 0;
        for (let sent = 0; ; sent += 1) {
          if ((count !== undefined && sent >= count) || stopped.aborted) {
            break;
          }
          if (sent > 0 && pause !== undefined) {
            await deps.sleep(pause);
          }
          const delivery = nextDelivery(deps, plan, record, values);
          const result = await send({
            url,
            secret: plan.secret,
            delivery,
            fetch: deps.fetch,
            now: deps.now,
          });
          if (!result.ok) {
            failed += 1;
          }
          deps.io.out(
            `${result.ok ? "sent" : "refused"} ${delivery.adapter} ${delivery.event} to ${url}: ${result.status}${result.ok ? "" : ` ${result.body}`}`,
          );
        }
        if (failed > 0) {
          throw new Error(`${failed} deliver${failed === 1 ? "y was" : "ies were"} refused`);
        }
      });
    },
  });
}
