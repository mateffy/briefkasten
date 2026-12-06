import {
  constantTimeEqual,
  defineBinding,
  recordOf,
  type Adapter,
  type AdapterBinding,
  type AdapterContext,
  type AdapterInstance,
  type DeliveryContext,
  type NewEvent,
  type NoOptions,
  type WebhookResult,
} from "briefkasten";
import { z } from "zod";
import { deliveries, samples } from "./samples";

const HTTP_UNAUTHORIZED = 401;
const HTTP_ACCEPTED = 202;

/**
 * The generic adapter: turns any HTTP POST webhook into a briefkasten
 * event, without provider-specific parsing. Useful for CI systems, cron
 * pings, custom services, and testing.
 *
 * Routing is driven by the request itself:
 *   - target:  `x-briefkasten-target`, else `?target=`, else the path after
 *              the source's hook path (`/hooks/ci/main` → `main`), else "hook"
 *   - event:   `x-briefkasten-event` header (default "hook")
 *   - body:    parsed JSON, or `{ text }` for other content types
 *   - auth:    the source's secret, as `Authorization: Bearer <secret>` or
 *              `x-briefkasten-secret`
 */

const genericOptionsSchema = z.object({});

export type GenericOptions = NoOptions;

const events = {
  hook: z.record(z.string(), z.unknown()),
};

function bearerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  if (header === null || !header.startsWith("Bearer ")) {
    return undefined;
  }
  return header.slice("Bearer ".length).trim();
}

function targetFrom(request: Request, rest: string): string {
  const header = request.headers.get("x-briefkasten-target");
  if (header !== null && header.length > 0) {
    return header;
  }
  const query = new URL(request.url).searchParams.get("target");
  if (query !== null && query.length > 0) {
    return query;
  }
  const trimmed = rest.replace(/^\/+|\/+$/g, "");
  return trimmed.length > 0 ? trimmed : "hook";
}

class GenericInstance implements AdapterInstance {
  constructor(private readonly secret: string) {}

  async handleWebhook(request: Request, delivery: DeliveryContext): Promise<WebhookResult> {
    const provided = bearerToken(request) ?? request.headers.get("x-briefkasten-secret") ?? "";
    if (!constantTimeEqual(provided, this.secret)) {
      return {
        response: new Response(JSON.stringify({ error: "unauthorized" }), {
          status: HTTP_UNAUTHORIZED,
          headers: { "content-type": "application/json" },
        }),
        events: [],
      };
    }

    const raw = await request.text();
    let parsed: unknown;
    try {
      parsed = raw.length === 0 ? {} : JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const parsedIsObject = typeof parsed === "object" && parsed !== null;
    const body: Record<string, unknown> = parsedIsObject ? recordOf(parsed) : { text: raw };

    const newEvent: NewEvent = {
      event: request.headers.get("x-briefkasten-event") ?? "hook",
      target: targetFrom(request, delivery.rest),
      body,
    };
    return {
      response: new Response(JSON.stringify({ accepted: true }), {
        status: HTTP_ACCEPTED,
        headers: { "content-type": "application/json" },
      }),
      events: [newEvent],
    };
  }
}

/** The `generic` adapter's definition, which a JSON config names as `"adapter": "generic"`. */
export const adapter: Adapter<GenericOptions> = {
  id: "generic",
  name: "Generic webhook",
  samples,
  optionsSchema: genericOptionsSchema,
  events,
  arbitraryEvents: true,
  create: (_options: GenericOptions, context: AdapterContext): AdapterInstance =>
    new GenericInstance(context.secret),
};

/**
 * The `generic` adapter builder, for a source in a TypeScript config:
 *
 *   sources: { ci: generic({ secret: env("CI_HOOK_SECRET") }) }
 */
export const generic = Object.assign(
  (
    input: GenericOptions & { readonly secret: string | undefined },
  ): AdapterBinding<"generic", typeof events> => {
    const { secret, ...options } = input;
    return defineBinding({ id: "generic", events, options, secret, definition: adapter });
  },
  { events: deliveries },
);

/** The Generic adapter's event tables, for a client's typed handlers. */
export type GenericEvents = typeof events;
