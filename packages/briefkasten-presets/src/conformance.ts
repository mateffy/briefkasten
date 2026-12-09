import {
  GenericSpec,
  liveSecrets,
  newWebhookSecret,
  signerOf,
  type AdapterInstance,
  type Fixture,
  type PresetAdapter,
  type SampleDelivery,
  type SecretFormat,
} from "briefkasten";
import { expect, it } from "vitest";

/**
 * The test every preset whose provider shares its secret passes: each fixture, signed with a test
 * secret by the preset's own signer, is accepted as the event, target and delivery id it names;
 * one signed with another secret, one whose body changed after signing and one outside the
 * timestamp's window are refused; the previous secret keeps verifying inside its grace window and
 * not after; and the provider's published test vectors verify as the provider says.
 */

export const NOW = Date.parse("2026-12-06T12:00:00.000Z");
const HOUR_MS = 3_600_000;

/** A test secret in a preset's format. */
export function testSecret(format: SecretFormat, seed = "k"): string {
  const bytes = seed.repeat(32);
  if (format === "whsec") {
    return newWebhookSecret((size) => new TextEncoder().encode(seed.repeat(size)));
  }
  if (format === "base64") {
    return btoa(bytes);
  }
  return format === "hex" ? seed.charCodeAt(0).toString(16).repeat(32) : `test-${bytes}`;
}

function instanceOf(
  adapter: PresetAdapter,
  secrets: readonly string[],
  now: number,
  inputs: Readonly<Record<string, string>>,
): AdapterInstance {
  return adapter.create(inputs, {
    tenant: "t",
    project: "p",
    source: adapter.id,
    secrets,
    now: () => now,
  });
}

/** Whether a status is a success. */
function ok(status: number): boolean {
  return status >= 200 && status < 300;
}

async function post(
  instance: AdapterInstance,
  delivery: { readonly headers: Readonly<Record<string, string>>; readonly body: string },
): Promise<{
  readonly status: number;
  readonly events: readonly unknown[];
  readonly text: string;
}> {
  const result = await instance.handleWebhook(
    new Request("https://hooks.example/hooks/p/source", {
      method: "POST",
      headers: delivery.headers,
      body: delivery.body,
    }),
    { rest: "" },
  );
  return {
    status: result.response.status,
    events: result.events,
    text: await result.response.text(),
  };
}

export function conformance(
  adapter: PresetAdapter,
  inputs: Readonly<Record<string, string>> = {},
): void {
  const { preset } = adapter;
  const secret = testSecret(preset.secret.format);
  const other = testSecret(preset.secret.format, "z");
  const sign = signerOf(preset.spec);
  const { verify } = GenericSpec.parse(preset.spec);
  const shared = verify.scheme !== "token" && verify.scheme !== "basic";
  const timestamped = "timestamp" in verify && verify.timestamp !== undefined;
  const firsts = preset.fixtures.slice(0, 1);
  const vectors = preset.vectors ?? [];
  const signed = (fixture: Fixture, key: string, now = NOW): Promise<SampleDelivery> =>
    sign(fixture.payload, { secret: key, now, id: "dlv_test" }, fixture.headers);

  it("accepts each fixture as the event, target and delivery id it names", async () => {
    expect(preset.fixtures.length).toBeGreaterThan(0);
    for (const fixture of preset.fixtures) {
      const result = await post(
        instanceOf(adapter, [secret], NOW, inputs),
        await signed(fixture, secret),
      );
      expect(ok(result.status), `${fixture.event}: ${result.text}`).toBe(true);
      expect(result.events).toEqual([
        expect.objectContaining({
          event: fixture.expect.event,
          target: fixture.expect.target,
          ...(fixture.expect.dedupe === undefined
            ? {}
            : { dedupe: { id: fixture.expect.dedupe, ttlSeconds: expect.any(Number) } }),
        }),
      ]);
    }
  });

  it("refuses a delivery signed with another secret, or changed after signing", async () => {
    for (const fixture of preset.fixtures) {
      const forged = await post(
        instanceOf(adapter, [secret], NOW, inputs),
        await signed(fixture, other),
      );
      expect(forged.status, fixture.event).toBeGreaterThanOrEqual(400);
      expect(forged.events).toEqual([]);
      if (shared) {
        const delivery = await signed(fixture, secret);
        const changed = await post(instanceOf(adapter, [secret], NOW, inputs), {
          headers: delivery.headers,
          body: delivery.body.replace(/.$/s, (last) => (last === "}" ? " }" : `${last} `)),
        });
        expect(changed.status, fixture.event).toBeGreaterThanOrEqual(400);
      }
    }
  });

  it.runIf(timestamped)("refuses a delivery outside its timestamp's window", async () => {
    for (const fixture of firsts) {
      const stale = await post(
        instanceOf(adapter, [secret], NOW, inputs),
        await signed(fixture, secret, NOW - HOUR_MS),
      );
      expect(stale.status).toBeGreaterThanOrEqual(400);
      expect(stale.text).toContain("stale delivery");
    }
  });

  it("keeps verifying the previous secret inside its grace window, and not after", async () => {
    for (const fixture of firsts) {
      const delivery = await signed(fixture, other);
      const rotation = (expiresAt: number): string[] =>
        liveSecrets(
          [
            { value: secret, expiresAt: null },
            { value: other, expiresAt: new Date(expiresAt).toISOString() },
          ],
          NOW,
        );
      expect(
        ok(
          (await post(instanceOf(adapter, rotation(NOW + HOUR_MS), NOW, inputs), delivery)).status,
        ),
      ).toBe(true);
      expect(
        (await post(instanceOf(adapter, rotation(NOW - 1), NOW, inputs), delivery)).status,
      ).toBeGreaterThanOrEqual(400);
    }
  });

  it.runIf(vectors.length > 0)("agrees with the provider's published test vectors", async () => {
    for (const vector of vectors) {
      const result = await post(instanceOf(adapter, [vector.secret], vector.now, inputs), vector);
      expect(ok(result.status), vector.title).toBe(vector.valid);
    }
  });
}
