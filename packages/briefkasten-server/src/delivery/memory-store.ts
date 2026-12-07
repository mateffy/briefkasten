import { byLogOrder, matchesOpen, type DeliveryStore, type OpenDelivery } from "./store";

const key = (tenant: string, id: string): string => `${tenant}\u0000${id}`;

/** The dispatcher's state in this process: for tests and the memory event store. */
export function memoryDeliveryStore(): DeliveryStore {
  const cursors = new Map<string, string | null>();
  const open = new Map<string, OpenDelivery>();
  const remove = (keep: (delivery: OpenDelivery) => boolean): void => {
    for (const [id, delivery] of open) {
      if (!keep(delivery)) {
        open.delete(id);
      }
    }
  };
  return {
    cursor: (tenant, subscriber) => Promise.resolve(cursors.get(key(tenant, subscriber))),
    setCursor: (tenant, subscriber, cursor) => {
      cursors.set(key(tenant, subscriber), cursor);
      return Promise.resolve();
    },
    dropCursor: (tenant, subscriber) => {
      cursors.delete(key(tenant, subscriber));
      return Promise.resolve();
    },
    put: (delivery) => {
      open.set(key(delivery.tenant, delivery.id), delivery);
      return Promise.resolve();
    },
    replace: (oldId, delivery) => {
      open.delete(key(delivery.tenant, oldId));
      open.set(key(delivery.tenant, delivery.id), delivery);
      return Promise.resolve();
    },
    delete: (tenant, id) => {
      open.delete(key(tenant, id));
      return Promise.resolve();
    },
    find: (tenant, deliveryId) =>
      Promise.resolve(
        [...open.values()].find(
          (each) =>
            each.tenant === tenant && (each.id === deliveryId || each.past.includes(deliveryId)),
        ),
      ),
    list: (query) =>
      Promise.resolve(
        [...open.values()].filter((each) => matchesOpen(each, query)).toSorted(byLogOrder),
      ),
    dropSubscriber: (tenant, subscriber) => {
      cursors.delete(key(tenant, subscriber));
      remove((each) => each.tenant !== tenant || each.subscriber !== subscriber);
      return Promise.resolve();
    },
    dropTenant: (tenant) => {
      for (const name of cursors.keys()) {
        if (name.startsWith(`${tenant}\u0000`)) {
          cursors.delete(name);
        }
      }
      remove((each) => each.tenant !== tenant);
      return Promise.resolve();
    },
  };
}
