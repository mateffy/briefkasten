import {
  createBriefkastenClient,
  loadConfigFile,
  recordOf,
  runForEvent,
  type BriefkastenEvent,
  type ConfigDocument,
} from "briefkasten";
import type { CommandDef } from "citty";
import { credentialsOf, givenToken, tokenSource, type TargetFlags } from "./connect";
import type { Deps } from "./deps";
import { eventLine, transportOf } from "./events";
import { TARGET_ARGS, targetFlags, text, cliCommand } from "./ops";
import { guarded } from "./output";
import { resolveTarget } from "./targets";

/** `briefkasten listen`: streams events, printing them or running a command for each. */

/** The one subscribe token a config gives as a value. */
export function documentToken(document: ConfigDocument): string | undefined {
  const plain = Object.values(document.tokens ?? {}).flatMap((token) =>
    token.scope === "subscribe" && "token" in token && typeof token.token === "string"
      ? [token.token]
      : [],
  );
  return plain.length === 1 ? plain[0] : undefined;
}

/** Where to stream from and with which token: the target's URL, or the local config's gateway. */
export async function streamEndpoint(
  deps: Deps,
  flags: TargetFlags,
  server: string | undefined,
): Promise<{ readonly url: string; readonly token: string | undefined }> {
  const target = await resolveTarget({
    env: deps.env,
    home: deps.home,
    cwd: deps.cwd,
    flag: flags.target,
    config: flags.config,
  });
  const given = givenToken(deps, flags.token);
  if (target.kind === "remote") {
    const token = await tokenSource(deps, target.url, given, credentialsOf(deps))();
    return { url: server ?? target.url, token };
  }
  const { document } = await loadConfigFile(target.config);
  return {
    url: server ?? document.server.publicUrl ?? `http://localhost:${document.server.port}`,
    token: given ?? documentToken(document),
  };
}

export function listenCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: { name: "listen", description: "Stream events (or run a command for each)" },
    args: {
      ...TARGET_ARGS,
      filter: {
        type: "string",
        description: "Address globs, comma-separated (project:adapter:source:target:event)",
      },
      project: { type: "string", description: "Only this project's events" },
      format: { type: "string", description: "json (default) or text" },
      server: { type: "string", description: "The gateway's URL (overrides the target's)" },
      exec: { type: "string", description: "A shell command to run per event (BRIEFKASTEN_* env)" },
      once: { type: "boolean", description: "Stop after the first event" },
      transport: {
        type: "string",
        description: "sse (default), websocket, or auto (a WebSocket, else SSE)",
      },
    },
    run: async ({ args }) => {
      const record = recordOf(args);
      await guarded(deps.io, false, async () => {
        const endpoint = await streamEndpoint(deps, targetFlags(record), text(record, "server"));
        if (endpoint.token === undefined) {
          throw new Error("no token: pass --token, set BRIEFKASTEN_TOKEN, or sign in");
        }
        const project = text(record, "project");
        const transport = transportOf(text(record, "transport"));
        const client = createBriefkastenClient({
          url: endpoint.url,
          token: endpoint.token,
          signal: deps.stopped(),
          connect: deps.connect,
          ...(project === undefined ? {} : { project }),
          ...(transport === undefined ? {} : { transport }),
        });
        const filters = (text(record, "filter") ?? "")
          .split(",")
          .map((each) => each.trim())
          .filter((each) => each !== "");
        const command = text(record, "exec");
        for await (const event of client.listen(...filters)) {
          await handle(deps, event, command, text(record, "format") === "text");
          if (record["once"] === true) {
            return;
          }
        }
      });
    },
  });
}

async function handle(
  deps: Deps,
  event: BriefkastenEvent,
  command: string | undefined,
  plain: boolean,
): Promise<void> {
  if (command === undefined) {
    deps.io.out(plain ? eventLine(event) : JSON.stringify(event));
    return;
  }
  const result = await runForEvent(command, event);
  deps.io.err(
    result.ok
      ? `briefkasten: ran "${command}" for ${event.event} (exit 0)`
      : `briefkasten: "${command}" failed (exit ${result.exitCode}) for ${event.event}: ${result.stderr || result.stdout}`,
  );
}
