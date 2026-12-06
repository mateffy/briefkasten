import { DEFAULT_PROJECT, ManagementScope, type EventSummary, type SourceView } from "briefkasten";
import type { Io } from "./deps";
import type { Field, OpSpec } from "./ops";
import { TENANT_GROUP } from "./catalog-tenants";
import { table } from "./output";
import { deleted, legalNote, printer, type Group } from "./print";
import { durationOf } from "./values";

/**
 * The management commands, as specs over the API's operations: `project add`, `source add`,
 * `token create`, … Each says which operation it calls, how its arguments fill the input, and
 * how its answer reads for a person.
 */

function showSource(source: SourceView & { readonly secret: string | null }, io: Io): void {
  io.out(`source ${source.project}/${source.name} (${source.adapter})`);
  io.out(`  hook URL: ${source.hookUrl}`);
  if (source.secret !== null) {
    io.out(`  secret:   ${source.secret}`);
    io.out("  The secret is shown only now: paste it into the provider's webhook settings.");
  }
}

const MS_PER_SECOND = 1000;

/** How long a rotated-out secret keeps verifying: `--grace 1h`, or `0` to drop it now. */
const grace: Field = {
  arg: "grace",
  description: "How long the old secrets keep verifying, e.g. 1h, or 0 (default: 1d)",
  kind: "string",
};

/** `--grace` as the API's `graceSeconds`. */
function withGrace(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { grace: given, ...rest } = input;
  if (typeof given !== "string") {
    return rest;
  }
  const seconds = given === "0" ? 0 : Math.round(durationOf(given, "grace") / MS_PER_SECOND);
  return { ...rest, graceSeconds: seconds };
}

/** The project a command acts on; the API takes the tenant's default project when none is given. */
const project: Field = {
  arg: "project",
  description: `The project (default: ${DEFAULT_PROJECT}, which every tenant has)`,
  kind: "string",
};
/** Only this project's: every project's when none is given. */
const onlyProject: Field = {
  arg: "project",
  description: "Only this project (default: every project)",
  kind: "string",
};

