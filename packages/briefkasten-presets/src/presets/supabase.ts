import { definePreset, eventTable, presetAdapter } from "briefkasten";

/**
 * Supabase database webhooks (https://supabase.com/docs/guides/database/webhooks): not signed; a
 * header set on the webhook carries a token, here `Authorization: Bearer <this source's secret>`.
 * An event is `<schema>.<table>.<type>` (`public.orders.INSERT`), the target the row's id.
 */
export const supabase = presetAdapter(
  definePreset({
    id: "supabase",
    name: "Supabase database webhooks",
    category: "data",
    description: "Row inserts, updates and deletes from a Supabase database.",
    verification:
      "Supabase does not sign; the webhook sends the source's secret as `Authorization: Bearer <secret>`, a header you set on it.",
    docs: "https://supabase.com/docs/guides/database/webhooks",
    setup: [
      "Database → Webhooks → Create a new hook: the table, the events, and the hook URL (HTTP Request, POST)",
      "Add the HTTP header Authorization: Bearer <this source's secret>",
    ],
    secret: { origin: "generated", format: "token", label: "Bearer token" },
    inputs: {},
    spec: {
      verify: { scheme: "token", in: [{ from: { header: "authorization" }, prefix: "Bearer " }] },
      event: { template: "{json:schema}.{json:table}.{json:type}" },
      target: { template: "{json:record.id|old_record.id}", default: "row" },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([]),
    targetDescription: "the row's id",
    fixtures: [
      {
        event: "public.orders.INSERT",
        title: "A row was inserted",
        payload: {
          type: "INSERT",
          table: "orders",
          schema: "public",
          record: { id: 42, customer: "ada@example.com", total: 42 },
          old_record: null,
        },
        expect: { event: "public.orders.INSERT", target: "42" },
      },
      {
        event: "public.orders.DELETE",
        title: "A row was deleted",
        payload: {
          type: "DELETE",
          table: "orders",
          schema: "public",
          record: null,
          old_record: { id: 7 },
        },
        expect: { event: "public.orders.DELETE", target: "7" },
      },
    ],
  }),
);
