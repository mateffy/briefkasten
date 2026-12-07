import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { spawnGateway } from "./process";

/** A script standing in for the gateway. */
function script(text: string): string {
  const file = join(mkdtempSync(join(tmpdir(), "conformance-process-")), "gateway.mjs");
  writeFileSync(file, text);
  return file;
}

describe("spawnGateway", () => {
  it("reads the first line, and stops the child by closing its input", async () => {
    const file = script(`
      if (!process.argv.includes("--stdin")) process.exit(3);
      console.log(JSON.stringify({ url: "http://127.0.0.1:1", protocol: "1.1" }));
      process.stdin.resume();
      process.stdin.on("end", () => process.exit(0));
    `);
    const gateway = await spawnGateway(["node", file]);
    expect(gateway).toMatchObject({ url: "http://127.0.0.1:1", protocol: "1.1" });
    await gateway.close();
  });

  it("fails on a first line that is not the gateway's, on silence, and on a missing program", async () => {
    await expect(
      spawnGateway(["node", script('console.log("hello"); setTimeout(() => {}, 5000);')]),
    ).rejects.toThrow("said hello");
    await expect(
      spawnGateway(["node", script("setTimeout(() => {}, 5000);")], 200),
    ).rejects.toThrow("did not start within 200 ms");
    await expect(spawnGateway(["/nonexistent/conformance-gateway"])).rejects.toThrow("ENOENT");
    await expect(spawnGateway([])).rejects.toThrow();
  });
});
