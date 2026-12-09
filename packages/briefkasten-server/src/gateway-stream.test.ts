import { describe, expect, it } from "vitest";
import { stateOf } from "./state";
import { streamOpener } from "./gateway-stream";
import { gatewayDelivery } from "./gateway-delivery";
import { memoryStores } from "./memory";
import { Fanout } from "./stream";
import { T0 } from "./test/store-contract";
import { offlinePush } from "./test/dispatch-kit";
import { memoryConfig, settingsFor, tenant } from "./test-kit";

const log = (): void => undefined;

describe("opening the stream", () => {
  it("refuses a request without a token, and a tenant that is not there", async () => {
    const config = memoryConfig(await settingsFor({ mode: "personal" }), [tenant("default")]);
    const state = stateOf(await config.load());
    const { events, delivery: store } = memoryStores();
    const fanout = new Fanout();
    const runtime = { now: () => T0, random: (size: number) => new Uint8Array(size) };
    const delivery = gatewayDelivery({
      store: events,
      delivery: store,
      fanout,
      runtime,
      log,
      tenant: (name) => state.tenants.get(name),
      push: offlinePush(runtime),
    });
    const open = streamOpener({
      state: () => state,
      principalOf: (request) =>
        Promise.resolve(
          request.headers.has("authorization") ? { kind: "admin", name: "root" } : undefined,
        ),
      store: events,
      fanout,
      runtime,
      log,
      delivery,
    });
    const refused = await open(new Request("http://gw/api/v1/stream"));
    expect(refused.kind === "refused" ? refused.response.status : 0).toBe(401);
    const nobody = await open(
      new Request("http://gw/t/nobody/api/v1/stream", { headers: { authorization: "Bearer x" } }),
    );
    expect(nobody.kind === "refused" ? nobody.response.status : 0).toBe(404);
  });
});
