import { describe, expect, it } from "vitest";
import type { AdapterInstance } from "briefkasten";
import { adapter, generic } from "./generic";

const SECRET = "s3cret";

function request(
  path: string,
  options: {
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  } = {},
): Request {
  return new Request(`http://x${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${SECRET}`,
      ...options.headers,
    },
    body: options.body ?? "{}",
  });
}

function instance(): AdapterInstance {
  return adapter.create(
    {},
    { tenant: "default", project: "default", source: "ci", secrets: [SECRET] },
  );
}

describe("generic adapter", () => {
  it("takes the target from the path after the hook, the event from its header", async () => {
    const result = await instance().handleWebhook(
      request("/hooks/ci/ci/run?token=x", {
        headers: { "x-briefkasten-event": "deploy" },
        body: JSON.stringify({ ref: "main" }),
      }),
      { rest: "/ci/run/" },
    );
    expect(result.response.status).toBe(202);
    expect(result.events).toEqual([{ event: "deploy", target: "ci/run", body: { ref: "main" } }]);
  });

  it("prefers the target header, then the target query", async () => {
    const header = await instance().handleWebhook(
      request("/hooks/ci?target=q", { headers: { "x-briefkasten-target": "h" } }),
      { rest: "r" },
    );
    expect(header.events[0]?.target).toBe("h");
    const query = await instance().handleWebhook(request("/hooks/ci?target=q"), { rest: "r" });
    expect(query.events[0]?.target).toBe("q");
  });

  it("names the target and event hook when nothing else does", async () => {
    const result = await instance().handleWebhook(request("/hooks/ci", { body: "" }), { rest: "" });
    expect(result.events).toEqual([{ event: "hook", target: "hook", body: {} }]);
  });

  it("verifies the source's secret, as a bearer token or x-briefkasten-secret", async () => {
    const wrong = await instance().handleWebhook(
      request("/hooks/ci", { headers: { authorization: "Bearer wrong" } }),
      { rest: "" },
    );
    expect(wrong.response.status).toBe(401);
    expect(wrong.events).toHaveLength(0);
    const none = await instance().handleWebhook(
      request("/hooks/ci", { headers: { authorization: "Basic x" } }),
      { rest: "" },
    );
    expect(none.response.status).toBe(401);
    const header = await instance().handleWebhook(
      request("/hooks/ci", { headers: { authorization: "", "x-briefkasten-secret": SECRET } }),
      { rest: "" },
    );
    expect(header.response.status).toBe(202);
  });

  it("wraps bodies that are not a JSON object as text", async () => {
    const plain = await instance().handleWebhook(request("/hooks/ci", { body: "plain body" }), {
      rest: "",
    });
    expect(plain.events[0]?.body).toEqual({ text: "plain body" });
    const number = await instance().handleWebhook(request("/hooks/ci", { body: "5" }), {
      rest: "",
    });
    expect(number.events[0]?.body).toEqual({ text: "5" });
  });

  it("builds a binding with the secret beside its options", () => {
    const binding = generic({ secrets: [SECRET] });
    expect(binding.secrets).toEqual([{ value: SECRET, expiresAt: null }]);
    expect(binding.options).toEqual({});
    expect(binding.definition).toBe(adapter);
    expect(adapter.arbitraryEvents).toBe(true);
  });
});
