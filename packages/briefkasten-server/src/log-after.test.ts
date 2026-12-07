import { describe, expect, it } from "vitest";
import { memoryStores } from "./memory";
import { logAfter, PAGE, type LogItem } from "./log-after";
import { storedEvent } from "./test/store-contract";

async function all(items: AsyncIterable<LogItem>): Promise<string[]> {
  const seen: string[] = [];
  for await (const item of items) {
    seen.push(item.kind === "gap" ? `gap:${item.since}` : item.event.id);
  }
  return seen;
}

describe("the log after an id", () => {
  it("reads page by page, from the start or after an id, with a gap for one that is gone", async () => {
    const { events } = memoryStores();
    for (let index = 0; index <= PAGE; index += 1) {
      await events.append(
        storedEvent({ id: `e${String(index).padStart(4, "0")}`, tenant: "acme" }),
      );
    }
    const everything = await all(logAfter(events, "acme", undefined));
    expect(everything).toHaveLength(PAGE + 1);
    expect(await all(logAfter(events, "acme", `e${String(PAGE - 1).padStart(4, "0")}`))).toEqual([
      `e${String(PAGE).padStart(4, "0")}`,
    ]);
    const lost = await all(logAfter(events, "acme", "gone"));
    expect(lost[0]).toBe("gap:gone");
    expect(lost).toHaveLength(PAGE + 2);
  });
});
