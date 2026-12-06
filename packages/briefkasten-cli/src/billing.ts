import { recordOf } from "briefkasten";
import type { CommandDef } from "citty";
import { withConnection, type Connection } from "./connect";
import type { Deps } from "./deps";
import { TARGET_ARGS, targetFlags, text, cliCommand } from "./ops";
import { guarded, pretty } from "./output";

/**
 * `briefkasten billing …`: only on a target whose `whoami` says it bills (the hosted service).
 * The gateway itself never bills. It calls the target's `GET /api/v1/billing`, and
 * `POST /api/v1/billing/checkout { plan? }` answering `{ url }`, a page to pay on.
 */

async function billingUrl(connection: Connection): Promise<string> {
  const who = await connection.caller.call("whoami", {});
  if (!who.billing || connection.target.kind !== "remote") {
    throw new Error("this target does not offer billing");
  }
  return `${connection.target.url}/api/v1/billing`;
}

async function billingCall(
  deps: Deps,
  connection: Connection,
  path: string,
  body: Readonly<Record<string, unknown>> | undefined,
): Promise<unknown> {
  const url = await billingUrl(connection);
  const token = await connection.token();
  const response = await deps.fetch(
    new Request(`${url}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const answer: unknown = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = recordOf(recordOf(answer)["error"]);
    const message =
      typeof error["message"] === "string" ? error["message"] : `HTTP ${response.status}`;
    throw new Error(`billing: ${message}`);
  }
  return answer;
}

export function billingCommand(deps: Deps): CommandDef {
  const status = cliCommand({
    meta: { name: "status", description: "Your plan and what it costs" },
    args: { ...TARGET_ARGS },
    run: async ({ args }) => {
      const record = recordOf(args);
      await guarded(deps.io, record["json"] === true, async () => {
        const answer = await withConnection(deps, targetFlags(record), (connection) =>
          billingCall(deps, connection, "", undefined),
        );
        deps.io.out(pretty(answer));
      });
    },
  });
  const upgrade = cliCommand({
    meta: { name: "upgrade", description: "Get a page to pay for a plan on" },
    args: { ...TARGET_ARGS, plan: { type: "string", description: "The plan" } },
    run: async ({ args }) => {
      const record = recordOf(args);
      const json = record["json"] === true;
      await guarded(deps.io, json, async () => {
        const plan = text(record, "plan");
        const answer = await withConnection(deps, targetFlags(record), (connection) =>
          billingCall(deps, connection, "/checkout", plan === undefined ? {} : { plan }),
        );
        const url = recordOf(answer)["url"];
        if (json || typeof url !== "string") {
          deps.io.out(pretty(answer));
        } else {
          deps.io.out(`open this to pay: ${url}`);
        }
      });
    },
  });
  return cliCommand({
    meta: { name: "billing", description: "Billing, where the target offers it" },
    subCommands: { status, upgrade },
  });
}
