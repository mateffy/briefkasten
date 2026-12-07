import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";

/**
 * Starts the conformance gateway as a child process, as every runner does: it reads the first
 * line of the child's output, `{"url":…,"protocol":…}`, and stops the child when done.
 */

const Started = z.object({ url: z.string(), protocol: z.string() });

export interface SpawnedGateway {
  readonly url: string;
  readonly protocol: string;
  close(): Promise<void>;
}

/** Runs `command` (e.g. `["node", "dist/gateway.mjs"]`) and waits for its first line. */
export function spawnGateway(
  command: readonly string[],
  timeoutMs = 10_000,
): Promise<SpawnedGateway> {
  const [program = "node", ...args] = command;
  const child = spawn(program, [...args, "--port", "0", "--stdin"], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`${command.join(" ")} did not start within ${timeoutMs} ms`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    createInterface({ input: child.stdout }).once("line", (line) => {
      clearTimeout(timer);
      try {
        const started = Started.parse(JSON.parse(line));
        resolve({
          ...started,
          close: async () => {
            child.stdin.end();
            await exited;
          },
        });
      } catch (error) {
        child.kill();
        reject(new Error(`${command.join(" ")} said ${line}: ${String(error)}`));
      }
    });
  });
}
