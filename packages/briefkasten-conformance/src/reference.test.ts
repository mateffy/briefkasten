import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startGateway } from "./gateway";
import { runScenario } from "./harness";
import { spawnGateway } from "./process";
import { Lanes } from "./jobs";
import { loadScenarios } from "./scenario";

/**
 * The reference: every scenario over every transport it lists, with the TypeScript client. It
 * runs against a gateway in this process, or with `BRIEFKASTEN_CONFORMANCE_GATEWAY` (the built
 * `dist/gateway.mjs`) against that binary, as another language's runner does.
 */

const binary = process.env["BRIEFKASTEN_CONFORMANCE_GATEWAY"];
let gateway: { readonly url: string; close(): Promise<void> } | undefined;

beforeAll(async () => {
  gateway = binary === undefined ? await startGateway() : await spawnGateway(["node", binary]);
});

afterAll(async () => {
  await gateway?.close();
});

// The serial scenarios first, so they run as one small batch on their own (`Lanes`).
const runs = [...loadScenarios().values()]
  .toSorted((a, b) => Number(b.serial === true) - Number(a.serial === true))
  .flatMap((scenario) => scenario.transports.map((transport) => ({ scenario, transport })));
const lanes = new Lanes();

describe.concurrent("the TypeScript client", () => {
  for (const { scenario, transport } of runs) {
    const run = scenario.pending === undefined ? it : it.skip;
    run(`${scenario.name} over ${transport}`, async () => {
      const result = await lanes.run(scenario.serial === true, () =>
        runScenario({ gateway: String(gateway?.url), name: scenario.name, transport }),
      );
      expect(result.failures, result.transcript.join("\n")).toEqual([]);
      expect(result.ok).toBe(true);
    });
  }
});
