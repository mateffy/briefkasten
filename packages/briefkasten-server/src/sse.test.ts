import { readSse, type StreamItem } from "briefkasten";
import { describe, expect, it } from "vitest";
import { sseResponse } from "./sse";

/**
 * A session's items.
 *
 * @yields One gap, then the end.
 */
async function* items(): AsyncGenerator<StreamItem> {
  await Promise.resolve();
  yield { kind: "gap", since: "e0" };
}

describe("sseResponse", () => {
  it("sends a session's items as frames and ends when the session does", async () => {
    let closed = 0;
    const response = sseResponse({
      items: items(),
      close: () => (closed += 1),
      receive: () => Promise.resolve(),
      ended: () => undefined,
    });
    expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    const seen: StreamItem[] = [];
    for await (const item of readSse(response.body ?? new ReadableStream())) {
      seen.push(item);
    }
    expect(seen).toEqual([{ kind: "gap", since: "e0" }]);
    expect(closed).toBeGreaterThan(0);
  });
});
