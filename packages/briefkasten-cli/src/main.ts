import { openLocal, serveInstance } from "@briefkasten/server/node";
import { runMain } from "citty";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { buildCli } from "./cli";
import { nodeDeps } from "./node-deps";

// The package's own version: `dist/main.mjs` and `src/main.ts` both sit one level below it.
const VERSION = z
  .object({ version: z.string() })
  .parse(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))).version;

// The agent skill, shipped beside `package.json` (`briefkasten skill` prints it).
const SKILL = readFileSync(new URL("../SKILL.md", import.meta.url), "utf8");

// A reader that stops early (`briefkasten events | head`) is not an error.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code !== "EPIPE") {
    throw error;
  }
  process.exit(0);
});

// The CLI depends on every adapter, so an instance it opens resolves them from here too.
const adapterDirs = [import.meta.dirname];

void runMain(
  buildCli(
    nodeDeps({
      terminal: process,
      process,
      openLocal: (path) => openLocal(path, adapterDirs),
      serveInstance: (options) => serveInstance({ ...options, adapterDirs }),
      version: VERSION,
      skill: SKILL,
    }),
  ),
);
