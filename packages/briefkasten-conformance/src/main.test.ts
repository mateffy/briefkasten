import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, scenarioSchema, stopOn } from "./main";

describe("main", () => {
  it("prints the scenarios' JSON Schema, which scenario.schema.json is", async () => {
    const lines: string[] = [];
    const ran = await main(["--schema"], {
      write: (line) => lines.push(line),
      stopped: () => Promise.resolve(),
    });
    expect(ran).toBeUndefined();
    const written: unknown = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "scenario.schema.json"), "utf8"),
    );
    // Regenerate with `pnpm --filter @briefkasten/conformance run gen`.
    expect(JSON.parse(lines.join(""))).toEqual(written);
    expect(scenarioSchema()).toHaveProperty("anyOf");
  });

  it("starts the gateway, says where on its first line, and stops when told", async () => {
    const lines: string[] = [];
    let watched: boolean | undefined;
    const gateway = await main(
      ["--port", "0", "--scenarios", join(import.meta.dirname, "..", "scenarios")],
      {
        write: (line) => lines.push(line),
        stopped: (stdin) => {
          watched = stdin;
          return Promise.resolve();
        },
      },
    );
    expect(JSON.parse(String(lines[0]))).toEqual({ url: gateway?.url, protocol: "1.1" });
    expect(watched).toBe(false);
  });

  it("serves this package's scenarios unless told others", async () => {
    const lines: string[] = [];
    await main([], { write: (line) => lines.push(line), stopped: () => Promise.resolve() });
    expect(lines).toHaveLength(1);
  });

  it("refuses a port that is not one", async () => {
    await expect(
      main(["--port", "x"], { write: () => undefined, stopped: () => Promise.resolve() }),
    ).rejects.toThrow("usage:");
  });
});

describe("stopOn", () => {
  it("stops on SIGINT, on SIGTERM, and with --stdin on the input's end", async () => {
    for (const signal of ["SIGINT", "SIGTERM"]) {
      const signals = new EventEmitter();
      const stopped = stopOn(
        signals,
        Object.assign(new EventEmitter(), { resume: () => undefined }),
      )(false);
      signals.emit(signal);
      await stopped;
    }
    const stdin = Object.assign(new EventEmitter(), {
      resumed: false,
      resume: () => (stdin.resumed = true),
    });
    const stopped = stopOn(new EventEmitter(), stdin)(true);
    expect(stdin.resumed).toBe(true);
    stdin.emit("end");
    await stopped;
  });
});
