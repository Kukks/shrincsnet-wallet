import assert from "node:assert/strict";
import test from "node:test";
import {
  API, GENESIS, HASHCOVER_BLOCK, HASHCOVER_HEIGHT, networkStatus, scanAddress, getUtxos,
  getRawTx, getFees, broadcast, faucetUrl, explorerTx, openWalletScanner
} from "../web/network.js";

const address = "tb1zd8qd9ha9sult899pgpjqd7lqwfnsjkta98djs533e084rcpuhhpqye7xhs";
const script = "522069c0d2dfa5873eb394a1406406fbe0726709597d29db285231cbcf51e03cbdc2";
const raw = "00".repeat(20);
const tip = "1".repeat(64);
const txid = "2".repeat(64);
const spender = "3".repeat(64);

test("validates the custom chain and parses address, fees and raw output data", async () => {
  const handlers = new Map([
    ["/block-height/0", GENESIS],
    ["/block-height/1850", HASHCOVER_BLOCK],
    ["/blocks/tip/hash", tip],
    ["/block/" + tip, { id: tip, height: HASHCOVER_HEIGHT + 1 }],
    ["/v1/p2mr/tripwire", { supported: true, active: true, tripped: false }],
    ["/v1/fees/recommended", { fastestFee: 3, halfHourFee: 2, hourFee: 1.5, minimumFee: 1 }],
    ["/tx/" + txid + "/hex", raw],
    ["/address/" + address, { address, chain_stats: { tx_count: 2, funded_txo_sum: 10000, spent_txo_sum: 1000 },
      mempool_stats: { tx_count: 1, funded_txo_sum: 1000, spent_txo_sum: 6000 } }],
    ["/address/" + address + "/utxo", [{ txid, vout: 0, value: 4000, status: { confirmed: true } }]],
    ["/address/" + address + "/txs", [{ txid, status: { confirmed: true, block_time: 123 },
      vin: [{ prevout: { scriptpubkey: script, value: 3000 } }],
      vout: [{ scriptpubkey: script, value: 2000 }, { scriptpubkey: "0014" + "00".repeat(20), value: 1000 }] },
    { txid: spender, status: { confirmed: false }, vin: [{ prevout: { scriptpubkey: script, value: 6000 } }],
      vout: [{ scriptpubkey: script, value: 1000 }] }]]
  ]);
  let posts = 0;
  globalThis.fetch = async (url, opts) => {
    assert.ok(url.startsWith(API));
    assert.equal(opts.credentials, "omit");
    assert.equal(opts.redirect, "error");
    const path = url.slice(API.length);
    if (path === "/tx" && opts.method === "POST") {
      assert.equal(opts.body, raw);
      assert.equal(opts.headers["Content-Type"], "text/plain");
      posts++;
      return new Response(txid);
    }
    assert.ok(handlers.has(path), path);
    const value = handlers.get(path);
    return new Response(typeof value === "string" ? value : JSON.stringify(value));
  };
  assert.equal((await networkStatus()).hashcoverActive, true);
  assert.deepEqual((await networkStatus()).tripwire, { supported: true, active: true, tripped: false });
  assert.deepEqual(await scanAddress(address), { confirmed: 9000, pending: -5000, balance: 4000, used: true,
    utxos: [{ txid, vout: 0, address, value: 4000, confirmed: true }],
    history: [{ txid, confirmed: true, time: 123, delta: -1000 },
      { txid: spender, confirmed: false, time: null, delta: -5000 }] });
  await assert.rejects(getUtxos("bc1" + address.slice(3)), /address/);
  await assert.rejects(getUtxos(address.slice(0, -1) + "u"), /checksum/);
  assert.equal(await getRawTx(txid), raw);
  const largerFunding = "00".repeat(401_000);
  handlers.set("/tx/" + txid + "/hex", largerFunding);
  assert.equal((await getRawTx(txid)).length, largerFunding.length);
  await assert.rejects(broadcast(largerFunding, txid), /complete lowercase hexadecimal transaction/);
  assert.equal((await getFees()).hourFee, 1.5);
  assert.equal(faucetUrl(address), "https://faucet.shrincsnet.com/?address=" + address);
  assert.equal(explorerTx(txid), "https://mempool.shrincsnet.com/tx/" + txid);
  handlers.set("/block-height/1850", "3".repeat(64));
  await assert.rejects(broadcast(raw, txid), /pinned SHRINCSnet chain/);
  assert.equal(posts, 0);
  handlers.set("/block-height/1850", HASHCOVER_BLOCK);
  assert.equal(await broadcast(raw, txid), txid);
  assert.equal(posts, 1);
  await assert.rejects(broadcast(raw, "4".repeat(64)), /Unexpected transaction ID/);

  const originalWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class extends EventTarget {
    constructor(url) {
      super();
      assert.equal(url, "wss://shrincsnet.com/electrum-websocket");
      queueMicrotask(() => this.dispatchEvent(new Event("error")));
    }
    close() { this.dispatchEvent(new Event("close")); }
  };
  try {
    handlers.set("/address/" + address, { address,
      chain_stats: { tx_count: 0, funded_txo_sum: 0, spent_txo_sum: 0 },
      mempool_stats: { tx_count: 1, funded_txo_sum: 4000, spent_txo_sum: 0 } });
    handlers.set("/address/" + address + "/txs", [{ txid, status: { confirmed: true, block_time: 123 },
      vin: [], vout: [{ scriptpubkey: script, value: 4000 }] }]);
    const scanner = await openWalletScanner();
    assert.equal(scanner.live, false);
    const [row] = await scanner.scan([address]);
    assert.equal(row.pending, 0);
    assert.equal(row.confirmed, 4000);
    assert.equal(row.utxos[0].confirmed, true);
    assert.equal(row.history[0].confirmed, true);
  } finally {
    globalThis.WebSocket = originalWebSocket;
  }
});

