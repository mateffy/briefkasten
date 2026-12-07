import { z } from "zod";
import { Backoff, DeliveryPolicy, MAX_PREFETCH, Receipts, Strategy } from "./model";

/** A subscriber's delivery policy as a person writes it in the config document. */

/** Receipts as a person writes them: every field has its default. */
export const ReceiptsDocument = z.object({
  timeoutSeconds: Receipts.shape.timeoutSeconds.default(30),
  attempts: Receipts.shape.attempts.default(5),
  backoff: Backoff.default({ kind: "exponential", initialSeconds: 5, maxSeconds: 600 }),
  errors: z.boolean().default(true),
});

/** The prefetch a `one` subscriber with receipts has when its file names none. */
export const DEFAULT_PREFETCH = 10;

/**
 * A delivery policy as a person writes it, with the authoring defaults: mode `all`; a `one`
 * policy round-robin, with a prefetch of 10 when receipts are on; receipts `true` for their
 * defaults (30 s, 5 attempts, exponential backoff from 5 s to 10 min, errors kept).
 */
export const DeliveryDocument = z
  .discriminatedUnion("mode", [
    z.object({
      mode: z.literal("all"),
      receipts: z
        .union([z.literal(true), ReceiptsDocument])
        .nullable()
        .default(null),
    }),
    z.object({
      mode: z.literal("one"),
      strategy: Strategy.default({ kind: "round-robin" }),
      prefetch: z.number().int().min(1).max(MAX_PREFETCH).nullable().optional(),
      receipts: z
        .union([z.literal(true), ReceiptsDocument])
        .nullable()
        .default(null),
    }),
  ])
  .transform((written): DeliveryPolicy => {
    const receipts = written.receipts === true ? ReceiptsDocument.parse({}) : written.receipts;
    if (written.mode === "all") {
      return { mode: "all", receipts };
    }
    const prefetch = written.prefetch ?? (receipts === null ? null : DEFAULT_PREFETCH);
    return { mode: "one", strategy: written.strategy, prefetch, receipts };
  })
  .pipe(DeliveryPolicy);
