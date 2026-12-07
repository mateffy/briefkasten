import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";

/** The version in the package's manifest, which `briefkasten --version` prints. */
function manifestVersion(): unknown {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  return typeof manifest === "object" && manifest !== null && "version" in manifest
    ? manifest.version
    : undefined;
}

class Exit extends Error {}

function isListener(value: unknown): value is (error: Error) => void {
  return typeof value === "function";
}

const argv = process.argv;
const listeners = process.stdout.listeners("error");

afterEach(() => {
  process.argv = argv;
  // The entry point's handler on this worker's stdout, which would outlive the test.
  for (const listener of process.stdout.listeners("error")) {
    if (!listeners.includes(listener) && isListener(listener)) {
      process.stdout.off("error", listener);
    }
  }
});

it("runs the CLI on the process's arguments, and exits with 0 when its output's pipe closes", async () => {
  process.argv = [argv[0] ?? "node", "briefkasten", "--version"];
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Exit(`exit ${String(code)}`);
  });
  await import("./main");
  await vi.waitFor(() => expect(log).toHaveBeenCalledWith(manifestVersion()));
  expect(() =>
    process.stdout.emit("error", Object.assign(new Error("closed"), { code: "EPIPE" })),
  ).toThrow("exit 0");
  expect(exit).toHaveBeenCalledTimes(1);
});
