import { BriefkastenError } from "./errors";
import { rotatedSecrets } from "./secrets";
import {
  DEFAULT_PROJECT,
  withDefaultProject,
  type ProjectShape,
  type Route,
  type SourceShape,
  type DeliveryPolicy,
  type TenantShape,
  type Token,
} from "./model";

/**
 * A change to a tenant, as the management API asks for it. A config source applies it to
 * whatever it keeps (a file, a stored tenant) with {@link applyMutation}, so every source edits
 * the same way and refuses the same things.
 */
export type Mutation =
  | { readonly kind: "project.create"; readonly project: string }
  | { readonly kind: "project.delete"; readonly project: string }
  | {
      readonly kind: "source.create";
      readonly project: string;
      readonly source: string;
      readonly adapter: string;
      readonly options: Readonly<Record<string, unknown>>;
      /** Its first secret. */
      readonly secret: string;
      /** When it is made (epoch ms). */
      readonly at: number;
    }
  | {
      readonly kind: "source.update";
      readonly project: string;
      readonly source: string;
      readonly options?: Readonly<Record<string, unknown>>;
      /** A new secret: it comes first, and the others keep verifying for `graceSeconds`. */
      readonly rotate?: {
        readonly secret: string;
        readonly graceSeconds: number;
        /** When it is rotated (epoch ms). */
        readonly at: number;
      };
    }
  | { readonly kind: "source.delete"; readonly project: string; readonly source: string }
  | { readonly kind: "routes.set"; readonly project: string; readonly routes: readonly Route[] }
  | { readonly kind: "token.create"; readonly name: string; readonly token: Token }
  | {
      readonly kind: "token.update";
      readonly name: string;
      /** A subscriber's new delivery policy. */
      readonly delivery: DeliveryPolicy;
    }
  | { readonly kind: "token.delete"; readonly name: string };

/** How the keeper holds what a mutation brings: a secret, a token. */
export interface Keep<S, T> {
  /**
   * The secret as the keeper holds it: the value, or a reference to where it put it. `at` (epoch
   * ms) is when it was made, so a keeper can tell a source's secrets apart.
   */
  secret(value: string, project: string, source: string, at: number): S;
  token(token: Token): T;
  /** The token with a new delivery policy. */
  delivery(token: T, delivery: DeliveryPolicy): T;
}

function projectOf<S, T>(shape: TenantShape<S, T>, project: string): ProjectShape<S> {
  const found = shape.projects[project];
  if (found === undefined) {
    throw new BriefkastenError("not_found", `no project ${project}`);
  }
  return found;
}

function sourceOf<S>(project: ProjectShape<S>, name: string, source: string): SourceShape<S> {
  const found = project.sources[source];
  if (found === undefined) {
    throw new BriefkastenError("not_found", `no source ${source} in project ${name}`);
  }
  return found;
}

function withProject<S, T>(
  shape: TenantShape<S, T>,
  project: string,
  value: ProjectShape<S>,
): TenantShape<S, T> {
  return { ...shape, projects: { ...shape.projects, [project]: value } };
}

function without<V>(record: Readonly<Record<string, V>>, key: string): Record<string, V> {
  return Object.fromEntries(Object.entries(record).filter(([each]) => each !== key));
}

/** The shape after the mutation; a conflict or a missing name is an {@link BriefkastenError}. */
export function applyMutation<S, T>(
  given: TenantShape<S, T>,
  mutation: Mutation,
  keep: Keep<S, T>,
): TenantShape<S, T> {
  const shape = withDefaultProject(given);
  switch (mutation.kind) {
    case "project.create": {
      if (shape.projects[mutation.project] !== undefined) {
        throw new BriefkastenError("conflict", `project ${mutation.project} exists`);
      }
      return withProject(shape, mutation.project, { sources: {}, routes: [] });
    }
    case "project.delete": {
      if (mutation.project === DEFAULT_PROJECT) {
        throw new BriefkastenError(
          "bad_request",
          "the default project always exists: delete its sources instead",
        );
      }
      projectOf(shape, mutation.project);
      return { ...shape, projects: without(shape.projects, mutation.project) };
    }
    case "source.create": {
      const project = projectOf(shape, mutation.project);
      if (project.sources[mutation.source] !== undefined) {
        throw new BriefkastenError(
          "conflict",
          `source ${mutation.source} exists in project ${mutation.project}`,
        );
      }
      const source: SourceShape<S> = {
        adapter: mutation.adapter,
        options: mutation.options,
        secrets: [
          {
            value: keep.secret(mutation.secret, mutation.project, mutation.source, mutation.at),
            expiresAt: null,
          },
        ],
      };
      return withProject(shape, mutation.project, {
        ...project,
        sources: { ...project.sources, [mutation.source]: source },
      });
    }
    case "source.update": {
      const project = projectOf(shape, mutation.project);
      const source = sourceOf(project, mutation.project, mutation.source);
      const { rotate } = mutation;
      const next: SourceShape<S> = {
        adapter: source.adapter,
        options: mutation.options ?? source.options,
        secrets:
          rotate === undefined
            ? source.secrets
            : rotatedSecrets(
                source.secrets,
                keep.secret(rotate.secret, mutation.project, mutation.source, rotate.at),
                rotate.graceSeconds,
                rotate.at,
              ),
      };
      return withProject(shape, mutation.project, {
        ...project,
        sources: { ...project.sources, [mutation.source]: next },
      });
    }
    case "source.delete": {
      const project = projectOf(shape, mutation.project);
      sourceOf(project, mutation.project, mutation.source);
      return withProject(shape, mutation.project, {
        ...project,
        sources: without(project.sources, mutation.source),
      });
    }
    case "routes.set": {
      const project = projectOf(shape, mutation.project);
      return withProject(shape, mutation.project, { ...project, routes: mutation.routes });
    }
    case "token.create": {
      if (shape.tokens[mutation.name] !== undefined) {
        throw new BriefkastenError("conflict", `token ${mutation.name} exists`);
      }
      return { ...shape, tokens: { ...shape.tokens, [mutation.name]: keep.token(mutation.token) } };
    }
    case "token.update": {
      const token = shape.tokens[mutation.name];
      if (token === undefined) {
        throw new BriefkastenError("not_found", `no token ${mutation.name}`);
      }
      return {
        ...shape,
        tokens: { ...shape.tokens, [mutation.name]: keep.delivery(token, mutation.delivery) },
      };
    }
  }
  // token.delete, the one kind left.
  if (shape.tokens[mutation.name] === undefined) {
    throw new BriefkastenError("not_found", `no token ${mutation.name}`);
  }
  return { ...shape, tokens: without(shape.tokens, mutation.name) };
}
