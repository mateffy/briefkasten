import { describeListener, loadConfig, recordOf, type AnyApp } from "briefkasten";
import type { CommandDef } from "citty";
import { isAbsolute, join } from "node:path";
import { givenToken } from "./connect";
import type { Deps } from "./deps";
import { text, cliCommand } from "./ops";
import { guarded } from "./output";
import { countOf } from "./values";

/**
 * `briefkasten run`: the long-lived consumer of a `briefkasten.config.ts`, running its SDK
 * handlers and listeners for every event the gateway streams.
 */

/** A module config: `--config`, else `./briefkasten.config.ts`. */
export async function loadModule(deps: Deps, given: string | undefined): Promise<AnyApp> {
  const path = given ?? "briefkasten.config.ts";
  return await loadConfig(isAbsolute(path) ? path : join(deps.cwd, path));
}

export function runCommand(deps: Deps): CommandDef {
  return cliCommand({
    meta: { name: "run", description: "Run the handlers and listeners of a briefkasten.config.ts" },
    args: {
      config: { type: "string", description: "The config (default ./briefkasten.config.ts)" },
      server: { type: "string", description: "The gateway's URL (default server.publicUrl)" },
      token: {
        type: "string",
        description: "A subscribe token (default BRIEFKASTEN_TOKEN, else the config's)",
      },
      only: { type: "string", description: "Comma-separated listener names" },
      once: { type: "boolean", description: "Stop after the first event" },
      ack: {
        type: "boolean",
        description:
          "Answer delivery receipts: done when the handlers and listeners succeed, else failed (default: as the config's subscriber has them)",
      },
      instance: {
        type: "string",
        description: "This instance's id, stable across restarts (default BRIEFKASTEN_INSTANCE)",
      },
      prefetch: { type: "string", description: "A lower prefetch for this instance" },
      concurrency: {
        type: "string",
        description: "With --ack, how many events run at once (default: the prefetch, else 10)",
      },
      check: { type: "boolean", description: "Print the listeners and stop" },
    },
    run: async ({ args }) => {
      const record = recordOf(args);
      await guarded(deps.io, false, async () => {
        const app = await loadModule(deps, text(record, "config"));
        if (record["check"] === true) {
          const listeners = app.listeners();
          for (const line of listeners.length === 0
            ? ["briefkasten: no listeners configured"]
            : listeners.map(describeListener)) {
            deps.io.out(line);
          }
          return;
        }
        app.onLog = (message): void => deps.io.err(message);
        const only = (text(record, "only") ?? "")
          .split(",")
          .map((name) => name.trim())
          .filter((name) => name !== "");
        const url = text(record, "server");
        const token = givenToken(deps, text(record, "token"));
        const instance = text(record, "instance");
        const prefetch = countOf(text(record, "prefetch"), "prefetch", "events");
        const concurrency = countOf(text(record, "concurrency"), "concurrency", "events");
        await app.run({
          ...(url === undefined ? {} : { url }),
          ...(token === undefined ? {} : { token }),
          ...(only.length === 0 ? {} : { only }),
          ...(record["once"] === true ? { once: true } : {}),
          ...(typeof record["ack"] === "boolean" ? { receipts: record["ack"] } : {}),
          ...(instance === undefined ? {} : { instance }),
          ...(prefetch === undefined ? {} : { prefetch }),
          ...(concurrency === undefined ? {} : { concurrency }),
          signal: deps.stopped(),
        });
      });
    },
  });
}