export const GROUPS = {
  project: {
    description: "Projects: groups of sources",
    specs: [
      {
        name: "add",
        op: "projects.create",
        description: "Create a project",
        fields: [{ arg: "name", description: "The project's name", kind: "positional" }],
        print: printer("projects.create", (output, io) => io.out(`project ${output.name} created`)),
      },
      {
        name: "ls",
        op: "projects.list",
        description: "List the projects",
        print: printer("projects.list", (output, io) => {
          for (const line of table(
            output.projects.map((each) => [each.name, `${each.sources} source(s)`]),
          )) {
            io.out(line);
          }
        }),
      },
      {
        name: "rm",
        op: "projects.delete",
        description: "Delete a project and its sources",
        fields: [{ arg: "project", description: "The project", kind: "positional" }],
        print: deleted("project"),
      },
    ],
  },
  source: {
    description: "Sources: one webhook sender each",
    specs: [
      {
        name: "add",
        op: "sources.create",
        description: "Add a source; prints its hook URL and its secret, once",
        fields: [
          { arg: "adapter", description: "The adapter, e.g. github", kind: "positional" },
          project,
          {
            arg: "name",
            description: "The source's name (default: the adapter's)",
            kind: "string",
          },
          {
            arg: "option",
            field: "options",
            description: "An adapter option, key=value (repeatable)",
            kind: "options",
          },
          {
            arg: "secret",
            description:
              "A secret the provider made, or your own of 16 characters or more (default: generated)",
            kind: "string",
          },
        ],
        print: printer("sources.create", showSource),
      },
      {
        name: "test",
        op: "sources.test",
        description:
          "Send a sample delivery through a source, marked as a test (see source samples)",
        fields: [
          { arg: "source", description: "The source", kind: "positional" },
          project,
          {
            arg: "event",
            description: "The sample's event (default: the adapter's first)",
            kind: "string",
          },
        ],
        print: printer("sources.test", (output, io) => {
          const { event } = output;
          io.out(`sent ${event.event} through ${event.project}/${event.source}: ${event.id}`);
          io.out(
            event.verification.ok
              ? `  verified (${event.verification.method}), delivered to ${event.deliveries.delivered} listener(s)`
              : `  refused: ${event.verification.reason ?? "verification failed"}`,
          );
        }),
      },
      {
        name: "ls",
        op: "sources.list",
        description: "List a project's sources and their hook URLs",
        fields: [project],
        print: printer("sources.list", (output, io) => {
          for (const line of table(
            output.sources.map((each) => [
              `${each.project}/${each.name}`,
              each.adapter,
              each.hookUrl,
            ]),
          )) {
            io.out(line);
          }
        }),
      },
      {
        name: "set",
        op: "sources.update",
        description:
          "Change a source's options or set a new secret (the old one keeps verifying for --grace)",
        fields: [
          { arg: "source", description: "The source", kind: "positional" },
          project,
          {
            arg: "option",
            field: "options",
            description: "An adapter option, key=value (repeatable)",
            kind: "options",
          },
          { arg: "secret", description: "The new secret", kind: "string" },
          grace,
        ],
        prepare: withGrace,
        print: printer("sources.update", showSource),
      },
      {
        name: "rotate",
        op: "sources.update",
        description:
          "Generate a new secret for a source; prints it once. The old one keeps verifying for --grace",
        fields: [{ arg: "source", description: "The source", kind: "positional" }, project, grace],
        fixed: { rotateSecret: true },
        prepare: withGrace,
        print: printer("sources.update", showSource),
      },
      {
        name: "rm",
        op: "sources.delete",
        description: "Remove a source",
        fields: [{ arg: "source", description: "The source", kind: "positional" }, project],
        print: deleted("source"),
      },
    ],
  },
  route: {
    description: "Routes: which subscribers get which events",
    specs: [
      {
        name: "ls",
        op: "routes.get",
        description: "A project's routes",
        fields: [project],
      },
      {
        name: "set",
        op: "routes.put",
        description: `Replace a project's routes: --params '{"routes":[{"match":{"event":"push"},"to":["ci"]}]}'`,
        fields: [project],
      },
    ],
  },
  token: {
    description: "Tokens: subscribers and managers",
    specs: [
      {
        name: "create",
        op: "tokens.create",
        description: "Create a token; prints it once",
        fields: [
          { arg: "name", description: "The token's name", kind: "string" },
          {
            arg: "kind",
            description:
              "subscriber (default: a client that connects out) or management (the CLI, CI)",
            kind: "string",
          },
          onlyProject,
          {
            arg: "filter",
            field: "filters",
            description: "A subscriber's pattern (repeatable): source:event or the full address",
            kind: "list",
          },
          {
            arg: "scope",
            field: "scopes",
            description: `A management token's scope (repeatable): ${ManagementScope.options.join(", ")}; default read`,
            kind: "list",
          },
        ],
        prepare: (input): Record<string, unknown> => ({ kind: "subscriber", ...input }),
        print: printer("tokens.create", (output, io) => {
          if (output.kind === "subscriber") {
            io.out(
              `subscriber token ${output.name}${output.project === null ? "" : ` (project ${output.project})`}`,
            );
            io.out(`  ${output.token}`);
            io.out(`  connects out to ${output.streamUrl}`);
          } else {
            io.out(`management token ${output.name} (${output.scopes.join(", ")})`);
            io.out(`  ${output.token}`);
          }
          io.out("  The token is shown only now: store it where its client reads it.");
        }),
      },
      {
        name: "ls",
        op: "tokens.list",
        description: "List the tokens",
        print: printer("tokens.list", (output, io) => {
          for (const line of table(
            output.tokens.map((each) =>
              each.kind === "subscriber"
                ? [
                    each.id,
                    each.name,
                    each.kind,
                    each.project ?? "*",
                    each.filters.join(",") || "-",
                  ]
                : [each.id, each.name, each.kind, "*", each.scopes.join(",")],
            ),
          )) {
            io.out(line);
          }
        }),
      },
      {
        name: "rm",
        op: "tokens.delete",
        description: "Revoke a token",
        fields: [{ arg: "id", description: "The token's id (`token ls`)", kind: "positional" }],
        print: deleted("token"),
      },
    ],
  },
  event: {
    description: "One event: its details, or a redelivery",
    specs: [
      {
        name: "show",
        op: "events.get",
        description: "An event with its body, headers and deliveries",
        fields: [{ arg: "id", description: "The event's id", kind: "positional" }],
      },
      {
        name: "redeliver",
        op: "events.redeliver",
        description: "Send an event again to the connected subscribers",
        fields: [
          { arg: "id", description: "The event's id", kind: "positional" },
          { arg: "subscriber", description: "Only to this subscriber", kind: "string" },
        ],
        // 0 is no error: no subscriber is connected now, and one that connects later with
        // `since` still collects the event.
        print: printer("events.redeliver", (output, io) =>
          io.out(
            output.queued === 0
              ? "no subscriber is connected right now; the event is kept, and a server collects it when it connects with since"
              : `queued for ${output.queued} connected subscriber${output.queued === 1 ? "" : "s"}`,
          ),
        ),
      },
    ],
  },
  tenant: TENANT_GROUP,
} as const satisfies Readonly<Record<string, Group>>;

