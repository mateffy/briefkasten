import { describe, expect, it } from "vitest";
import { fakeSql } from "./test/fakes";
import { hasTables, objectSqlDriver } from "./sql";

describe("objectSqlDriver", () => {
  it("runs a schema, queries rows and counts the rows a statement changed", () => {
    const sql = fakeSql();
    const driver = objectSqlDriver(sql);
    driver.script("CREATE TABLE t (a TEXT); CREATE TABLE u (b TEXT);");
    expect(driver.run("INSERT INTO t (a) VALUES (?), (?)", "x", "y")).toBe(2);
    expect(driver.all("SELECT a FROM t WHERE a = ?", "y")).toEqual([{ a: "y" }]);
    expect(driver.run("DELETE FROM t")).toBe(2);
  });
});

describe("hasTables", () => {
  it("says whether the object kept anything yet", () => {
    const sql = fakeSql();
    expect(hasTables(sql)).toBe(false);
    sql.exec("CREATE TABLE kv (key TEXT)");
    expect(hasTables(sql)).toBe(true);
  });
});
