import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { records, writeRecord } from "../service/record-file.js";

async function collect(path: string) {
  const result: string[] = [];
  for await (const record of records(path)) result.push(record);
  return result;
}

test("framed JSON preserves PostgreSQL numeric values and rejects incomplete records", async () => {
  const root = await mkdtemp(join(tmpdir(), "catalog-fixture-"));
  try {
    const path = join(root, "rows");
    const dbText = '{"sequence":9223372036854775801,"label":"fixture"}';
    const out = await open(path, "wx", 0o600);
    try {
      await writeRecord(out, dbText);
    } finally {
      await out.close();
    }
    assert.deepEqual(await collect(path), [dbText]);
    await writeFile(path, Buffer.from([0, 0, 0, 5, 1]));
    await assert.rejects(collect(path), /Truncated/);
    await writeFile(path, Buffer.from([255, 255, 255, 255]));
    await assert.rejects(collect(path), /size/);
  } finally {
    await rm(root, { recursive: true });
  }
});
