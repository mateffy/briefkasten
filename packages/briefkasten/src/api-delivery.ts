import { z } from "zod";
import { Name } from "./model";
import { op } from "./api-operation";
import {
  DeadLetterSelection,
  DeadLettersPage,
  DeliveryStatusView,
  EndpointView,
} from "./api-shapes";

/** The operations of delivery: a subscriber's status, its push endpoint, and its dead letters. */
export const DELIVERY_API = {
  "subscribers.enableEndpoint": op({
    id: "subscribers.enableEndpoint",
    method: "POST",
    path: "/subscribers/:subscriber/endpoint/enable",
    summary:
      "POST to a disabled endpoint again (one that answered 410 Gone): the events that waited go out",
    access: "manage",
    tenant: true,
    input: z.object({ subscriber: Name }),
    output: z.object({
      /** Whether it was disabled. */
      enabled: z.boolean(),
      endpoint: EndpointView,
    }),
  }),
  "subscribers.verifyEndpoint": op({
    id: "subscribers.verifyEndpoint",
    method: "POST",
    path: "/subscribers/:subscriber/endpoint/verify",
    summary:
      "Check that the endpoint is the subscriber's (Standard Webhooks endpoint verification): a webhook-challenge it must answer with its key",
    access: "manage",
    tenant: true,
    input: z.object({ subscriber: Name }),
    output: z.object({
      verified: z.boolean(),
      /** The endpoint's HTTP status; null when it did not answer. */
      status: z.number().int().nullable(),
      /** Why it failed; null when it passed. */
      error: z.string().nullable(),
    }),
  }),
  "delivery.status": op({
    id: "delivery.status",
    method: "GET",
    path: "/subscribers/:subscriber/status",
    summary:
      "A subscriber's delivery now: its connected instances and what each has in flight, the backlog, retries, dead letters and error rate",
    access: "manage",
    tenant: true,
    input: z.object({ subscriber: Name }),
    output: DeliveryStatusView,
  }),
  "deadLetters.list": op({
    id: "deadLetters.list",
    method: "GET",
    path: "/dead-letters",
    summary: "The dead letters: events whose attempts are used up, newest first",
    access: "manage",
    tenant: true,
    input: z.object({
      subscriber: Name.optional(),
      before: z.string().min(1).optional().describe("An event id: only older dead letters"),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
    output: DeadLettersPage,
  }),
  "deadLetters.replay": op({
    id: "deadLetters.replay",
    method: "POST",
    path: "/dead-letters/replay",
    summary: "Deliver dead letters again, from attempt 1",
    access: "manage",
    tenant: true,
    input: DeadLetterSelection,
    output: z.object({ replayed: z.number().int().nonnegative() }),
  }),
  "deadLetters.drop": op({
    id: "deadLetters.drop",
    method: "POST",
    path: "/dead-letters/drop",
    summary: "Drop dead letters for good",
    access: "manage",
    tenant: true,
    input: DeadLetterSelection,
    output: z.object({ dropped: z.number().int().nonnegative() }),
  }),
} as const;
