import { createHmac } from "node:crypto";
import { z } from "zod";
import { defineBinding, type Adapter, type AdapterBinding } from "../adapter";
import type { DeliveryBuilder, WebhookDelivery } from "../send";

/**
 * A small adapter for the SDK's tests, shaped like a real one: a shop that signs its deliveries
 * with HMAC-SHA256 (`x-acme-signature`), names events by kind and action (`order.created`), and
 * has typed builders.
 */

export const acmeEvents = {
  order: z.object({
    action: z.string(),
    order: z.object({ id: z.number(), total: z.number(), customer: z.string() }),
  }),
  ping: z.object({ zen: z.string() }),
};

export function acmeSignature(secret: string, body: string): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

const acmeAdapter: Adapter<{ readonly shop?: string | undefined }> = {
  id: "acme",
  optionsSchema: z.object({ shop: z.string().optional() }),
  events: acmeEvents,
  create: (_options, context) => ({
    handleWebhook: async (request) => {
      const body = await request.text();
      const signature = request.headers.get("x-acme-signature");
      if (!context.secrets.some((secret) => signature === acmeSignature(secret, body))) {
        return { response: new Response("bad signature", { status: 401 }), events: [] };
      }
      const kind = request.headers.get("x-acme-event") ?? "";
      const parsed: unknown = JSON.parse(body);
      const schema = kind === "order" ? acmeEvents.order : acmeEvents.ping;
      const payload = schema.safeParse(parsed);
      if (!payload.success) {
        return { response: new Response("bad payload", { status: 400 }), events: [] };
      }
      const action = "action" in payload.data ? `.${payload.data.action}` : "";
      const id = request.headers.get("x-acme-dedupe");
      return {
        response: new Response(null, { status: 202 }),
        events: [
          {
            event: `${kind}${action}`,
            target: "acme/shop",
            body: { ...payload.data },
            ...(id === null ? {} : { dedupe: { id, ttlSeconds: 60 } }),
          },
        ],
      };
    },
    actions: {
      refund: {
        inputSchema: z.object({ amount: z.number() }),
        run: (input) => Promise.resolve({ refunded: input.args }),
      },
    },
  }),
};

function sign(kind: string): WebhookDelivery["sign"] {
  return (payload, context) => {
    const body = JSON.stringify(payload);
    return Promise.resolve({
      headers: {
        "content-type": "application/json",
        "x-acme-event": kind,
        "x-acme-delivery": context.id,
        "x-acme-signature": acmeSignature(context.secret, body),
      },
      body,
    });
  };
}

const created: DeliveryBuilder = (fields = {}) => ({
  adapter: "acme",
  event: "order.created",
  payload: {
    action: "created",
    order: { id: fields.number ?? 1, total: 30, customer: fields.author ?? "ada" },
  },
  sign: sign("order"),
});

const ping: DeliveryBuilder = () => ({
  adapter: "acme",
  event: "ping",
  payload: { zen: "Keep it logically awesome." },
  sign: sign("ping"),
});

export const acmeDeliveries = { order: { created }, ping } as const;

export function acme(input: {
  readonly secrets: readonly string[];
  readonly shop?: string;
}): AdapterBinding<"acme", typeof acmeEvents> {
  const { secrets, ...options } = input;
  return defineBinding({
    id: "acme",
    events: acmeEvents,
    options,
    secrets,
    definition: acmeAdapter,
    actions: {
      refund: {
        inputSchema: z.object({ amount: z.number() }),
        run: (call) => Promise.resolve({ refunded: call.args }),
      },
    },
  });
}
