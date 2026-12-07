import { describe, expect, it } from "vitest";
import { OP_PING, frameOpcodes, wsMessage } from "./websocket";

/** A frame as a client sends it (masked), or unmasked. */
function frame(opcode: number, length: number, masked = true): Buffer {
  const head =
    length < 126
      ? Buffer.from([0x80 | opcode, (masked ? 0x80 : 0) | length])
      : length < 0x10000
        ? Buffer.from([0x80 | opcode, (masked ? 0x80 : 0) | 126, length >> 8, length & 0xff])
        : Buffer.concat([
            Buffer.from([0x80 | opcode, (masked ? 0x80 : 0) | 127]),
            Buffer.from([0, 0, 0, 0, 0, length >> 16, (length >> 8) & 0xff, length & 0xff]),
          ]);
  return Buffer.concat([head, Buffer.alloc(masked ? 4 : 0), Buffer.alloc(length)]);
}

describe("frameOpcodes", () => {
  it("reads each frame's opcode across chunks, whatever its length", () => {
    const seen: number[] = [];
    const read = frameOpcodes((opcode) => seen.push(opcode));
    const all = Buffer.concat([
      frame(0x1, 5),
      frame(OP_PING, 0),
      frame(0x1, 300),
      frame(0x2, 70_000),
      frame(0x1, 3, false),
    ]);
    for (let at = 0; at < all.length; at += 7) {
      read(all.subarray(at, at + 7));
    }
    expect(seen).toEqual([0x1, OP_PING, 0x1, 0x2, 0x1]);
    read(Buffer.from([0x81]));
    read(Buffer.from([0xfe]));
    read(Buffer.from([0x00]));
    expect(seen).toHaveLength(5);
  });
});

describe("wsMessage", () => {
  it("sends an item as the gateway does and a raw frame as it is; a heartbeat is no message", () => {
    expect(wsMessage({ item: { kind: "gap", since: "e1" } })).toBe('{"type":"gap","since":"e1"}');
    expect(wsMessage({ raw: "x" })).toBe("x");
    expect(wsMessage({ heartbeat: true })).toBeUndefined();
  });
});
