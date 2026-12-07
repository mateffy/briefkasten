import { describe, expect, it } from "vitest";
import { bearerOf, createGateway, memoryStores, storeConfigSource } from "./index";

describe("@briefkasten/server barrel", () => {
  it("exposes the gateway and the runtime-free adapters", () => {
    expect(typeof createGateway).toBe("function");
    expect(typeof memoryStores).toBe("function");
    expect(typeof storeConfigSource).toBe("function");
    expect(typeof bearerOf).toBe("function");
  });
});
