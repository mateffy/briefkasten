/**
 * The Linear adapter for briefkasten: Agent Session and Issue webhooks as typed events.
 *
 * Linear's agents are first-class users, so a mention or a delegation opens an
 * `AgentSession` and Linear delivers an `AgentSessionEvent` — `created` for the first
 * message, `prompted` for every follow-up. This package verifies those deliveries and
 * normalizes them, so automatik can treat a Linear session as a work item with turns.
 *
 * Linear's data-change webhooks are verified and forwarded too: an `Issue` delivery
 * (`create`, `update`, `remove`) becomes an `issue` event, so fabrik hears when an issue
 * it tracks is removed.
 */
export {
  agentSessionEventSchema,
  envelopeOf,
  events,
  issueEventSchema,
  type LinearAgentSessionEvent,
  type LinearEnvelope,
  type LinearIssueEvent,
} from "./linear-schemas";
export {
  adapter,
  DELIVERY_WINDOW_MS,
  isFresh,
  linear,
  linearOptionsSchema,
  signatureOf,
  signaturesEqual,
  toIssueEvent,
  toLinearEvent,
  type LinearEvents,
  type LinearOptions,
} from "./linear";
