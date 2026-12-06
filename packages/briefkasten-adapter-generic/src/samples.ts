import {
  builtSample,
  signerOf,
  type AdapterSample,
  type DeliveryBuilder,
  type DeliveryFields,
} from "briefkasten";

/**
 * What a script or a cron job posts to a generic source, typed: a builder per example event
 * makes its payload with the fields a caller gives (`repo` is the service), stamped with the
 * time it is sent (unless the payload names one), signed by the generic spec's signer (the
 * source's secret as the bearer token), and the event and target in its headers.
 */

const sign = signerOf({});

function delivery(
  event: string,
  target: string,
  payload: Readonly<Record<string, unknown>>,
  stamp: string,
): ReturnType<DeliveryBuilder> {
  return {
    adapter: "generic",
    event,
    payload,
    sign: (signed, context) =>
      sign({ [stamp]: new Date(context.now).toISOString(), ...signed }, context, {
        "user-agent": "curl/8.11.0",
        "x-briefkasten-event": event,
        "x-briefkasten-target": target,
      }),
  };
}

const deployFinished: DeliveryBuilder = (fields: DeliveryFields = {}) =>
  delivery(
    "deploy.finished",
    "production",
    {
      service: fields.repo ?? "acme-shop",
      environment: "production",
      version: fields.title ?? `v1.4.${fields.number ?? 0}`,
      status: "succeeded",
      durationSeconds: 94,
    },
    "finishedAt",
  );

const cronRan: DeliveryBuilder = (fields: DeliveryFields = {}) => {
  const job = fields.title ?? "nightly-backup";
  return delivery("cron.ran", job, { job, status: "ok", bytes: 48_211_904 }, "ranAt");
};

/** The generic adapter's example builders: `generic.events.deploy.finished({ repo: "acme-shop" })`. */
export const deliveries = {
  deploy: { finished: deployFinished },
  cron: { ran: cronRan },
} as const;

export const samples: readonly AdapterSample[] = [
  builtSample("deploy.finished", "A deploy script reports it finished", deliveries.deploy.finished),
  builtSample("cron.ran", "A cron job checks in", deliveries.cron.ran),
];
