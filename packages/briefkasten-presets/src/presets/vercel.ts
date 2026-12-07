import { definePreset, eventTable, presetAdapter } from "briefkasten";

/**
 * Vercel (https://vercel.com/docs/webhooks/webhooks-api#securing-webhooks): `x-vercel-signature`,
 * the hex **HMAC-SHA1** of the raw body with the account webhook's secret (or an integration's
 * client secret). The event is the payload's `type` (`deployment.succeeded`), the delivery its
 * `id`.
 */
export const vercel = presetAdapter(
  definePreset({
    id: "vercel",
    name: "Vercel",
    category: "ci-deploy",
    description: "Deployments and projects from a Vercel team.",
    verification:
      "Vercel signs each delivery with HMAC-SHA1 of the body (`x-vercel-signature`), keyed with the webhook's secret.",
    docs: "https://vercel.com/docs/webhooks/webhooks-api#securing-webhooks",
    setup: [
      "Team Settings → Webhooks → Create Webhook, the hook URL as its endpoint, and the events",
      "Paste the secret Vercel shows once here",
    ],
    secret: { origin: "provider", format: "token", label: "Webhook secret" },
    inputs: {},
    spec: {
      verify: {
        scheme: "hmac",
        algorithm: "sha1",
        signature: { from: { header: "x-vercel-signature" } },
      },
      event: { template: "{json:type}" },
      target: { template: "{json:payload.project.id|payload.projectId}" },
      dedupe: { id: "{json:id}" },
      respond: { accepted: { status: 200 } },
    },
    events: eventTable([
      "deployment.created",
      "deployment.succeeded",
      "deployment.error",
      "deployment.canceled",
      "deployment.promoted",
      "project.created",
      "project.removed",
    ]),
    targetDescription: "a Vercel project id",
    fixtures: [
      {
        event: "deployment.succeeded",
        title: "A deployment succeeded",
        payload: {
          id: "uHHoFn6p0r4OQKgYfDEqSUpL",
          type: "deployment.succeeded",
          createdAt: 1_796_558_400_000,
          payload: {
            team: { id: "team_acme" },
            project: { id: "prj_acmeshop" },
            deployment: { id: "dpl_1", url: "acme-shop-1.vercel.app", name: "acme-shop" },
            target: "production",
          },
        },
        expect: {
          event: "deployment.succeeded",
          target: "prj_acmeshop",
          dedupe: "uHHoFn6p0r4OQKgYfDEqSUpL",
        },
      },
    ],
  }),
);
