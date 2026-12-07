/**
 * `briefkasten/match`: the matching rules alone, with no Node or runtime dependency, for browsers
 * and other runtimes that only need to decide which events go where.
 */
export { compileFilter, compileFilters, matchesAny } from "./glob";
export {
  BriefkastenEvent,
  addressPattern,
  eventAddress,
  matchesFilters,
  matchesPattern,
} from "./events";
export { routeMatches, routesSend, tokenAllows } from "./routing";
export type { RoutedEvent } from "./routing";
export type { Route, Token } from "./model";
/** A subscriber's delivery policy, the plan's delivery limits, and what the API answers about delivery. */
export {
  ALL_DELIVERY,
  Backoff,
  DEFAULT_DELIVERY,
  DeliveryLimits,
  DeliveryMode,
  DeliveryPolicy,
  Receipts,
  Strategy,
  deliveryRefusal,
} from "./model";
export {
  DeadLetterView,
  DeadLettersPage,
  DeliveryStatusView,
  DeliveryView,
  InstanceView,
} from "./api-shapes";
export { ReceiptError } from "./protocol";
