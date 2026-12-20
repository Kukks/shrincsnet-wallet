import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { createDerivationPool } from "../web/derivation-pool.js";

const id = "a0".repeat(16);
const words = "disposable recovery phrase fixture";
const restore = { ok: true, id, profile: "v2" };
const asset = { url: "http://localhost/_framework/dotnet.native.wasm", integrity: "sha256-test", bytes: new Blob(["runtime"]) };
const batch = (start, count = 4) => ({ op: "addresses", branch: 0, start, count });
const yieldTurn = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, { cores = 16, memory = 8, WorkerAvailable = true, shareAsset = true, profile = "v2" } = {}) {
  const workers = [];
  const calls = [];
  const abort = new AbortController();

  class Worker extends EventTarget {
    requests = [];
    terminated = false;

    constructor(url, options) {
      super();
      assert.equal(url.pathname.split("/").at(-1), "wallet-worker.js");
      assert.equal(url.search, "?derive=1");
      assert.deepEqual(options, { type: "module", name: "canopy-derivation" });
      workers.push(this);
    }

    postMessage(message) { this.requests.push(message); }
    terminate() { this.terminated = true; }
    reply(result, at = -1) {
      this.dispatchEvent(new MessageEvent("message", { data: { id: this.requests.at(at).id, result } }));
    }
  }

  const globals = { Worker: WorkerAvailable ? Worker : undefined, navigator: { hardwareConcurrency: cores, deviceMemory: memory } };
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : delete globalThis[key]);
  }

  const pool = createDerivationPool({ words, id, profile, signal: abort.signal, getAsset: () => shareAsset ? asset : undefined, invoke(request) {
    return new Promise(resolve => calls.push({ request, done: () => resolve({ addresses: [`primary:${request.start}`] }) }));
  } });
  t.after(() => pool.close());
  return { pool, calls, workers, abort };
}

test("allocates bounded disjoint jobs and returns only the primary signer's output", async t => {
  const { pool, calls, workers } = fixture(t);
  const jobs = [0, 4, 8, 12, 16].map(start => pool.derive(batch(start)));
  assert.deepEqual(calls.map(call => call.request), [batch(0)]);
  assert.equal(workers.length, 3);
  for (const worker of workers) {
    assert.deepEqual(worker.requests.map(item => item.request), [{ op: "restore", words, profile: "v2" }]);
    assert.equal(worker.requests[0].asset, asset);
    worker.reply(restore);
  }
  assert.deepEqual(workers.map(worker => worker.requests[1].request), [batch(4), batch(8), batch(12)]);
  workers[0].reply({ ok: true, cache: "cache-4", addresses: ["from helper"] });
  assert.deepEqual(workers[0].requests[2].request, batch(16));
  workers[0].reply({ ok: true, cache: "cache-16" });
  workers[1].reply({ ok: true, cache: "cache-8" });
  workers[2].reply({ ok: true, cache: "cache-12" });
  assert.equal(calls.length, 1);
  calls[0].done();
  for (const [index, start] of [4, 16, 8, 12].entries()) {
    await yieldTurn();
    const current = calls[index + 1];
    assert.deepEqual(current.request, { ...batch(start), cache: `cache-${start}` });
    current.done();
  }
  assert.deepEqual(await Promise.all(jobs), [0, 4, 8, 12, 16].map(start => ({ addresses: [`primary:${start}`] })));
  pool.close();
  assert.ok(workers.every(worker => worker.terminated));
});

test("warm, priority and solitary cold batches use the signer without spawning a helper", async t => {
  const { pool, calls, workers } = fixture(t);
  const requests = [batch(0, 1), { ...batch(4), cache: "warm" }, batch(8)];
  const jobs = requests.map(request => pool.derive(request));
  assert.deepEqual(calls.map(call => call.request), requests);
  assert.equal(workers.length, 0);
  for (const call of calls) call.done();
  await Promise.all(jobs);
});

for (const [condition, options] of [
  ["worker support", { WorkerAvailable: false }],
  ["a shared native runtime", { shareAsset: false }],
  ["the required device memory", { memory: 2 }]
]) {
  test(`uses the primary signer without ${condition}`, async t => {
    const { pool, calls, workers } = fixture(t, options);
    const jobs = [0, 4].map(start => pool.derive(batch(start)));
    assert.equal(calls.length, 1);
    calls[0].done();
    await yieldTurn();
    assert.deepEqual(calls[1].request, batch(4));
    calls[1].done();
    await Promise.all(jobs);
    assert.equal(workers.length, 0);
  });
}

