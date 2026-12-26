import test from "node:test";
import assert from "node:assert/strict";
import { renderSqlBatch, sqlLiteral } from "../scripts/cf.mjs";

test("B5R: D1 multi-statement renderer escapes values and never rewrites question marks inside strings", () => {
  const sql = renderSqlBatch([
    { sql: "SELECT ? AS a, ? AS b", params: ["O'Brien ?", "ısırgan"] },
    { sql: "SELECT ? AS c", params: [null] },
    { sql: "SELECT ? AS d", params: [42] },
  ]);
  assert.equal(sql, "SELECT 'O''Brien ?' AS a, 'ısırgan' AS b;\nSELECT NULL AS c;\nSELECT 42 AS d;");
  assert.equal(sqlLiteral(false), "0");
  assert.throws(() => sqlLiteral(Number.NaN), /non-finite/);
  assert.throws(() => renderSqlBatch([{ sql: "SELECT ?", params: [] }]), /too few parameters/);
  assert.throws(() => renderSqlBatch([{ sql: "SELECT 1", params: [1] }]), /parameters for 0 placeholders/);
});
