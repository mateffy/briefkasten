import { table } from "./output";
import { deleted, printer, type Group } from "./print";

/** `briefkasten tenant …`: a multi instance's tenants, with an admin token. */
export const TENANT_GROUP = {
  description: "Tenants (multi mode, admin token)",
  specs: [
    {
      name: "ls",
      op: "tenants.list",
      description: "List the tenants",
      print: printer("tenants.list", (output, io) => {
        for (const line of table(
          output.tenants.map((each) => [each.name, each.status, each.plan, `v${each.version}`]),
        )) {
          io.out(line);
        }
      }),
    },
    {
      name: "add",
      op: "tenants.create",
      description: "Create a tenant",
      fields: [
        { arg: "name", description: "The tenant's name", kind: "positional" },
        { arg: "plan", description: "Its plan", kind: "string" },
        {
          arg: "owner",
          field: "owners",
          description: "An owner's email (repeatable)",
          kind: "list",
        },
      ],
      print: printer("tenants.create", (output, io) => io.out(`tenant ${output.name} created`)),
    },
    {
      name: "rm",
      op: "tenants.delete",
      description: "Delete a tenant and everything it has",
      fields: [{ arg: "tenant", description: "The tenant", kind: "positional" }],
      print: deleted("tenant"),
    },
    {
      name: "suspend",
      op: "tenants.update",
      description: "Suspend a tenant: its hooks are refused",
      fields: [{ arg: "tenant", description: "The tenant", kind: "positional" }],
      fixed: { status: "suspended" },
      print: printer("tenants.update", (output, io) =>
        io.out(`tenant ${output.name} ${output.status}`),
      ),
    },
    {
      name: "resume",
      op: "tenants.update",
      description: "Resume a suspended tenant",
      fields: [{ arg: "tenant", description: "The tenant", kind: "positional" }],
      fixed: { status: "active" },
      print: printer("tenants.update", (output, io) =>
        io.out(`tenant ${output.name} ${output.status}`),
      ),
    },
  ],
} as const satisfies Group;
