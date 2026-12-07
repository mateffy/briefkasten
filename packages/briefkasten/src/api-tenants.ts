import { z } from "zod";
import { ConfigEnvelope } from "./desired";
import { Limits, TenantId, TenantStatus } from "./model";
import { op } from "./api-operation";
import { Deleted, TenantView, TenantsUsageView, UsageQuery } from "./api-shapes";

/** The operations on a `multi` instance's tenants, with an admin token. */
export const TENANTS_API = {
  "tenants.list": op({
    id: "tenants.list",
    method: "GET",
    path: "/tenants",
    summary: "List the tenants (multi mode)",
    access: "admin",
    tenant: false,
    input: z.object({}),
    output: z.object({ tenants: z.array(TenantView) }),
  }),
  "tenants.create": op({
    id: "tenants.create",
    method: "POST",
    path: "/tenants",
    summary: "Create a tenant (multi mode)",
    access: "admin",
    tenant: false,
    input: z.object({
      name: TenantId,
      plan: z.string().min(1).optional(),
      limits: Limits.optional(),
      owners: z.array(z.email()).optional(),
    }),
    output: TenantView,
  }),
  "tenants.update": op({
    id: "tenants.update",
    method: "PATCH",
    path: "/tenants/:tenant",
    summary: "Suspend, resume, or change a tenant's plan and limits (multi mode)",
    access: "admin",
    tenant: false,
    input: z.object({
      tenant: TenantId,
      status: TenantStatus.optional(),
      plan: z.string().min(1).optional(),
      limits: Limits.optional(),
    }),
    output: TenantView,
  }),
  "tenants.delete": op({
    id: "tenants.delete",
    method: "DELETE",
    path: "/tenants/:tenant",
    summary: "Delete a tenant and everything it has (multi mode)",
    access: "admin",
    tenant: false,
    input: z.object({ tenant: TenantId }),
    output: Deleted,
  }),
  "tenants.config": op({
    id: "tenants.config",
    method: "PUT",
    path: "/tenants/:tenant/config",
    summary:
      "Put a tenant's signed desired config from a control plane, creating the tenant; an older or equal version answers the version kept (multi mode)",
    access: "admin",
    tenant: false,
    input: ConfigEnvelope.extend({ tenant: TenantId }),
    output: z.object({ version: z.number().int().positive() }),
  }),
  "tenants.usage": op({
    id: "tenants.usage",
    method: "GET",
    path: "/tenants/usage",
    summary: "Counted usage of every tenant (or one), grouped: one call per rollup (multi mode)",
    access: "admin",
    tenant: false,
    input: UsageQuery.extend({ tenant: TenantId.optional() }),
    output: TenantsUsageView,
  }),
} as const;
