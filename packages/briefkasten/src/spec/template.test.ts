import { describe, expect, it } from "vitest";
import {
  TemplateError,
  atPath,
  parseTemplate,
  pathSteps,
  render,
  renderBytes,
  renderJson,
  sourceText,
  valueOfTemplate,
  type Scope,
} from "./template";

function scope(more: Partial<Scope> = {}): Scope {
  return {
    method: "POST",
    url: "https://hooks.example/hooks/ci?target=q",
    headers: new Headers({ "x-github-event": "pull_request", "x-empty": "" }),
    query: new URLSearchParams("target=q"),
    body: new TextEncoder().encode('{"action":"opened"}'),
    json: {
      action: "opened",
      number: 42,
      flag: false,
      nothing: null,
      repository: { full_name: "acme/shop" },
      list: [{ id: "a" }, { id: "b" }],
      "odd-key": { "x.y": "odd" },
      message: { chat: { id: 7 } },
    },
    form: new URLSearchParams("command=/deploy"),
    rest: "/ci/main/",
    pairs: new Map([["t", "1700000000"]]),
    item: { id: "item-1" },
    inputs: { publicKey: "abc" },
    timestamp: Date.parse("2026-12-06T12:00:00.000Z"),
    hmac: (message) => Promise.resolve(`hmac(${new TextDecoder().decode(message)})`),
    ...more,
  };
}

describe("parsing", () => {
  it("reads text, values, alternatives, optional parts, escapes and an hmac", () => {
    expect(parseTemplate("a\\{b\\}\\[c\\]\\\\")).toEqual([{ kind: "text", text: "a{b}[c]\\" }]);
    expect(parseTemplate("{json:a|b.c}")).toEqual([
      {
        kind: "value",
        alternatives: [
          { kind: "json", arg: "a" },
          { kind: "json", arg: "b.c" },
        ],
      },
    ]);
    expect(parseTemplate("{header:x|query:t|rest}")).toEqual([
      {
        kind: "value",
        alternatives: [{ kind: "header", arg: "x" }, { kind: "query", arg: "t" }, { kind: "rest" }],
      },
    ]);
    expect(parseTemplate("[.{json:a}]")[0]).toMatchObject({ kind: "optional" });
    expect(parseTemplate("{hmac:{json:a}}")[0]).toMatchObject({ kind: "hmac" });
    // Parsed once, then reused.
    expect(parseTemplate("{json:a|b.c}")).toBe(parseTemplate("{json:a|b.c}"));
  });

  it("refuses what is not a template", () => {
    for (const bad of [
      "{nope}",
      "{json}",
      "{rest|}",
      "a]",
      "a}",
      "[a",
      "{json:a",
      "{hmac:a",
      "\\x",
      "\\",
    ]) {
      expect(() => parseTemplate(bad), bad).toThrow(TemplateError);
    }
  });
});

describe("JSON paths", () => {
  it("read dots, indexes and quoted keys, from the root with or without $", () => {
    expect(pathSteps('$.a.b[0]["odd-key"]')).toEqual(["a", "b", 0, "odd-key"]);
    expect(pathSteps("$")).toEqual([]);
    expect(pathSteps("")).toEqual([]);
    expect(() => pathSteps("a..b")).toThrow("does not parse");
    const json = scope().json;
    expect(atPath(json, "list[1].id")).toBe("b");
    expect(atPath(json, '["odd-key"]["x.y"]')).toBe("odd");
    expect(atPath(json, "number.deeper")).toBeUndefined();
    expect(atPath(json, "missing")).toBeUndefined();
  });
});