test("network status tolerates an absent P2MR tripwire endpoint", async () => {
  const handlers = new Map([
    ["/block-height/0", GENESIS],
    ["/block-height/1850", HASHCOVER_BLOCK],
    ["/blocks/tip/hash", tip],
    ["/block/" + tip, { id: tip, height: HASHCOVER_HEIGHT + 1 }]
  ]);
  let tripwireRequests = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    const path = url.slice(API.length);
    if (path === "/v1/p2mr/tripwire" && !handlers.has(path)) {
      tripwireRequests++;
      return new Response("Cannot GET /api/v1/p2mr/tripwire", { status: 404 });
    }
    assert.ok(handlers.has(path), path);
    const value = handlers.get(path);
    return new Response(typeof value === "string" ? value : JSON.stringify(value));
  };
  try {
    handlers.set("/v1/p2mr/tripwire", { supported: true, active: false, tripped: false });
    await assert.rejects(networkStatus({ fresh: true }), /tripwire deployment/);
    handlers.delete("/v1/p2mr/tripwire");
    const status = await networkStatus({ fresh: true });
    assert.equal(status.hashcoverActive, true);
    assert.equal(status.height, HASHCOVER_HEIGHT + 1);
    assert.equal(status.tripwire, null);
    assert.equal(tripwireRequests, 1);
    const cached = await networkStatus({ fresh: true });
    assert.equal(cached.tripwire, null);
    assert.equal(tripwireRequests, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("HTTP fallback cancels sibling requests on failure and can retry on the same scanner", async () => {
  const { openWalletScanner } = await import("../web/network.js?http-fallback");
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  const empty = { tx_count: 0, funded_txo_sum: 0, spent_txo_sum: 0 };
  const chain = new Map([
    ["/block-height/0", GENESIS],
    ["/block-height/1850", HASHCOVER_BLOCK],
    ["/blocks/tip/hash", tip],
    ["/block/" + tip, JSON.stringify({ id: tip, height: HASHCOVER_HEIGHT })],
    ["/v1/p2mr/tripwire", JSON.stringify({ supported: true, active: true, tripped: false })]
  ]);
  let requests = 0;
  let cancelled = 0;
  let outage = true;
  globalThis.WebSocket = class {
    constructor() { throw new Error("Electrum is offline"); }
  };
  globalThis.fetch = async (url, { signal }) => {
    const path = url.slice(API.length);
    if (chain.has(path)) return new Response(chain.get(path));
    assert.equal(path, "/address/" + address);
    if (!outage) return new Response(JSON.stringify({ address, chain_stats: empty, mempool_stats: empty }));
    if (++requests === 1) return new Response(null, { status: 429 });
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => {
        cancelled++;
        reject(signal.reason);
      }, { once: true });
    });
  };
  try {
    const scanner = await openWalletScanner();
    assert.equal(scanner.live, false);
    await assert.rejects(scanner.scan(Array(40).fill(address)), /rate limiting/);
    const dispatched = requests;
    assert.ok(dispatched > 1 && dispatched < 40);
    assert.equal(cancelled, dispatched - 1);
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.equal(requests, dispatched);
    outage = false;
    const [row] = await scanner.scan([address]);
    assert.equal(row.balance, 0);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
  }
});
