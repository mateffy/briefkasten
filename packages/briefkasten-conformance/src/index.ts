/**
 * The conformance suite for TypeScript tools: the gateway (in this process, or the built binary
 * as a child), the scenarios, and the TypeScript runner. Another language's runner uses the
 * binary and the control API instead (README.md).
 */
export { startGateway } from "./gateway";
export type { GatewayOptions, RunningGateway } from "./gateway";
export { runScenario } from "./harness";
export type { RunOptions, Tamper } from "./harness";
export { spawnGateway } from "./process";
export type { SpawnedGateway } from "./process";
export { SCENARIOS_DIR, loadScenarios } from "./scenario";
export type { Scenario, Transport } from "./scenario";
export type { Failure, Result } from "./session";
export { PROTOCOL_VERSION, runsFor, versionProblems } from "./versions";
