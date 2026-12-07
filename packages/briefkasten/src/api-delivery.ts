import { z } from "zod";
import { Name } from "./model";
import { op } from "./api-operation";
import { DeadLetterSelection, DeadLettersPage, DeliveryStatusView } from "./api-shapes";

/** The operations of delivery: a subscriber's status, and its dead letters. */
export const DELIVERY_API = {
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
