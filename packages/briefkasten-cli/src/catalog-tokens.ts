import { ManagementScope } from "briefkasten";
import { endpointLine, policyLine, showEndpointSecret } from "./catalog-delivery";
import { grace, onlyProject, withGrace } from "./catalog-fields";
import { table } from "./output";
import { deleted, printer, type Group } from "./print";

/** `briefkasten token …`: subscribers (a stream, or an endpoint the gateway POSTs to) and managers. */

/** `--endpoint <url>` as the API's `endpoint: { url }`, `--remove-endpoint` as `endpoint: null`. */
function withEndpoint(input: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { endpoint, "remove-endpoint": remove, ...rest } = input;
  if (remove === true) {
    return { ...rest, endpoint: null };
  }
  return typeof endpoint === "string" ? { ...rest, endpoint: { url: endpoint } } : rest;
}

export const TOKEN_GROUP = {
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
          arg: "endpoint",
          description:
            "A subscriber's URL the gateway POSTs each event to, signed per Standard Webhooks, instead of a stream",
          kind: "string",
        },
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
      prepare: (input): Record<string, unknown> => ({
        kind: "subscriber",
        ...withEndpoint(input),
      }),
      print: printer("tokens.create", (output, io) => {
        if (output.kind === "subscriber") {
          io.out(
            `subscriber token ${output.name}${output.project === null ? "" : ` (project ${output.project})`}`,
          );
          io.out(`  ${output.token}`);
          if (output.streamUrl !== null) {
            io.out(`  connects out to ${output.streamUrl}`);
          }
          if (output.endpoint !== null) {
            io.out(`  ${endpointLine(output.endpoint)}`);
          }
          showEndpointSecret(output.endpointSecret, io);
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
                  policyLine(each.delivery),
                  each.endpoint === null ? "stream" : endpointLine(each.endpoint),
                ]
              : [each.id, each.name, each.kind, "*", each.scopes.join(","), "-", "-"],
          ),
        )) {
          io.out(line);
        }
      }),
    },
    {
      name: "update",
      op: "tokens.update",
      description: `Change a subscriber's endpoint or its secret (the old one keeps verifying for --grace), or its delivery policy: --params '{"delivery":{"mode":"one","strategy":{"kind":"round-robin"},"prefetch":10,"receipts":{"timeoutSeconds":30,"attempts":5,"backoff":{"kind":"exponential","initialSeconds":5,"maxSeconds":600},"errors":true}}}'`,
      fields: [
        { arg: "id", description: "The subscriber's id (`token ls`)", kind: "positional" },
        {
          arg: "endpoint",
          description: "The URL the gateway POSTs each event to (a new secret when it had none)",
          kind: "string",
        },
        {
          arg: "remove-endpoint",
          description: "Take the endpoint away: the subscriber connects out again",
          kind: "boolean",
        },
        {
          arg: "rotate-secret",
          field: "rotateSecret",
          description: "Give the endpoint a new signing secret; prints it once",
          kind: "boolean",
        },
        grace,
      ],
      prepare: (input): Record<string, unknown> => withEndpoint(withGrace(input)),
      print: printer("tokens.update", (output, io) => {
        io.out(`${output.name}: ${policyLine(output.delivery)}`);
        io.out(`  ${output.endpoint === null ? "connects out" : endpointLine(output.endpoint)}`);
        showEndpointSecret(output.endpointSecret, io);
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
} as const satisfies Group;