test("rejects helper wallet mismatches and recovers a crashed lane without its late result", async t => {
  const { pool, calls, workers } = fixture(t, { cores: 6 });
  const jobs = [0, 4, 8].map(start => pool.derive(batch(start)));
  assert.equal(workers.length, 2);
  workers[0].reply({ ...restore, id: "other wallet" });
  assert.equal(workers[0].requests.length, 1);
  workers[1].reply(restore);
  assert.deepEqual(workers[1].requests[1].request, batch(4));
  workers[1].dispatchEvent(new Event("error", { cancelable: true }));
  workers[1].reply({ ok: true, cache: "late" });
  assert.ok(workers.every(worker => worker.terminated));
  calls[0].done();
  for (const [index, start] of [4, 8].entries()) {
    await yieldTurn();
    assert.deepEqual(calls[index + 1].request, batch(start));
    calls[index + 1].done();
  }
  await Promise.all(jobs);
});

for (const profile of ["v3", "v4"]) {
  test(`${profile} helpers must return the expected profile even when the fingerprint matches`, async t => {
    const { pool, calls, workers } = fixture(t, { profile, cores: 6 });
    const jobs = [0, 4, 8].map(start => pool.derive(batch(start)));
    assert.equal(workers.length, 2);
    for (const worker of workers) {
      const request = worker.requests[0];
      assert.equal(request.walletId, id);
      assert.equal(request.profile, profile);
      assert.deepEqual(request.request, { op: "restore", words, profile });
    }
    workers[0].reply(restore);
    assert.equal(workers[0].terminated, true);
    workers[1].reply({ ...restore, profile });
    assert.deepEqual(workers[1].requests[1].request, batch(4));
    workers[1].reply({ ok: true, cache: `${profile}-4` });
    workers[1].reply({ ok: true, cache: `${profile}-8` });
    for (const [index, start] of [0, 4, 8].entries()) {
      await yieldTurn();
      assert.deepEqual(calls[index].request, index ? { ...batch(start), cache: `${profile}-${start}` } : batch(start));
      calls[index].done();
    }
    await Promise.all(jobs);
  });
}

test("v4 helpers retain the policy of each derivation batch", async t => {
  const { pool, calls, workers } = fixture(t, { profile: "v4", cores: 6 });
  const jobs = [
    { ...batch(0), policy: "v5" },
    { ...batch(4), policy: "v6" },
    { ...batch(8), policy: "v7" }
  ].map(request => pool.derive(request));
  assert.equal(workers.length, 2);
  for (const worker of workers) worker.reply({ ...restore, profile: "v4" });
  assert.deepEqual(workers.map(worker => worker.requests[1].request), [
    { op: "addresses", branch: 0, start: 4, count: 4, policy: "v6" },
    { op: "addresses", branch: 0, start: 8, count: 4, policy: "v7" }
  ]);
  workers[0].reply({ ok: true, cache: "cache-v6" });
  workers[1].reply({ ok: true, cache: "cache-v7" });
  calls[0].done();
  for (const [index, request, cache] of [
    [1, { ...batch(4), policy: "v6" }, "cache-v6"],
    [2, { ...batch(8), policy: "v7" }, "cache-v7"]
  ]) {
    await yieldTurn();
    assert.deepEqual(calls[index].request, { ...request, cache });
    calls[index].done();
  }
  await Promise.all(jobs);
});

test("startup timeout leaves unassigned work free for the signer and retires the silent helper", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { pool, calls, workers } = fixture(t, { memory: 4 });
  const jobs = [0, 4, 8].map(start => pool.derive(batch(start)));
  assert.equal(workers.length, 1);
  calls[0].done();
  await yieldTurn();
  assert.deepEqual(calls[1].request, batch(4));
  t.mock.timers.tick(6_000);
  assert.equal(workers[0].terminated, true);
  calls[1].done();
  await yieldTurn();
  assert.deepEqual(calls[2].request, batch(8));
  calls[2].done();
  await Promise.all(jobs);
});

test("derivation timeout serializes the affected batch and releases the worker", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { pool, calls, workers } = fixture(t, { cores: 4 });
  const jobs = [0, 4].map(start => pool.derive(batch(start)));
  workers[0].reply(restore);
  assert.deepEqual(workers[0].requests[1].request, batch(4));
  calls[0].done();
  await yieldTurn();
  assert.equal(calls.length, 1);
  t.mock.timers.tick(8_000);
  assert.equal(workers[0].terminated, true);
  assert.deepEqual(calls[1].request, batch(4));
  calls[1].done();
  await Promise.all(jobs);
});

