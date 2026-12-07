import { describe, expect, it } from "vitest";
import { Alarms, PRUNE_MS } from "./alarms";

function storage(): {
  alarm: number | null;
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
} {
  return {
    alarm: null,
    getAlarm() {
      return Promise.resolve(this.alarm);
    },
    setAlarm(at) {
      this.alarm = at;
      return Promise.resolve();
    },
  };
}

describe("Alarms", () => {
  it("keeps the alarm at the earliest time asked for", async () => {
    const kept = storage();
    const alarms = new Alarms(kept, () => 1000);
    await alarms.wakeAt(5000);
    await alarms.wakeAt(9000);
    expect(kept.alarm).toBe(5000);
    await alarms.wakeAt(2000);
    expect(kept.alarm).toBe(2000);
  });

  it("prunes within the hour once it keeps something, and again an hour after it fired", async () => {
    const kept = storage();
    let now = 0;
    const alarms = new Alarms(kept, () => now);
    await alarms.pruneLater();
    await alarms.pruneLater();
    expect(kept.alarm).toBe(PRUNE_MS);
    const done: string[] = [];
    const work = {
      tick: () => {
        done.push("tick");
        return Promise.resolve();
      },
      prune: () => {
        done.push("prune");
        return Promise.resolve();
      },
    };
    now = 10;
    kept.alarm = null;
    await alarms.fired(work);
    expect(done).toEqual(["tick"]);
    expect(kept.alarm).toBe(PRUNE_MS);
    now = PRUNE_MS;
    kept.alarm = null;
    await alarms.fired(work);
    expect(done).toEqual(["tick", "tick", "prune"]);
    expect(kept.alarm).toBe(2 * PRUNE_MS);
  });

  it("prunes at once when a woken object fires without knowing when it pruned", async () => {
    const kept = storage();
    const alarms = new Alarms(kept, () => 7);
    const done: string[] = [];
    await alarms.fired({
      tick: () => Promise.resolve(),
      prune: () => {
        done.push("prune");
        return Promise.resolve();
      },
    });
    expect(done).toEqual(["prune"]);
    expect(kept.alarm).toBe(7 + PRUNE_MS);
  });
});
