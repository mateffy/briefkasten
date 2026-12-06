import { describe, expect, it } from "vitest";
import { operations } from "./api";
import { recordOf } from "./object";
import { openApiDocument } from "./openapi";

const document = openApiDocument("1.2.3");
const paths = recordOf(document["paths"]);

function entry(path: string, method: string): Record<string, unknown> {
  return recordOf(recordOf(paths[path])[method]);
}

describe("openApiDocument", () => {
  it("describes the API with its version and bearer auth", () => {
    expect(document["openapi"]).toBe("3.1.0");
    expect(recordOf(document["info"])["version"]).toBe("1.2.3");
    expect(document["security"]).toEqual([{ bearer: [] }]);
  });

  it("has every operation, a tenant's with the tenant header and no /tenants/{tenant} copies", () => {
    const ids = Object.values(paths).flatMap((methods) =>
      Object.values(recordOf(methods)).map((each) => recordOf(each)["operationId"]),
    );
    for (const operation of operations()) {
      expect(ids).toContain(operation.id);
    }
    expect(entry("/api/v1/projects", "get")["operationId"]).toBe("projects.list");
    expect(
      Object.keys(paths).filter((path) => path.startsWith("/api/v1/tenants/{tenant}/")),
    ).toEqual(["/api/v1/tenants/{tenant}/config"]);
    expect(entry("/api/v1/projects", "get")["parameters"]).toContainEqual({
      name: "briefkasten-tenant",
      in: "header",
      required: false,
      description: "The tenant an admin token acts on",
      schema: { type: "string" },
    });
  });

  it("puts a GET's input in path and query parameters", () => {
    const sources = entry("/api/v1/projects/{project}/sources", "get");
    const inPath = Array.isArray(sources["parameters"]) ? sources["parameters"].map(recordOf) : [];
    expect(inPath.find((each) => each["name"] === "project")).toMatchObject({
      name: "project",
      in: "path",
      required: true,
    });
    const list = entry("/api/v1/events", "get");
    const parameters = Array.isArray(list["parameters"]) ? list["parameters"].map(recordOf) : [];
    expect(parameters.find((each) => each["name"] === "limit")).toMatchObject({
      in: "query",
      required: false,
    });
    expect(list["requestBody"]).toBeUndefined();
  });

  it("puts a POST's input in a JSON body without the path parameters", () => {
    const create = entry("/api/v1/projects/{project}/sources", "post");
    const body = recordOf(
      recordOf(recordOf(recordOf(create["requestBody"])["content"])["application/json"])["schema"],
    );
    expect(Object.keys(recordOf(body["properties"]))).not.toContain("project");
    expect(body["required"]).toEqual(["adapter"]);
    const parameters = Array.isArray(create["parameters"]) ? create["parameters"] : [];
    expect(parameters.map((each) => recordOf(each)["name"])).toEqual([
      "project",
      "briefkasten-tenant",
    ]);
  });

  it("keeps a body without required fields as it is", () => {
    const start = entry("/api/v1/auth/device", "post");
    const body = recordOf(
      recordOf(recordOf(recordOf(start["requestBody"])["content"])["application/json"])["schema"],
    );
    expect(body["required"]).toBeUndefined();
    expect(start["security"]).toEqual([]);
  });
});
