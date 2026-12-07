import { openApiDocument, recordOf } from "briefkasten";
import type { CommandDef } from "citty";
import { actionCommand } from "./action-command";
import { adaptersCommand } from "./adapters-command";
import { billingCommand } from "./billing";
import { GROUPS, USAGE, WHOAMI } from "./catalog";
import { commandsCommand } from "./commands";
import { withConnection } from "./connect";
import type { Deps } from "./deps";
import { eventsCommand } from "./events";
import { initCommand } from "./init";
import { listenCommand } from "./listen-command";
import { loginCommand, logoutCommand, useCommand } from "./login";
import { mcpServer, serveMcp } from "./mcp";
import { opCommand, TARGET_ARGS, targetFlags, cliCommand } from "./ops";
import { guarded } from "./output";
import { runCommand } from "./run-command";
import { samplesCommand } from "./samples-command";
import { sendCommand } from "./send-command";
import { serverCommand } from "./server-command";
import { skillCommand } from "./skill-command";

/** The `briefkasten` command: every subcommand, over the given dependencies. */

function group(
  deps: Deps,
  name: keyof typeof GROUPS,
  more: Readonly<Record<string, CommandDef>> = {},
): CommandDef {
  const { description, specs } = GROUPS[name];
  return cliCommand({
    meta: { name, description },
    subCommands: {
      ...Object.fromEntries(specs.map((spec) => [spec.name, opCommand(deps, spec)])),
      ...more,
    },
  });
}

function mcpCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: { name: "mcp", description: "An MCP server over stdio: the management API as tools" },
    args: { ...TARGET_ARGS },
    run: async ({ args }) => {
      const record = recordOf(args);
      await guarded(deps.io, false, async () => {
        await withConnection(deps, targetFlags(record), (connection) =>
          serveMcp(
            deps.lines(),
            (line) => deps.io.out(line),
            mcpServer(connection.caller, deps.version),
          ),
        );
      });
    },
  });
}

function openapiCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: { name: "openapi", description: "Print the management API's OpenAPI document" },
    run: () => {
      deps.io.out(JSON.stringify(openApiDocument(deps.version), null, 2));
    },
  });
}

export function buildCli(deps: Deps): CommandDef {
  const root: CommandDef = cliCommand({
    meta: {
      name: "briefkasten",
      version: deps.version,
      description: "Webhook gateway: receive, verify, fan out — and manage any instance",
    },
    subCommands: {
      use: useCommand(deps),
      login: loginCommand(deps),
      logout: logoutCommand(deps),
      whoami: opCommand(deps, WHOAMI),
      init: initCommand(deps),
      project: group(deps, "project"),
      source: group(deps, "source", { samples: samplesCommand(deps) }),
      adapters: adaptersCommand(deps),
      route: group(deps, "route"),
      token: group(deps, "token"),
      subscriber: group(deps, "subscriber"),
      "dead-letters": group(deps, "dead-letters"),
      events: eventsCommand(deps),
      event: group(deps, "event"),
      usage: opCommand(deps, USAGE),
      tenant: group(deps, "tenant"),
      billing: billingCommand(deps),
      mcp: mcpCommand(deps),
      openapi: openapiCommand(deps),
      server: serverCommand(deps),
      listen: listenCommand(deps),
      send: sendCommand(deps),
      run: runCommand(deps),
      action: actionCommand(deps),
      skill: skillCommand(deps),
      commands: commandsCommand(deps, () => root),
    },
  });
  return root;
}
