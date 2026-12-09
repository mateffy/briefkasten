/**
 * `briefkasten/spec`: the declarative webhook engine alone (the spec, its templates, verifiers and
 * signer, and presets) and Standard Webhooks (signing, verifying, endpoint verification), with no
 * Node or runtime dependency: it runs in a Worker, on Node and in a browser, on WebCrypto.
 */
export {
  Algorithm,
  Challenge,
  Encoding,
  GenericSpec,
  KeyFormat,
  SignatureSource,
  Template,
  Timestamp,
  ValueSource,
  Verify,
} from "./spec/schema";
export type { GenericSpecInput } from "./spec/schema";
export {
  WEBHOOK_HEADERS,
  WEBHOOK_TOLERANCE_SECONDS,
  asymmetricSignature,
  challengeResponse,
  newChallenge,
  newWebhookKeyPair,
  newWebhookSecret,
  publicKeyBytes,
  publicKeyOf,
  secretBytes,
  secretKeyBytes,
  signWebhook,
  symmetricSignature,
  validEndpointId,
  verifyChallengeResponse,
  verifyWebhook,
  verifyWebhookValues,
} from "./standard-webhooks";
export type {
  EndpointKey,
  WebhookPayload,
  WebhookRefusal,
  WebhookSigning,
  WebhookValues,
  WebhookVerification,
  WebhookVerifying,
} from "./standard-webhooks";
export { SpecInstance } from "./spec/engine";
export type { Checks, EngineOptions, Refine, RefineContext, Refined } from "./spec/engine";
export { jwksCache } from "./spec/jwt";
export type { JwksCache } from "./spec/jwt";
export { TemplateError, parseTemplate, render as renderTemplate } from "./spec/template";
export type { EventScope, TemplateScope } from "./spec/template";
export { UnsignableError, signerOf } from "./spec/signer";
export type { Signer } from "./spec/signer";
export {
  definePreset,
  eventTable,
  fixtureBuilders,
  inputsSchema,
  optionFields,
  presetAdapter,
  presetBuilder,
} from "./spec/preset";
export type {
  Extensions,
  Fixture,
  Preset,
  PresetAdapter,
  PresetCategory,
  PresetInput,
  PresetOptions,
  Vector,
} from "./spec/preset";
export { adapterView } from "./spec/view";
/** What `adapters.list` answers, and the shortest secret a person may bring: a form needs both. */
export { AdapterForm, AdapterView, OptionField } from "./api-shapes";
export { MIN_SECRET_LENGTH } from "./secrets";
