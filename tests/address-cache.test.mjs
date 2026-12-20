import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../web/address-cache.js", import.meta.url), "utf8");
const { createAddressCache: createCache, clearAddressCache } = await import("data:text/javascript;charset=utf-8," + encodeURIComponent(source));
const createAddressCache = (words, walletId, recordId) => createCache(words, walletId, recordId, "v2");
const words = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const otherWords = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";
const walletId = "test-wallet";
const recordId = "test-record";
const batch = Buffer.alloc(4 * 48 + 32, 0x11).toString("base64");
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

test("v3 and v2 caches cannot reuse one another's ciphertext even with the same wallet ID", async () => {
  const v2 = createAddressCache(words, walletId, recordId);
  const v3 = createCache(words, walletId, recordId, "v3");
  await v2.write(0, 0, 4, batch);
  assert.equal(await v3.read(0, 0, 4), undefined);
  const [v2Name, v2Entry] = [...entries.entries()][0];
  const v3Name = v2Name.replace("/v2/", "/v3/");
  entries.set(v3Name, v2Entry);
  assert.equal(await v3.read(0, 0, 4), undefined);
  await v3.write(0, 0, 4, batch);
  assert.equal(await v3.read(0, 0, 4), batch);
  assert.equal(entries.get(v2Name), v2Entry);
  clearAddressCache(recordId);
  assert.equal(entries.size, 0);
});

test("v4 caches store SHRINCS and P-521 keys separately from v3", async () => {
  const v3 = createCache(words, walletId, recordId, "v3");
  const v4 = createCache(words, walletId, recordId, "v4");
  await v3.write(0, 0, 4, batch);
  assert.equal(await v4.read(0, 0, 4), undefined);
  const [v3Name, v3Entry] = [...entries.entries()][0];
  const v4Name = v3Name.replace("/v3/", "/v4/");
  entries.set(v4Name, v3Entry);
  assert.equal(await v4.read(0, 0, 4), undefined);
  await v4.write(0, 0, 4, batch);
  assert.equal(entries.get(v4Name), v3Entry);
  const v4Batch = Buffer.alloc(4 * (48 + 66) + 32, 0x22).toString("base64");
  await v4.write(0, 0, 4, v4Batch);
  assert.notEqual(entries.get(v4Name), v3Entry);
  assert.equal(await v4.read(0, 0, 4), v4Batch);
  assert.equal(await v3.read(0, 0, 4), batch);
  clearAddressCache(recordId);
  assert.equal(entries.size, 0);
});

test("policy caches are isolated and v7 uses the SHRINCS-only key layout", async () => {
  const v5 = createCache(words, walletId, recordId, "v4-v5");
  const v6 = createCache(words, walletId, recordId, "v4-v6");
  const v7 = createCache(words, walletId, recordId, "v4-v7");
  const p521Batch = Buffer.alloc(4 * (48 + 66) + 32, 0x33).toString("base64");
  const shrincsBatch = Buffer.alloc(4 * 48 + 32, 0x44).toString("base64");
  await v5.write(0, 0, 4, p521Batch);
  assert.equal(await v6.read(0, 0, 4), undefined);
  assert.equal(await v7.read(0, 0, 4), undefined);
  assert.equal(await v7.write(0, 0, 4, p521Batch), undefined);
  await v7.write(0, 0, 4, shrincsBatch);
  assert.equal(await v7.read(0, 0, 4), shrincsBatch);
  assert.equal(await v5.read(0, 0, 4), p521Batch);
  clearAddressCache(recordId);
  assert.equal(entries.size, 0);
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