describe("rendering", () => {
  it("fills every kind of value", async () => {
    const each = scope();
    expect(await render("{header:X-GitHub-Event}[.{json:action}]", each)).toBe(
      "pull_request.opened",
    );
    expect(await render("{query:target}/{form:command}/{pair:t}/{item:id}", each)).toBe(
      "q//deploy/1700000000/item-1",
    );
    expect(await render("{firstKey:edited_message,message}", each)).toBe("message");
    expect(await render("{input:publicKey}|{method}|{url}|{rest}|{timestamp}", each)).toBe(
      "abc|POST|https://hooks.example/hooks/ci?target=q|ci/main|2026-12-06T12:00:00.000Z",
    );
    expect(await render("{body}", each)).toBe('{"action":"opened"}');
    expect(await render("{json:missing|body}", each)).toBe('{"action":"opened"}');
    expect(await render("{json:number}-{json:flag}-{json:repository}", each)).toBe(
      '42-false-{"full_name":"acme/shop"}',
    );
    expect(await render("{hmac:{json:action}}", each)).toBe("hmac(opened)");
  });

  it("drops an optional part with a missing value, and is missing for a missing required one", async () => {
    const each = scope();
    expect(await render("a[.{json:nothing}][.{header:x-empty}]", each)).toBe("a");
    expect(await render("a.{json:missing}", each)).toBeUndefined();
    expect(await render("{json:missing|nothing|action}", each)).toBe("opened");
    expect(await render("{firstKey:x,y}", each)).toBeUndefined();
    expect(await render("{timestamp}", scope({ timestamp: undefined }))).toBeUndefined();
    expect(await render("{form:command}", scope({ form: undefined }))).toBeUndefined();
    expect(await render("{hmac:x}", scope({ hmac: undefined }))).toBeUndefined();
    expect(await render("{hmac:{json:missing}}", each)).toBeUndefined();
    expect(await render("{query:none}{header:none}{input:none}", each)).toBeUndefined();
  });

  it("keeps the body's bytes as they are", async () => {
    const body = Uint8Array.from([0xff, 0x00, 0x41]);
    const bytes = await renderBytes("v0:{body}", scope({ body }));
    expect([...(bytes ?? [])]).toEqual([0x76, 0x30, 0x3a, 0xff, 0x00, 0x41]);
    expect(await renderBytes("{json:missing}", scope())).toBeUndefined();
  });

  it("keeps a lone value's JSON type, and renders JSON with templates in its strings", async () => {
    const each = scope();
    expect(await valueOfTemplate("{json:number}", each)).toBe(42);
    expect(await valueOfTemplate("{json:nothing}", each)).toBeUndefined();
    expect(await valueOfTemplate("#{json:number}", each)).toBe("#42");
    expect(
      await renderJson(
        { challenge: "{json:action}", list: ["{json:missing}", 1, true, null], deep: { n: 2 } },
        each,
      ),
    ).toEqual({ challenge: "opened", list: ["", 1, true, null], deep: { n: 2 } });
  });

  it("reads a value source: a header, a query, a JSON path, a form field or a template", async () => {
    const each = scope();
    expect(await sourceText({ header: "x-github-event" }, each)).toBe("pull_request");
    expect(await sourceText({ query: "target" }, each)).toBe("q");
    expect(await sourceText({ json: "message.chat.id" }, each)).toBe("7");
    expect(await sourceText({ form: "command" }, each)).toBe("/deploy");
    expect(await sourceText({ template: "{pair:t}" }, each)).toBe("1700000000");
    expect(await sourceText({ json: "nothing" }, each)).toBeUndefined();
  });
});

describe("the event scope", () => {
  const eventScope = {
    event: {
      project: "acme-shop",
      adapter: "github",
      source: "gh",
      target: "octo/repo:pull:12",
      event: "pull_request.opened",
      body: { pull_request: { number: 12 }, issue: null },
    },
  };

  it("reads the event's fields and its body", async () => {
    expect(await render("{target}", eventScope)).toBe("octo/repo:pull:12");
    expect(await render("{project}/{adapter}/{source}:{event}", eventScope)).toBe(
      "acme-shop/github/gh:pull_request.opened",
    );
    expect(await render("{json:issue.number|pull_request.number|target}", eventScope)).toBe("12");
    expect(await render("{json:missing}", eventScope)).toBeUndefined();
    expect(await render("[{json:missing}]{target}", eventScope)).toBe("octo/repo:pull:12");
  });

  it("refuses what only a request has, and an event lookup in a request template", () => {
    expect(() => parseTemplate("{header:x}", "event")).toThrow("an event template has no {header}");
    expect(() => parseTemplate("{hmac:{target}}", "event")).toThrow(
      "an event template has no {hmac:…}",
    );
    expect(() => parseTemplate("[{body}]", "event")).toThrow("has no {body}");
    expect(() => parseTemplate("{target}")).toThrow("a request template has no {target}");
    expect(() => parseTemplate("{hmac:{target}}")).toThrow("a request template has no {target}");
    expect(parseTemplate("{json:a}", "event")).toEqual(parseTemplate("{json:a}"));
  });
});
