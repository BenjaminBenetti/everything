import assert from "node:assert/strict";
import { test } from "node:test";
import { ReadbackVolume } from "../adapter/readback-volume.js";

test("only an integer percentage survives a reload, including silence", () => {
  const saved = new Map<string, string>();
  const storage = () => ({
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => saved.set(key, value),
  });
  const volume = new ReadbackVolume(storage);
  assert.equal(volume.snapshot(), 100);
  assert.equal(saved.size, 0);
  volume.set(41);
  assert.deepEqual([...saved], [["everything-readback-volume", "41"]]);
  assert.equal(new ReadbackVolume(storage).snapshot(), 41);
  volume.set(-1);
  assert.equal(new ReadbackVolume(storage).snapshot(), 0);
  volume.set(101);
  assert.equal(new ReadbackVolume(storage).snapshot(), 100);

  for (const invalid of [
    "",
    " ",
    "NaN",
    "Infinity",
    "-1",
    "101",
    "1e1",
    "5.5",
    "{}",
  ]) {
    saved.set("everything-readback-volume", invalid);
    assert.equal(new ReadbackVolume(storage).snapshot(), 100);
  }
});

test("blocked, unreadable and full storage leave a usable in-memory volume", () => {
  const blocked = (): never => {
    throw new Error("Storage denied");
  };
  for (const storage of [
    blocked,
    () => ({ getItem: blocked, setItem: blocked }),
    () => ({ getItem: () => "80", setItem: blocked }),
  ]) {
    const volume = new ReadbackVolume(storage);
    const changes: number[] = [];
    const unsubscribe = volume.subscribe(() => changes.push(volume.snapshot()));
    volume.set(22);
    volume.set(NaN);
    volume.set(Infinity);
    assert.equal(volume.snapshot(), 22);
    unsubscribe();
    volume.set(0);
    assert.equal(volume.snapshot(), 0);
    assert.deepEqual(changes, [22]);
  }
});
