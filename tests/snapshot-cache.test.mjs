import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";

const storageListeners = [];
globalThis.addEventListener = (type, listener) => {
  if (type === "storage") storageListeners.push(listener);
};
const { createSnapshotCache, clearSnapshotCache } = await import("../web/snapshot-cache.js");
const { createSnapshotCache: createPeerCache } = await import("../web/snapshot-cache.js?peer");
delete globalThis.addEventListener;
const [onStorage, onPeerStorage] = storageListeners;

const words = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const otherWords = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";
const record = "test+record/equals=";
const otherRecord = "other-record";
const id = "11".repeat(16);
const otherId = "22".repeat(16);
const address = "tb1z" + "q".repeat(58);
const change = "tb1z" + "p".repeat(58);
const txid = "33".repeat(32);
const raw = "raw transaction should stay out of cache";
const witness = "witness should stay out of cache";
const entries = new Map();
const storageEvents = [];
let blocked = false;
let full = false;

const storage = {
  getItem: name => entries.get(name) ?? null,
  setItem(name, value) {
    if (full) throw new DOMException("Storage full", "QuotaExceededError");
    const oldValue = storage.getItem(name);
    if (oldValue === value) return;
    entries.set(name, value);
    storageEvents.push({ key: name, oldValue, newValue: value, storageArea: storage });
  },
  removeItem(name) {
    const oldValue = storage.getItem(name);
    if (!entries.delete(name)) return;
    storageEvents.push({ key: name, oldValue, newValue: null, storageArea: storage });
  }
};

Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  get() {
    if (blocked) throw new DOMException("Storage blocked", "SecurityError");
    return storage;
  }
});

function snapshot(value = 900, profile = "v2", fingerprint = id) {
  const output = { txid, vout: 0, value, confirmed: true, witness };
  const transaction = { txid, delta: value, time: 160, confirmed: true, outgoing: false, raw };
  const row = { address, branch: 0, index: 1, balance: value, confirmed: value, pending: 0, used: true,
    spendable: value, unconfirmed: 0, phase: "used", current: true, utxos: [output], history: [transaction], raw };
  return {
    id: fingerprint, profile, height: 1850, live: true, freshWallet: true, address, receiveIndex: 1, changeIndex: 0,
    balance: value, confirmed: value, pending: 0, spendable: value, mempoolSpendable: 0,
    reservedConfirmed: 0, reservedUnconfirmed: 0,
    coins: [{ ...output, address, branch: 0, index: 1, raw }], activity: [transaction],
    watched: [row, { ...row, address: change, branch: 1, index: 0, phase: "change", history: [transaction] }],
    saved: "password", words, raw
  };
}

async function decrypt(name, stored) {
  const encoder = new TextEncoder();
  const associatedData = encoder.encode(name);
  const material = await crypto.subtle.importKey("raw", encoder.encode(words), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: encoder.encode("Canopy dashboard snapshot v1"), info: associatedData
  }, material, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  const bytes = Buffer.from(stored, "base64");
  return new TextDecoder().decode(await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: associatedData }, key, bytes.subarray(12)));
}

function pauseNextEncryption() {
  const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
  let release;
  const paused = new Promise(resolve => { release = resolve; });
  let signal;
  const entered = new Promise(resolve => { signal = resolve; });
  Object.defineProperty(crypto.subtle, "encrypt", {
    configurable: true,
    async value(...args) {
      delete crypto.subtle.encrypt;
      signal();
      await paused;
      return encrypt(...args);
    }
  });
  return { entered, release };
}

beforeEach(() => {
  clearSnapshotCache(record);
  clearSnapshotCache(otherRecord);
  entries.clear();
  storageEvents.length = 0;
});

