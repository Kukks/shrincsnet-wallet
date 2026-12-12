import assert from "node:assert/strict";
import test from "node:test";
import { connectElectrum, ELECTRUM_URL } from "../web/electrum.js";
import { API, GENESIS, HASHCOVER_BLOCK, HASHCOVER_HEIGHT, openWalletScanner } from "../web/network.js";

function fakeSocket(t, onSend) {
  const sockets = [];
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = class extends EventTarget {
    constructor(url) {
      super();
      assert.equal(url, ELECTRUM_URL);
      this.sent = [];
      this.closed = false;
      sockets.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event("open")));
    }

    send(data) {
      assert.equal(this.closed, false);
      const calls = JSON.parse(data);
      this.sent.push(calls);
      onSend?.(this, calls);
    }

    reply(message) {
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
    }

    close() {
      if (this.closed) return;
      this.closed = true;
      this.dispatchEvent(new Event("close"));
    }
  };
  return sockets;
}

const genesis = "0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a008f4d5fae77031e8ad22203";
const activation = "0000002083fd5fc455f8beda229b9aae1b9ef88c7630f82d0c3b996aa6ce84de8601000058315e0dec52fb339ad2bcba83066002d9a6baefe14f9be642885dc5d9fd05f83a8a1c6bae77031ed2113800";

function chainReply({ method, params }) {
  if (method === "blockchain.block.header") return params[0] === 0 ? genesis : activation;
  if (method === "blockchain.headers.subscribe") return { height: HASHCOVER_HEIGHT, hex: activation };
  assert.equal(method, "blockchain.scripthash.subscribe");
  return null;
}

test("matches concurrent Electrum replies by ID and delivers subscription notifications", async t => {
  const sockets = fakeSocket(t);
  const notifications = [];
  const transport = await connectElectrum((method, params) => notifications.push([method, params]));
  t.after(() => transport.close());
  const first = transport.batch([["alpha", [1]], ["beta", [2]]]);
  const second = transport.batch([["gamma", [3]]]);
  const [socket] = sockets;
  assert.equal(sockets.length, 1);
  assert.deepEqual(socket.sent.map(batch => batch.map(({ jsonrpc, method, params }) => [jsonrpc, method, params])), [
    [["2.0", "alpha", [1]], ["2.0", "beta", [2]]],
    [["2.0", "gamma", [3]]]
  ]);
  const [[alpha, beta], [gamma]] = socket.sent;
  assert.equal(new Set([alpha.id, beta.id, gamma.id]).size, 3);

  socket.reply([
    { jsonrpc: "2.0", id: gamma.id, result: "gamma" },
    { jsonrpc: "2.0", method: "blockchain.scripthash.subscribe", params: ["script hash", null] },
    { jsonrpc: "2.0", id: -1, result: "unknown" },
    { jsonrpc: "2.0", id: beta.id, result: "beta" }
  ]);
  assert.deepEqual(await second, ["gamma"]);
  socket.reply({ jsonrpc: "2.0", id: alpha.id, result: "alpha" });
  assert.deepEqual(await first, ["alpha", "beta"]);
  assert.deepEqual(notifications, [["blockchain.scripthash.subscribe", ["script hash", null]]]);
});

test("aborting Electrum rejects all in-flight batches with the abort reason", async t => {
  const [abort, reason] = [new AbortController(), new Error("Wallet locked")];
  const sockets = fakeSocket(t);
  const closes = [];
  const transport = await connectElectrum(undefined, error => closes.push(error), abort.signal);
  const first = assert.rejects(transport.batch([["alpha", []], ["beta", []]]), error => error === reason);
  const second = assert.rejects(transport.batch([["gamma", []]]), error => error === reason);
  abort.abort(reason);
  await Promise.all([first, second]);
  assert.equal(sockets[0].closed, true);
  assert.deepEqual(closes, [reason]);
  await assert.rejects(transport.batch([["delta", []]]), error => error === reason);
});

