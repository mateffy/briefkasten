import { describe, expect, it } from "vitest";
import * as node from "./node";

describe("@briefkasten/server/node", () => {
  it("exposes the Node runtime: files, SQLite, SMTP, node:http with WebSocket upgrades", () => {
    expect(Object.keys(node).toSorted()).toEqual(
      [
        "LOCAL",
        "SECRETS_FILE",
        "acceptWebSocket",
        "configDirectory",
        "configFile",
        "documentConfigSource",
        "envSecrets",
        "fileSecrets",
        "mailerOf",
        "nodeAdapterRegistry",
        "openInstance",
        "openLocal",
        "rejectUpgrade",
        "secretKey",
        "secretResolver",
        "serveInstance",
        "serveNode",
        "smtpMailer",
        "sqliteStores",
        "toRequest",
        "upgradeHandler",
        "writeAtomic",
      ].toSorted(),
    );
  });
});
