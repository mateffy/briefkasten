import { z } from "zod";
import { op } from "./api-operation";
import {
  AuthMethod,
  DEVICE_GRANT,
  DeviceAuthorization,
  LegalDocuments,
  REFRESH_GRANT,
  SignIn,
  SignedIn,
  Tokens,
  Whoami,
} from "./api-shapes";

/** The operations that sign a person in, and who a token is. */
export const AUTH_API = {
  "auth.methods": op({
    id: "auth.methods",
    method: "GET",
    path: "/auth/methods",
    summary: "How this instance lets people sign in",
    access: "public",
    tenant: false,
    input: z.object({}),
    output: z.object({
      instance: z.enum(["cloud", "self-hosted"]),
      methods: z.array(AuthMethod),
      /** What a new account accepts; an instance without terms (self-hosted) names none. */
      legal: LegalDocuments.optional(),
    }),
  }),
  "auth.email.start": op({
    id: "auth.email.start",
    method: "POST",
    path: "/auth/email/start",
    summary: "Mail a short sign-in code to an owner's address",
    access: "public",
    tenant: false,
    input: z.object({ email: z.email() }),
    output: z.object({
      login_id: z.string(),
      email: z.string(),
      expires_in: z.number().int().positive(),
      /** What a client prints: `we've sent you an email with an auth code [expires in 10m]`. */
      message: z.string(),
    }),
  }),
  "auth.email.verify": op({
    id: "auth.email.verify",
    method: "POST",
    path: "/auth/email/verify",
    summary: "Trade the mailed code for a session",
    access: "public",
    tenant: false,
    input: z.object({
      login_id: z.string().min(1),
      code: z.string().min(1),
      client_name: z.string().min(1).optional(),
      /** That the person accepts the terms, which a first sign-in that makes an account needs. */
      accept_terms: z.boolean().optional(),
      /** The versions the person was shown; a stale one is refused with terms_version_mismatch. */
      terms_version: z.string().min(1).optional(),
      privacy_version: z.string().min(1).optional(),
    }),
    output: SignIn,
  }),
  "auth.mfa": op({
    id: "auth.mfa",
    method: "POST",
    path: "/auth/mfa",
    summary: "Finish a sign-in with a second factor",
    access: "public",
    tenant: false,
    input: z.object({ mfa_token: z.string().min(1), code: z.string().min(1) }),
    output: SignedIn,
  }),
  "auth.token": op({
    id: "auth.token",
    method: "POST",
    path: "/auth/token",
    summary: "The token endpoint: a rotating refresh, or a device sign-in's poll (RFC 8628 §3.4)",
    access: "public",
    tenant: false,
    input: z
      .object({
        grant_type: z.enum([REFRESH_GRANT, DEVICE_GRANT]),
        refresh_token: z.string().min(1).optional(),
        device_code: z.string().min(1).optional(),
      })
      .refine(
        (grant) =>
          (grant.grant_type === REFRESH_GRANT ? grant.refresh_token : grant.device_code) !==
          undefined,
        "a refresh_token grant needs refresh_token, a device_code grant device_code",
      ),
    output: Tokens,
  }),
  "auth.logout": op({
    id: "auth.logout",
    method: "POST",
    path: "/auth/logout",
    summary: "End a session",
    access: "public",
    tenant: false,
    input: z.object({ refresh_token: z.string().min(1) }),
    output: z.object({ ok: z.literal(true) }),
  }),
  "auth.device.start": op({
    id: "auth.device.start",
    method: "POST",
    path: "/auth/device",
    summary: "Start a device sign-in (RFC 8628)",
    access: "public",
    tenant: false,
    input: z.object({ client_name: z.string().min(1).optional() }),
    output: DeviceAuthorization,
  }),
  "auth.device.approve": op({
    id: "auth.device.approve",
    method: "POST",
    path: "/auth/device/approve",
    summary: "Approve a device sign-in by the code it shows",
    access: "manage",
    tenant: false,
    input: z.object({ user_code: z.string().min(1) }),
    output: z.object({ approved: z.literal(true) }),
  }),
  whoami: op({
    id: "whoami",
    method: "GET",
    path: "/whoami",
    summary: "The token's tenant, scope, plan and limits",
    access: "any",
    tenant: false,
    input: z.object({}),
    output: Whoami,
  }),
} as const;