test("persisted snapshots encrypt only dashboard fields and allow authenticated preview", async () => {
  const cache = createSnapshotCache(words, "v2", record);
  const before = Date.now();
  await cache.write(snapshot());
  const [name, first] = [...entries.entries()][0];
  for (const secret of [words, id, address, txid, raw, witness]) {
    assert.ok(!first.includes(secret));
    assert.ok(!Buffer.from(first, "base64").includes(secret));
  }
  const plaintext = await decrypt(name, first);
  for (const omitted of [words, raw, witness, '"saved"', '"live"', '"freshWallet"']) {
    assert.ok(!plaintext.includes(omitted));
  }
  const [cachedAt, stored] = JSON.parse(plaintext);
  assert.ok(cachedAt >= before && cachedAt <= Date.now());
  assert.deepEqual(stored.coins, [{ txid, vout: 0, value: 900, confirmed: true, address, branch: 0, index: 1, policy: "v2" }]);
  assert.deepEqual(stored.activity, [{ txid, delta: 900, time: 160, confirmed: true, outgoing: false }]);
  assert.deepEqual(stored.watched[0].utxos, [{ txid, vout: 0, value: 900, confirmed: true }]);
  assert.deepEqual(stored.watched[0].history, [{ txid, delta: 900, time: 160, confirmed: true }]);
  assert.deepEqual(stored.watched[1].utxos, []);
  assert.deepEqual(stored.watched[1].history, []);

  await cache.write(snapshot());
  assert.equal(entries.get(name), first);
  cache.close();
  assert.equal(await cache.read(), undefined);
  const normalized = "  " + words.toUpperCase().replaceAll(" ", "   ") + "  ";
  const reopened = createSnapshotCache(normalized, "v2", record);
  assert.deepEqual(await reopened.read(), { ...stored, profile: "v2", cachedAt,
    cached: true, live: false, freshWallet: false });
  await reopened.write(snapshot(950));
  assert.notDeepEqual(Buffer.from(entries.get(name), "base64").subarray(0, 12),
    Buffer.from(first, "base64").subarray(0, 12));
  assert.equal((await reopened.read(id)).spendable, 950);
});

test("policy snapshots retain per-policy cursors and watched-address policies", async () => {
  const cache = createSnapshotCache(words, "v4", record);
  const value = snapshot(1_000, "v4", id);
  value.policy = "v5";
  value.cursors = { v4: [1, 0], v5: [2, 1], invalid: [9, 9] };
  value.coins = [{ ...value.coins[0], policy: "v4" }];
  value.watched = [
    { ...value.watched[0], policy: "v4" },
    { ...value.watched[1], policy: "v5" }
  ];
  await cache.write(value);
  const preview = await cache.read();
  assert.equal(preview.policy, "v5");
  assert.deepEqual(preview.cursors, { v4: [1, 0], v5: [2, 1] });
  assert.deepEqual(preview.coins.map(coin => coin.policy), ["v4"]);
  assert.deepEqual(preview.watched.map(row => row.policy), ["v4", "v5"]);
});

test("moved, altered and malformed ciphertext are cache misses", async () => {
  const cache = createSnapshotCache(words, "v2", record);
  await cache.write(snapshot());
  const [name, stored] = [...entries.entries()][0];
  assert.equal(await cache.read(otherId), undefined);
  await cache.write(snapshot(10, "v1"));
  await cache.write(snapshot(10, "v2", otherId));
  assert.equal(entries.get(name), stored);

  const otherProfile = createSnapshotCache(words, "v1", record);
  const otherVault = createSnapshotCache(words, "v2", otherRecord);
  await otherProfile.write(snapshot(12, "v1", otherId));
  await otherVault.write(snapshot(14));
  const [profileKey, vaultKey] = [...entries.keys()].slice(1);
  entries.set(profileKey, stored);
  entries.set(vaultKey, stored);
  assert.equal(await otherProfile.read(), undefined);
  assert.equal(await otherVault.read(), undefined);
  const wrongPhrase = createSnapshotCache(otherWords, "v2", record);
  assert.equal(await wrongPhrase.read(), undefined);

  const reopened = createSnapshotCache(words, "v2", record);
  const altered = Buffer.from(stored, "base64");
  altered[altered.length - 1] ^= 0x80;
  entries.set(name, altered.toString("base64"));
  assert.equal(await reopened.read(), undefined);
  for (const corrupt of ["garbage!", "", "x".repeat(750_000)]) {
    entries.set(name, corrupt);
    assert.equal(await reopened.read(), undefined);
  }
});

test("oversized or invalid snapshots leave the last complete balance and coin list in place", async () => {
  const cache = createSnapshotCache(words, "v2", record);
  await cache.write(snapshot());
  const [name, stored] = [...entries.entries()][0];
  const large = snapshot(1_000);
  large.coins = Array(501).fill(large.coins[0]);
  await cache.write(large);
  assert.equal(entries.get(name), stored);
  await cache.write({ ...snapshot(), address: raw });
  await cache.write({ ...snapshot(), receiveIndex: -1 });
  await cache.write({ ...snapshot(), balance: Infinity });
  assert.equal(entries.get(name), stored);
  const preview = await cache.read();
  assert.equal(preview.spendable, 900);
  assert.equal(preview.coins[0].value, 900);
});