export const WHOAMI: OpSpec = {
  name: "whoami",
  op: "whoami",
  description: "Who the target says you are: account, tenant, plan, limits",
  print: printer("whoami", (output, io) => {
    const who = output.account?.email ?? `a ${output.principal.kind} token`;
    io.out(
      `${who} on ${output.tenant === null ? "every tenant" : `tenant ${output.tenant.id} (${output.tenant.status})`}`,
    );
    io.out(
      `instance: ${output.instance.kind}, ${output.instance.mode} mode${output.instance.url === "" ? "" : `, ${output.instance.url}`}`,
    );
    io.out(`plan: ${output.plan.name}; scopes: ${output.principal.scopes.join(", ")}`);
    if (output.billing) {
      io.out(`billing: briefkasten billing status`);
    }
    for (const line of legalNote(output.legal)) {
      io.out(line);
    }
  }),
};

export const USAGE: OpSpec = {
  name: "usage",
  op: "usage",
  description: "Counted usage, grouped (default: this month)",
  fields: [
    { arg: "from", description: "ISO date or time", kind: "string" },
    { arg: "to", description: "ISO date or time", kind: "string" },
    {
      arg: "by",
      description: "day, hour, project, source, event (repeatable or commas)",
      kind: "list",
    },
  ],
  print: printer("usage", (output, io) => {
    io.out(`${output.tenant}: ${output.from} – ${output.to}`);
    const rows = output.rows.map((row) => [
      [row.bucket, row.project, row.source, row.event]
        .filter((each) => each !== undefined)
        .join(" ") || "total",
      `${row.events} event(s)`,
      `${row.deliveries} delivered`,
      `${row.bytes} bytes`,
    ]);
    for (const line of table(rows)) {
      io.out(line);
    }
  }),
};

/** What an event's line adds after its target: unverified, held, test. */
export function marks(event: Pick<EventSummary, "verification" | "held" | "test">): string {
  return `${event.verification.ok ? "" : " (unverified)"}${event.held ? " (held)" : ""}${event.test ? " (test)" : ""}`;
}

export const EVENTS: OpSpec = {
  name: "events",
  op: "events.list",
  description: "Event history, newest first (--follow: new events as they arrive)",
  fields: [
    onlyProject,
    { arg: "source", description: "Only this source", kind: "string" },
    { arg: "event", description: "Only this event", kind: "string" },
    { arg: "limit", description: "At most this many (1–200)", kind: "string" },
    { arg: "before", description: "Older than this id (the previous page's next)", kind: "string" },
    { arg: "since", description: "Newer than this id", kind: "string" },
  ],
  print: printer("events.list", (output, io) => {
    for (const line of table(
      output.events.map((each) => [
        each.at,
        each.id,
        `${each.project}/${each.source}`,
        each.event,
        `${each.target ?? "-"}${marks(each)}`,
      ]),
    )) {
      io.out(line);
    }
    if (output.next !== null) {
      io.out(`more: --before ${output.next}`);
    }
  }),
};
