import { parseArgs } from "node:util";
import { z } from "zod";
import { startGateway, type RunningGateway } from "./gateway";
import { Scenario } from "./scenario";

/**
 * The conformance gateway's command line, built to `dist/gateway.mjs`:
 *
 *   node dist/gateway.mjs [--port 0] [--host 127.0.0.1] [--scenarios <dir>] [--stdin]
 *   → stdout, first line: {"url":"http://127.0.0.1:41873","protocol":"1.1"}
 *
 * It runs until SIGINT or SIGTERM, or with `--stdin` until its standard input ends (so it goes
 * with the test process that started it). `--schema` prints the scenarios' JSON Schema instead.
 */

const USAGE =
  "usage: gateway.mjs [--port <n>] [--host <address>] [--scenarios <dir>] [--stdin] | --schema";

/** The JSON Schema of a scenario file, for editors and for the runners. */
export function scenarioSchema(): unknown {
  return z.toJSONSchema(Scenario, { target: "draft-2020-12", unrepresentable: "any" });
}

export interface MainIo {
  readonly write: (line: string) => void;
  /** Resolves when the gateway should stop. */
  readonly stopped: (stdin: boolean) => Promise<void>;
}

/** Runs the command line; resolves with the gateway once it stopped (none for `--schema`). */
export async function main(
  argv: readonly string[],
  io: MainIo,
): Promise<RunningGateway | undefined> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      port: { type: "string", default: "0" },
      host: { type: "string", default: "127.0.0.1" },
      scenarios: { type: "string" },
      stdin: { type: "boolean", default: false },
      schema: { type: "boolean", default: false },
    },
  });
  if (values.schema) {
    io.write(`${JSON.stringify(scenarioSchema(), null, 2)}\n`);
    return undefined;
  }
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0) {
    throw new Error(USAGE);
  }
  const gateway = await startGateway({
    port,
    host: values.host,
    ...(values.scenarios === undefined ? {} : { scenariosDir: values.scenarios }),
  });
  io.write(`${JSON.stringify({ url: gateway.url, protocol: gateway.protocol })}\n`);
  await io.stopped(values.stdin);
  await gateway.close();
  return gateway;
}

/** Something that tells of a signal, or of its end: `process`, `process.stdin`. */
export interface Emitter {
  once(event: string, listener: () => void): unknown;
}

/** The gateway's stop: SIGINT or SIGTERM, or with `--stdin` the end of its standard input. */
export function stopOn(signals: Emitter, stdin: Emitter & { resume(): unknown }) {
  return (watchStdin: boolean): Promise<void> =>
    new Promise((resolve) => {
      signals.once("SIGINT", resolve);
      signals.once("SIGTERM", resolve);
      if (watchStdin) {
        stdin.resume();
        stdin.once("end", resolve);
      }
    });
}
