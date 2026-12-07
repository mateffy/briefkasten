import { runMain } from "citty";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { buildCli } from "./cli";
import { exitOnClosedPipe, localInstances, nodeDeps } from "./node-deps";

// The package's own version: `dist/main.mjs` and `src/main.ts` both sit one level below it.
const VERSION = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))).version;

// The agent skill, shipped beside `package.json` (`briefkasten skill` prints it).
const SKILL = readFileSync(new URL("../SKILL.md", import.meta.url), "utf8");

exitOnClosedPipe(process.stdout, (code) => process.exit(code));

void runMain(
  buildCli(
    nodeDeps({
      terminal: process,
      process,
      // The CLI depends on every adapter, so an instance it opens resolves them from here too.
      ...localInstances([import.meta.dirname]),
      version: VERSION,
      skill: SKILL,
    }),
  ),
);