test("only the latest write can win even if older encryption finishes last", async () => {
  const cache = createSnapshotCache(words, "v2", record);
  const gate = pauseNextEncryption();
  const older = cache.write(snapshot(800));
  await gate.entered;
  try {
    await cache.write(snapshot(900));
  } finally {
    gate.release();
  }
  await older;
  assert.equal((await cache.read()).spendable, 900);
});

test("clearing a record clears every profile and invalidates pending writes across reopen", async () => {
  const cache = createSnapshotCache(words, "v2", record);
  const original = createSnapshotCache(words, "v1", record);
  const hybrid = createSnapshotCache(words, "v3", record);
  const hashstone = createSnapshotCache(words, "v4", record);
  const separate = createSnapshotCache(words, "v2", otherRecord);
  await Promise.all([cache.write(snapshot()), original.write(snapshot(111, "v1", otherId)), separate.write(snapshot(222)),
    hybrid.write(snapshot(333, "v3", otherId)), hashstone.write(snapshot(444, "v4", otherId))]);
  assert.equal(entries.size, 5);
  assert.equal((await hybrid.read()).spendable, 333);
  assert.equal((await hashstone.read()).spendable, 444);
  const gate = pauseNextEncryption();
  const old = cache.write(snapshot(700));
  await gate.entered;
  try {
    clearSnapshotCache(record);
    assert.equal(entries.size, 1);
    assert.equal(await original.read(), undefined);
    assert.equal(await cache.read(), undefined);
    assert.equal(await hybrid.read(), undefined);
    assert.equal(await hashstone.read(), undefined);
    const reopened = createSnapshotCache(words, "v2", record);
    await reopened.write(snapshot(123));
    cache.close();
    assert.equal((await reopened.read()).spendable, 123);
  } finally {
    gate.release();
  }
  await old;
  const reopened = createSnapshotCache(words, "v2", record);
  assert.equal((await reopened.read()).spendable, 123);
  assert.equal((await separate.read()).spendable, 222);
});

test("closing and observing a removed entry fence writes, and persistence failures are benign", async () => {
  const unsaved = createSnapshotCache(words, "v2", undefined);
  await unsaved.write(snapshot());
  assert.equal(await unsaved.read(), undefined);
  const closed = createSnapshotCache(words, "v2", record);
  const pending = closed.write(snapshot());
  closed.close();
  await pending;
  assert.equal(entries.size, 0);

  const cache = createSnapshotCache(words, "v2", record);
  full = true;
  try {
    await cache.write(snapshot());
    assert.equal(await cache.read(), undefined);
  } finally {
    full = false;
  }
  blocked = true;
  try {
    assert.equal(await cache.read(), undefined);
    await cache.write(snapshot());
    clearSnapshotCache(record);
  } finally {
    blocked = false;
  }

  const open = createSnapshotCache(words, "v2", record);
  await open.write(snapshot());
  const [name] = entries.keys();
  onStorage({ key: name, newValue: null, storageArea: storage });
  await open.write(snapshot(800));
  assert.equal(await open.read(), undefined);
  assert.equal(entries.size, 0);
});

test("reset reaches another tab with its first snapshot pending", async () => {
  const peer = createPeerCache(words, "v2", record);
  const gate = pauseNextEncryption();
  const pending = peer.write(snapshot());
  await gate.entered;
  try {
    assert.equal(entries.size, 0);
    clearSnapshotCache(record);
    assert.equal(entries.size, 0);
    const events = storageEvents.splice(0);
    assert.ok(events.some(event => event.key.endsWith("/v2") && event.oldValue === "" && event.newValue === null));
    for (const event of events) onPeerStorage(event);
    assert.equal(storageEvents.length, 0);
  } finally {
    gate.release();
  }
  await pending;
  assert.equal(await peer.read(), undefined);
  assert.equal(entries.size, 0);
});

test("clearing local storage in another tab invalidates open handles", async () => {
  const peer = createPeerCache(words, "v2", record);
  await peer.write(snapshot());
  onPeerStorage({ key: null, newValue: null, storageArea: {} });
  assert.equal((await peer.read()).spendable, 900);
  entries.clear();
  storageEvents.length = 0;
  onPeerStorage({ key: null, newValue: null, storageArea: storage });
  await peer.write(snapshot(800));
  assert.equal(await peer.read(), undefined);
  assert.equal(entries.size, 0);
  assert.equal(storageEvents.length, 0);
});