test("abort rejects queued and active batches and prevents late primary or helper work", async t => {
  const { pool, calls, workers, abort } = fixture(t, { cores: 4 });
  const jobs = Promise.allSettled([0, 4, 8].map(start => pool.derive(batch(start))));
  workers[0].reply(restore);
  const reason = new Error("Wallet switched while deriving");
  abort.abort(reason);
  assert.deepEqual(await jobs, Array(3).fill({ status: "rejected", reason }));
  assert.equal(workers[0].terminated, true);
  workers[0].reply({ ok: true, cache: "late" });
  calls[0].done();
  await yieldTurn();
  assert.equal(calls.length, 1);
  await assert.rejects(pool.derive(batch(12)), reason);
});

async function checkWorker(t, profile, signerWallet) {
  const scope = new EventTarget();
  const calls = [];
  scope.location = new URL("http://localhost/wallet-worker.js?derive=1");
  scope.asset = asset;
  scope.runtime = {
    getConfig: () => ({ mainAssemblyName: "Wallet.Wasm" }),
    runMain() {},
    getAssemblyExports: () => ({ Wallet: { Wasm: { EntryPoint: { Invoke(json) {
      const request = JSON.parse(json);
      calls.push(request);
      return JSON.stringify(request.op === "restore" ? signerWallet : { ok: true, addresses: ["test"], cache: "keys" });
    } } } } })
  };
  const module = `export const dotnet = { withDiagnosticTracing: () => ({
    withConfig: config => { globalThis.self.config = config; },
    withResourceLoader: load => { globalThis.self.load = load; },
    async create() {
      const { asset, load, runtime } = globalThis.self;
      globalThis.self.native = await load("dotnetwasm", "dotnet.native.wasm", asset.url, asset.integrity);
      return runtime;
    }
  }) };`;
  const hook = registerHooks({ resolve(specifier, context, next) {
    return specifier === "./_framework/dotnet.js"
      ? { url: "data:text/javascript," + encodeURIComponent(module), shortCircuit: true }
      : next(specifier, context);
  } });
  globalThis.self = scope;
  t.after(() => { delete globalThis.self; hook.deregister(); });
  await import("../web/wallet-worker.js?derive=1&fixture=" + t.name);
  let sequence = 0;
  const invoke = (request, resource, expectedProfile = profile, walletId = id) => new Promise(resolve => {
    scope.postMessage = ({ id, result }) => {
      assert.equal(id, sequence);
      resolve(result);
    };
    scope.dispatchEvent(new MessageEvent("message", { data: {
      id: ++sequence, request, asset: resource, walletId, profile: expectedProfile
    } }));
  });

  assert.equal((await invoke(batch(0))).ok, false);
  assert.equal((await invoke({ op: "restore", words, profile: "v1" }, asset, "v1")).ok, false);
  const request = { op: "restore", words, profile };
  assert.equal((await invoke(request, asset, profile, "other wallet")).ok, false);
  const result = await invoke(request, asset);
  assert.deepEqual(scope.config, { disableNoCacheFetch: true });
  assert.equal(await scope.native.text(), "runtime");
  await assert.rejects(scope.load("dotnetwasm", "dotnet.native.wasm", asset.url, "sha256-different"), /did not match/);
  assert.equal((await invoke(request)).ok, false);
  assert.equal((await invoke(batch(0), undefined, profile === "v2" ? "v3" : "v2")).ok, false);
  assert.equal((await invoke(batch(0), undefined, profile, "66".repeat(16))).ok, false);
  for (const op of ["create", "sign", "quote", "lock", "watch", "tree", "exportPsbt", "importPsbt"]) {
    assert.equal((await invoke({ op })).ok, false);
  }
  if (signerWallet.profile === profile && signerWallet.id === id) {
    assert.deepEqual(result, signerWallet);
    assert.deepEqual(await invoke(batch(0)), { ok: true, cache: "keys" });
    assert.deepEqual(calls, [request, batch(0)]);
  } else {
    assert.equal(result.ok, false);
    assert.equal((await invoke(batch(0))).ok, false);
    assert.deepEqual(calls, [request]);
  }
}

for (const profile of ["v2", "v3", "v4"]) {
  test(`a derivation worker only restores Canopy ${profile} once and exports address caches`,
    t => checkWorker(t, profile, { ...restore, profile }));
}
test("a derivation worker denies addresses when v3 restore returns v2", t => checkWorker(t, "v3", restore));
test("a derivation worker denies addresses for an unexpected v3 fingerprint",
  t => checkWorker(t, "v3", { ...restore, profile: "v3", id: "66".repeat(16) }));
test("a derivation worker denies addresses when v4 restore returns v3",
  t => checkWorker(t, "v4", { ...restore, profile: "v3" }));
test("a derivation worker denies addresses for an unexpected v4 fingerprint",
  t => checkWorker(t, "v4", { ...restore, profile: "v4", id: "66".repeat(16) }));
