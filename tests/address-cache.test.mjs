import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../web/address-cache.js", import.meta.url), "utf8");
const { createAddressCache, clearAddressCache } = await import("data:text/javascript;charset=utf-8," + encodeURIComponent(source));
const words = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const otherWords = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";
const walletId = "test-wallet";
const recordId = "test-record";
const batch = Buffer.alloc(4 * 2 * (48 + 66) + 32, 0x11).toString("base64");
const entries = new Map();
let storageEnabled = true;

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  get() {
    if (!storageEnabled) throw new DOMException("Storage blocked", "SecurityError");
    return {
      get length() { return entries.size; },
      key: index => [...entries.keys()][index],
      getItem: name => entries.get(name) ?? null,
      setItem: (name, value) => entries.set(name, value),
      removeItem: name => entries.delete(name)
    };
  }
});

test("saved cache is encrypted and uses a fresh IV on each write", async () => {
  const cache = createAddressCache(words, walletId, recordId);
  await cache.write(0, 0, 4, batch);
  const [name, first] = [...entries.entries()][0];
  assert.ok(first);
  assert.ok(!first.includes(batch));
  await cache.write(0, 0, 4, batch);
  assert.notEqual(entries.get(name), first);
  cache.close();
  assert.equal(await cache.read(0, 0, 4), undefined);
  const normalized = createAddressCache("  " + words.toUpperCase().replaceAll(" ", "   ") + "  ", walletId, recordId);
  assert.equal(await normalized.read(0, 0, 4), batch);
  clearAddressCache(recordId);
  assert.equal(entries.size, 0);
});

test("wrong key, wrong scope, malformed or moved data are cache misses", async () => {
  const cache = createAddressCache(words, walletId, recordId);
  await cache.write(0, 0, 4, batch);
  const [name, value] = [...entries.entries()][0];
  const wrongPhrase = createAddressCache(otherWords, walletId, recordId);
  const wrongWallet = createAddressCache(words, "another-wallet", recordId);
  const wrongRecord = createAddressCache(words, walletId, "another-record");
  assert.equal(await wrongPhrase.read(0, 0, 4), undefined);
  assert.equal(await wrongWallet.read(0, 0, 4), undefined);
  assert.equal(await wrongRecord.read(0, 0, 4), undefined);
  assert.equal(await cache.read(0, 0, 3), undefined);
  entries.set(name.replace(/\/0\/0$/, "/1/0"), value);
  entries.set(name.replace(/\/0\/0$/, "/0/4"), value);
  entries.set(name.replace(recordId, "another-record"), value);
  assert.equal(await cache.read(1, 0, 4), undefined);
  assert.equal(await cache.read(0, 4, 4), undefined);
  assert.equal(await wrongRecord.read(0, 0, 4), undefined);
  entries.set(name, (value[0] === "A" ? "B" : "A") + value.slice(1));
  assert.equal(await cache.read(0, 0, 4), undefined);
  entries.set(name, "invalid");
  assert.equal(await cache.read(0, 0, 4), undefined);
  clearAddressCache(recordId);
  assert.equal(entries.size, 1);
  clearAddressCache("another-record");
  assert.equal(entries.size, 0);
});

test("the address cache requires both key sets and ignores retired entries", async () => {
  const cache = createAddressCache(words, walletId, recordId);
  const old = "shrincsnet-wallet/address-cache/v4-v8/" + recordId + "/0/0";
  entries.set(old, "old ciphertext");
  for (const size of [48, 48 + 66]) {
    const truncated = Buffer.alloc(2 * size + 32, 0x55).toString("base64");
    await cache.write(0, 0, 2, truncated);
    assert.equal(await cache.read(0, 0, 2), undefined);
  }
  const bothSets = Buffer.alloc(2 * 2 * (48 + 66) + 32, 0x66).toString("base64");
  await cache.write(0, 0, 2, bothSets);
  assert.equal(await cache.read(0, 0, 2), bothSets);
  clearAddressCache(recordId);
  assert.deepEqual([...entries], [[old, "old ciphertext"]]);
  entries.clear();
});

test("closing the cache invalidates pending writes and unavailable storage is optional", async () => {
  const cache = createAddressCache(words, walletId, recordId);
  assert.equal(await cache.write(0, 500, 4, batch), undefined);
  assert.equal(await cache.write(0, 0, 4, "invalid"), undefined);
  assert.equal(entries.size, 0);
  const pending = cache.write(0, 0, 4, batch);
  cache.close();
  await pending;
  assert.equal(entries.size, 0);
  const unavailable = createAddressCache(words, walletId, recordId);
  storageEnabled = false;
  try {
    assert.equal(await unavailable.read(0, 0, 4), undefined);
    await unavailable.write(0, 0, 4, batch);
    clearAddressCache(recordId);
  } finally {
    storageEnabled = true;
  }
  assert.equal(entries.size, 0);
});
