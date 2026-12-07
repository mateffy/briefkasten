import type { Delivery, DeliveryPatch, MeterEntry, StreamItem } from "briefkasten";

/**
 * What the dispatcher asks its driver to do. The core is pure: its inputs are calls and its
 * outputs are these, which a driver carries out (a session's socket, a timer or a Durable
 * Object's alarm, the event store).
 */

/** One open stream connection, as the gateway names it. */
export type ConnectionId = string;

export type Effect =
  /** An item for a connection: an event, a gap, a hello, a revoke. */
  | { readonly kind: "send"; readonly connection: ConnectionId; readonly item: StreamItem }
  /** The earliest deadline the dispatcher knows of: call `tick` then. */
  | { readonly kind: "wakeAt"; readonly at: number }
  /** A new row in an event's delivery log. */
  | {
      readonly kind: "record";
      readonly tenant: string;
      readonly eventId: string;
      readonly delivery: Delivery;
    }
  /** An outcome for a row of the log. */
  | {
      readonly kind: "update";
      readonly tenant: string;
      readonly eventId: string;
      readonly deliveryId: string;
      readonly patch: DeliveryPatch;
    }
  | { readonly kind: "meter"; readonly entry: MeterEntry };

/** Where a driver carries effects out. */
export interface EffectSink {
  send(connection: ConnectionId, item: StreamItem): void;
  wakeAt(at: number): void;
  record(tenant: string, eventId: string, delivery: Delivery): Promise<void>;
  update(tenant: string, eventId: string, deliveryId: string, patch: DeliveryPatch): Promise<void>;
  meter(entry: MeterEntry): Promise<void>;
}

/** Carries effects out in order: a log row is written before its outcome updates it. */
export async function applyEffects(effects: readonly Effect[], sink: EffectSink): Promise<void> {
  for (const effect of effects) {
    switch (effect.kind) {
      case "send":
        sink.send(effect.connection, effect.item);
        break;
      case "wakeAt":
        sink.wakeAt(effect.at);
        break;
      case "record":
        await sink.record(effect.tenant, effect.eventId, effect.delivery);
        break;
      case "update":
        await sink.update(effect.tenant, effect.eventId, effect.deliveryId, effect.patch);
        break;
      case "meter":
        await sink.meter(effect.entry);
        break;
    }
  }
}
