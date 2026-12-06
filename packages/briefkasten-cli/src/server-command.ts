import { recordOf } from "briefkasten";
import type { CommandDef } from "citty";
import type { Deps, ServedInstance, ServeOptions } from "./deps";
import { text, cliCommand } from "./ops";
import { guarded } from "./output";
import { localConfig } from "./targets";

/** `briefkasten server`: runs the gateway of a config file until it is stopped. */

const MAX_PORT = 65_535;

function port(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > MAX_PORT) {
    throw new Error(`invalid --${flag}: ${value}`);
  }
  return parsed;
}

/** `host:port`, with an IPv6 host in brackets. */
export function formatAddress(host: string, at: number): string {
  return host.includes(":") ? `[${host}]:${at}` : `${host}:${at}`;
}

/** What the running gateway says about itself: its listeners and every hook URL. */
export function describeInstance(instance: ServedInstance): readonly string[] {
  const main = formatAddress(instance.main.host, instance.main.port);
  const lines =
    instance.webhooks === undefined
      ? [`briefkasten gateway listening on ${main}`]
      : [
          `briefkasten gateway listening on ${main} (every route; keep it private)`,
          `  public listener on ${formatAddress(instance.webhooks.host, instance.webhooks.port)} (hooks and /health only)`,
        ];
  for (const hook of instance.hooks) {
    lines.push(`  hook ${hook.project}/${hook.source} (${hook.adapter}): POST ${hook.hookUrl}`);
  }
  lines.push("  stream: GET /api/v1/stream (SSE, or a WebSocket)");
  lines.push("  management API: /api/v1");
  return lines;
}

export function serverCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: { name: "server", description: "Run the briefkasten gateway of a config file" },
    args: {
      config: {
        type: "string",
        description: "The config file (default ./briefkasten.config.json, else .ts)",
      },
      port: { type: "string", description: "The private listener's port (overrides server.port)" },
      host: { type: "string", description: "Its interface (overrides server.host)" },
      "webhook-port": { type: "string", description: "A public listener for the hooks only" },
      "webhook-host": { type: "string", description: "Its interface" },
    },
    run: async ({ args }) => {
      const record = recordOf(args);
      await guarded(deps.io, false, async () => {
        const options: ServeOptions = {
          configPath: await localConfig(deps.cwd, text(record, "config")),
          log: (line) => deps.io.err(line),
        };
        const main = port("port", text(record, "port"));
        const webhooks = port("webhook-port", text(record, "webhook-port"));
        const host = text(record, "host");
        const webhookHost = text(record, "webhook-host");
        const instance = await deps.serveInstance({
          ...options,
          ...(main === undefined ? {} : { port: main }),
          ...(host === undefined ? {} : { host }),
          ...(webhooks === undefined ? {} : { webhookPort: webhooks }),
          ...(webhookHost === undefined ? {} : { webhookHost }),
        });
        for (const line of describeInstance(instance)) {
          deps.io.out(line);
        }
        const signal = deps.stopped();
        if (!signal.aborted) {
          await new Promise<void>((resolve) => {
            signal.addEventListener("abort", () => resolve(), { once: true });
          });
        }
        await instance.close();
      });
    },
  });
}