test("a remote Electrum close rejects a partially answered batch", async t => {
  const sockets = fakeSocket(t);
  const transport = await connectElectrum();
  const rejected = assert.rejects(transport.batch([["alpha", []], ["beta", []]]), /Electrum connection closed/);
  const [socket] = sockets;
  socket.reply({ jsonrpc: "2.0", id: socket.sent[0][0].id, result: "alpha" });
  socket.close();
  await rejected;
  await assert.rejects(transport.batch([["gamma", []]]), /Electrum connection closed/);
});

test("an Electrum chain with a mismatched checkpoint falls back to the pinned explorer", async t => {
  const wrongHeader = "01".repeat(80);
  const sockets = fakeSocket(t, (socket, calls) => {
    assert.deepEqual(calls.map(x => [x.method, x.params]), [
      ["blockchain.block.header", [0]],
      ["blockchain.block.header", [HASHCOVER_HEIGHT]],
      ["blockchain.headers.subscribe", []]
    ]);
    socket.reply(calls.map(({ id }, index) => ({
      jsonrpc: "2.0", id,
      result: index === 2 ? { height: HASHCOVER_HEIGHT, hex: wrongHeader } : wrongHeader
    })));
  });
  const address = "tb1zd8qd9ha9sult899pgpjqd7lqwfnsjkta98djs533e084rcpuhhpqye7xhs";
  const tip = "1".repeat(64);
  const emptyStats = { tx_count: 0, funded_txo_sum: 0, spent_txo_sum: 0 };
  const handlers = new Map([
    ["/block-height/0", GENESIS],
    ["/block-height/" + HASHCOVER_HEIGHT, HASHCOVER_BLOCK],
    ["/blocks/tip/hash", tip],
    ["/block/" + tip, { id: tip, height: HASHCOVER_HEIGHT }],
    ["/v1/p2mr/tripwire", { supported: true, active: true, tripped: false }],
    ["/address/" + address, { address, chain_stats: emptyStats, mempool_stats: emptyStats }]
  ]);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(opts.method, "GET");
    assert.ok(url.startsWith(API));
    const path = url.slice(API.length);
    assert.ok(handlers.has(path), path);
    requests.push(path);
    const value = handlers.get(path);
    return new Response(typeof value === "string" ? value : JSON.stringify(value));
  });

  const scanner = await openWalletScanner();
  assert.equal(scanner.live, false);
  assert.equal(sockets[0].closed, true);
  assert.deepEqual(await scanner.scan([address]), [
    { balance: 0, confirmed: 0, pending: 0, used: false, utxos: [], history: [] }
  ]);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].sent.length, 1);
  assert.deepEqual(new Set(requests), new Set(handlers.keys()));
});

test("concurrent scans and refresh share one verified Electrum reconnect after backoff", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected HTTP fallback"));
  const sockets = fakeSocket(t, (socket, calls) => {
    socket.reply(calls.map(call => ({ id: call.id, result: chainReply(call) })));
  });
  const scanner = await openWalletScanner();
  t.after(() => scanner.close());
  assert.equal(scanner.live, true);
  sockets[0].close();
  assert.equal(scanner.live, false);

  now += 29_999;
  await scanner.refresh();
  assert.equal(sockets.length, 1);

  now += 1;
  const address = "tb1zd8qd9ha9sult899pgpjqd7lqwfnsjkta98djs533e084rcpuhhpqye7xhs";
  const [first, second] = await Promise.all([scanner.scan([address]), scanner.scan([address]), scanner.refresh()]);
  assert.equal(sockets.length, 2);
  assert.equal(scanner.connection, 2);
  assert.equal(scanner.live, true);
  assert.equal(first[0].used, false);
  assert.deepEqual(second, first);
  assert.equal(sockets[1].sent.filter(batch => batch[0].method === "blockchain.block.header").length, 1);
});

test("a socket closed after the chain header replies does not become live", async t => {
  fakeSocket(t, (socket, calls) => {
    socket.reply(calls.map(call => ({ id: call.id, result: chainReply(call) })));
    socket.close();
  });
  const scanner = await openWalletScanner();
  assert.equal(scanner.live, false);
  assert.equal(scanner.connection, 0);
});
