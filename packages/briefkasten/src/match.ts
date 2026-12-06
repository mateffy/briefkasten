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
