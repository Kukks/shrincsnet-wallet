import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/web/controller.js") && ["./engine.js", "./network.js", "./vault.js"].includes(specifier)) {
      const fixture = {
        "./engine.js": ["invoke"],
        "./network.js": ["explorerTx", "faucetUrl", "networkStatus", "openWalletScanner", "getTransaction", "getRawTx", "broadcast"],
        "./vault.js": ["exists", "identity", "save", "loadRecord", "remove"]
      }[specifier];
      return {
        url: "data:text/javascript," + encodeURIComponent(fixture.map(name =>
          "export const " + name + " = (...args) => globalThis.walletTest." + name + "(...args);").join("\n")),
        shortCircuit: true
      };
    }
    return next(specifier, context);
  }
});

const controller = await import("../web/controller.js");

const id = "11".repeat(16);
const hashstoneId = "99".repeat(16);
const vaultId = "test-vault";
const txid = "22".repeat(32);
const funding = "33".repeat(32);
const hex = "00".repeat(32);
const psbt = "cHNidP8BAAE=";
const words = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const backup = JSON.stringify({ words, profile: "hashstone" });
const address = (branch, index) => "tb1z-" + branch + "-" + index;
const payment = { address: "tb1z-recipient", amount: 1_000, rate: 1, mode: "schnorr" };
const alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const derive = (profile, branch, index) => "tb1z" + "q".repeat(54) +
  alphabet[profile === "hashstone" ? 9 : 0] + alphabet[branch] + alphabet[index >> 5] + alphabet[index & 31];
const cursorsKey = "canopy/792cf696/cursors/" + id;

test("create, sync, quote, verify prevouts, publish explicitly, lock and recover", async () => {
  const values = new Map();
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key)
  };
  let saved = false;
  let payload = backup;
  let submits = 0;
  let fundingRequests = 0;
  let signing = 0;
  let gate;
  const batches = [];
  const quote = { amount: 1_000, fee: 100, change: 8_900, total: 10_000, vsize: 100, inputs: 2,
    selected: [{ txid: funding, vout: 1 }, { txid: funding, vout: 0 }] };
  globalThis.walletTest = {
    exists: () => saved,
    identity: () => vaultId,
    save: async (actual, password) => {
      assert.equal(actual, backup);
      assert.equal(password, "public example");
      saved = true;
      return vaultId;
    },
    loadRecord: async () => ({ id: vaultId, payload }),
    remove: () => { saved = false; },
    async invoke(req) {
      switch (req.op) {
        case "create": assert.equal(req.profile, "hashstone"); return { words, id, profile: "hashstone" };
        case "restore":
          assert.equal(req.words, words);
          assert.equal(req.profile, "hashstone");
          return { id, profile: req.profile };
        case "lock": return {};
        case "addresses": return { addresses: Array.from({ length: req.count }, (_, i) => address(req.branch, req.start + i)) };
        case "quote":
          assert.equal(req.coins.length, 2);
          assert.equal(req.coins[0].raw, undefined);
          return quote;
        case "watch":
          assert.equal(req.addresses.length, 41);
          return { descriptors: req.addresses.map(({ branch, index }) =>
            ({ branch, index, descriptor: (branch ? "change " : "receive ") + index })) };
        case "sign":
        case "exportPsbt":
        case "importPsbt":
          assert.equal(req.coins[0].raw, undefined);
          assert.equal(req.coins[1].raw, hex);
          if (req.op === "exportPsbt") return { ...quote, psbt };
          if (req.op === "importPsbt" && req.psbt !== psbt) throw new Error("PSBT transaction differs");
          signing++;
          return { ...quote, txid, hex, psbt };
        default: throw new Error("Unexpected engine action " + req.op);
      }
    },
    networkStatus: async () => {
      if (gate) await gate;
      return { height: 1850 };
    },
    openWalletScanner: async ({ signal }) => ({
      live: true, height: 1850, connection: 1, refresh: async () => {},
      scan: async targets => {
        signal.throwIfAborted();
        batches.push(targets);
        return Promise.all(targets.map(target => globalThis.walletTest.scanAddress(target)));
      }
    }),
    scanAddress: async target => target === address(0, 0)
      ? { used: true, confirmed: 10_000, pending: 0,
        utxos: [{ txid: funding, vout: 0, value: 3_000, confirmed: true }, { txid: funding, vout: 1, value: 7_000, confirmed: true }],
        history: [{ txid: funding, delta: 10_000, time: 160, confirmed: true }] }
      : { used: false, confirmed: 0, pending: 0, utxos: [], history: [] },
    getRawTx: async actual => {
      assert.equal(actual, funding);
      fundingRequests++;
      return hex;
    },
    broadcast: async (raw, expected, beforePost) => {
      beforePost();
      assert.equal(raw, hex);
      assert.equal(expected, txid);
      submits++;
      return txid;
    }
  };

  assert.deepEqual(await controller.init(), { saved: null, storageUnavailable: true });
  assert.deepEqual(await controller.create(), { id, profile: "hashstone", saved: null, storageUnavailable: true });
  assert.equal(await controller.receiveAddress(), address(0, 0));
  assert.equal(await controller.backup(), words);
  await controller.save("public example");
  await assert.rejects(controller.quote(payment), /syncing/);
  const snapshot = await controller.sync();
  assert.equal(snapshot.address, address(0, 1));
  assert.equal(snapshot.balance, 10_000);
  assert.equal(snapshot.activity[0].delta, 10_000);
  assert.deepEqual(batches[0], [address(0, 0)]);
  assert.equal(batches[1].length, 39);
  assert.ok(!batches[1].includes(address(0, 0)));
  assert.equal(snapshot.watched.length, 41);
  const { descriptors, count } = await controller.watchDescriptors();
  assert.equal(count, 41);
  assert.deepEqual([descriptors[20].descriptor, descriptors[40].descriptor], ["receive 20", "change 19"]);
  assert.equal(await controller.nextAddress(), address(0, 2));
  await assert.rejects(controller.quote({ ...payment, mode: "hybrid" }), /supported spending path/);
  assert.deepEqual(await controller.quote({ ...payment, mode: "shrincs" }), quote);
  assert.deepEqual(await controller.quote(payment), quote);
  assert.equal(fundingRequests, 0);
  assert.equal(await controller.exportPsbt(), psbt);
  assert.equal(fundingRequests, 1);
  assert.equal(signing, 0);
  assert.equal(values.get(cursorsKey), "[2,1]");
  assert.throws(() => controller.importPsbt("broken"), /Base64/);
  await assert.rejects(controller.importPsbt(psbt.replace("AAE=", "AAI=")), /differs/);
  assert.deepEqual(await controller.importPsbt(psbt), { hex, txid, psbt });
  assert.equal(fundingRequests, 3);
  assert.equal(values.get(cursorsKey), "[2,1]");
  assert.equal(signing, 1);
  assert.equal(submits, 0);
  assert.equal(await controller.publish(), txid);
  assert.equal(submits, 1);
  const reserved = await controller.sync();
  assert.equal(reserved.reservedConfirmed, 10_000);
  assert.equal(reserved.reservedUnconfirmed, 0);
  assert.equal(reserved.spendable, 0);
  assert.deepEqual(reserved.coins, []);
  await assert.rejects(controller.quote(payment), /confirmed unspent output/);
  await controller.lock();
  await assert.rejects(controller.backup(), /Unlock/);
  await controller.unlock("public example");
  assert.equal((await controller.sync()).address, address(0, 2));

  await controller.quote(payment);
  await controller.sign();
  await assert.rejects(controller.quote(payment), /Broadcast the signed transaction/);
  let resolve;
  gate = new Promise(done => { resolve = done; });
  const result = controller.publish();
  const rejected = assert.rejects(result, /session changed/);
  const locking = controller.lock();
  resolve();
  await locking;
  await rejected;
  assert.equal(submits, 1);
  await controller.unlock("public example");
  assert.equal(await controller.backup(), words);
  assert.equal((await controller.sync()).address, address(0, 2));
  values.set(cursorsKey, "[479,479]");
  await controller.lock();
  await controller.unlock("public example");
  const usualScan = globalThis.walletTest.scanAddress;
  let branch0Scans = 0;
  globalThis.walletTest.scanAddress = async target => {
    if (target.startsWith("tb1z-0-")) branch0Scans++;
    const row = await usualScan(target);
    return { ...row, used: row.used || target.endsWith("-479") };
  };
  assert.equal((await controller.sync()).address, null);
  assert.equal(branch0Scans, 500);
  await assert.rejects(controller.nextAddress(), /address limit/);
  await assert.rejects(controller.quote(payment), /change address/);
  await controller.reset();
  assert.equal((await controller.init()).saved, null);
  saved = true;
  payload = words;
  await assert.rejects(controller.unlock("legacy password"), /JSON|Hashstone/);
  await controller.reset();
});

test("mempool inputs are opt-in and confirmation updates only the changed watched address", { timeout: 5000 }, async () => {
  const values = new Map();
  globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  let confirmed = false;
  let chainChecks = 0;
  let onChange;
  const calls = [];
  const empty = { used: false, confirmed: 0, pending: 0, history: [], utxos: [] };
  globalThis.walletTest = {
    exists: () => false,
    async invoke(req) {
      if (req.op === "create") return { words, id, profile: "hashstone" };
      if (req.op === "lock") return {};
      if (req.op === "addresses") return { addresses: Array.from({ length: req.count }, (_, i) => address(req.branch, req.start + i)) };
      if (req.op === "quote") {
        assert.equal(req.coins.length, 1);
        assert.equal(req.coins[0].confirmed, confirmed);
        return { selected: [{ txid: funding, vout: 0 }] };
      }
      throw new Error("Unexpected engine action " + req.op);
    },
    networkStatus: async () => {
      chainChecks++;
      return { height: 1850 };
    },
    openWalletScanner: async opts => {
      onChange = opts.onChange;
      return {
        refresh: async () => {},
        live: true, height: 1850, connection: 1,
        async scan(addresses) {
          opts.signal.throwIfAborted();
          calls.push(addresses);
          return addresses.map(target => target !== address(0, 0) ? empty : {
            used: true, confirmed: confirmed ? 50_000_000 : 0, pending: confirmed ? 0 : 50_000_000,
            utxos: [{ txid: funding, vout: 0, value: 50_000_000, confirmed }],
            history: [{ txid: funding, delta: 50_000_000, time: confirmed ? 500 : null, confirmed }]
          });
        }
      };
    }
  };
  await controller.create();
  const pending = await controller.sync();
  assert.equal(pending.pending, 50_000_000);
  assert.equal(pending.spendable, 0);
  assert.equal(pending.mempoolSpendable, 50_000_000);
  assert.equal(pending.activity[0].confirmed, false);
  await assert.rejects(controller.quote(payment), /confirmed unspent output/);
  const proposal = await controller.quote({ ...payment, includeUnconfirmed: true });
  assert.equal(proposal.pendingInputs, 1);
  const beforeConfirmation = chainChecks;

  try {
    const updated = await new Promise((resolve, reject) => {
      controller.watchWallet({ onSnapshot: resolve, onError: reject });
      confirmed = true;
      onChange([address(0, 0)]);
    });
    assert.equal(updated.pending, 0);
    assert.equal(updated.spendable, 50_000_000);
    assert.equal(updated.mempoolSpendable, 0);
    assert.equal(updated.activity[0].confirmed, true);
    assert.equal(chainChecks, beforeConfirmation);
    assert.deepEqual(calls.map(batch => batch.length), [1, 39, 1, 1]);
    assert.deepEqual(calls.at(-1), [address(0, 0)]);
  } finally {
    await controller.lock();
  }
});

test("the first receive watch runs before bulk derivation and reconciles notifications through discovery", { timeout: 5000 }, async () => {
  const values = new Map();
  globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const firstKey = Promise.withResolvers();
  const tailKeys = Promise.withResolvers();
  const tailStarted = Promise.withResolvers();
  const pin = Promise.withResolvers();
  const subscribed = Promise.withResolvers();
  const watched = Promise.withResolvers();
  const paymentSeen = Promise.withResolvers();
  const bulkChecking = Promise.withResolvers();
  const bulk = Promise.withResolvers();
  const derivations = [];
  const batches = [];
  const receipts = [];
  const first = address(0, 0);
  const empty = { used: false, confirmed: 0, pending: 0, utxos: [], history: [] };
  let onChange;
  let received = false;
  let confirmed = false;
  let watchStarted = false;
  globalThis.walletTest = {
    exists: () => false,
    faucetUrl: () => "https://example.test/",
    async invoke(req) {
      if (req.op === "create") return { words, id, profile: "hashstone" };
      if (req.op === "lock") return {};
      if (req.op !== "addresses") throw new Error("Unexpected engine action " + req.op);
      derivations.push([req.branch, req.start, req.count]);
      if (req.branch === 0 && req.start === 0 && req.count === 1) await firstKey.promise;
      else {
        tailStarted.resolve();
        await tailKeys.promise;
      }
      return { addresses: Array.from({ length: req.count }, (_, i) => address(req.branch, req.start + i)) };
    },
    networkStatus: () => pin.promise,
    openWalletScanner: async opts => {
      onChange = opts.onChange;
      return {
        live: true, height: 1850, connection: 1, refresh: async () => {},
        async scan(targets) {
          opts.signal.throwIfAborted();
          batches.push(targets);
          if (targets[0] === first) subscribed.resolve();
          if (targets.length > 1) {
            bulkChecking.resolve();
            await bulk.promise;
          }
          return targets.map(target => target === first && received ? {
            used: true, confirmed: confirmed ? 10_000 : 0, pending: confirmed ? 0 : 10_000,
            utxos: [{ txid: funding, vout: 0, value: 10_000, confirmed }],
            history: [{ txid: funding, delta: 10_000, confirmed, time: confirmed ? 160 : null }]
          } : empty);
        }
      };
    }
  };
  try {
    await controller.create();
    const qr = controller.prepareFreshReceive();
    const scanning = controller.sync({
      onFirstAddress(target, { live }) {
        assert.equal(target, first);
        assert.equal(live, true);
        watchStarted = true;
        watched.resolve();
      },
      onFirstPayment(row) {
        assert.equal(row.id, id);
        assert.equal(row.address, first);
        receipts.push(row);
        paymentSeen.resolve();
      }
    });
    const outcome = scanning.then(snapshot => ({ snapshot }), error => ({ error }));
    await new Promise(setImmediate);
    assert.equal(typeof onChange, "function");
    assert.deepEqual(derivations, [[0, 0, 1]]);
    firstKey.resolve();
    assert.equal(await qr, first);
    await Promise.all([tailStarted.promise, subscribed.promise]);
    assert.deepEqual(batches, [[first]]);
    assert.equal(receipts.length, 0);
    assert.equal(watchStarted, false);

    pin.resolve({ height: 1850 });
    await watched.promise;
    received = true;
    onChange([first]);
    await paymentSeen.promise;
    assert.equal(receipts[0].pending, 10_000);
    await assert.rejects(controller.quote(payment), /syncing/);
    await assert.rejects(controller.nextAddress(), /syncing/);

    tailKeys.resolve();
    await bulkChecking.promise;
    onChange([first]);
    confirmed = true;
    bulk.resolve();
    const { snapshot, error } = await outcome;
    assert.ifError(error);
    assert.deepEqual(receipts.map(row => [row.confirmed, row.pending]), [[0, 10_000], [10_000, 0]]);
    assert.equal(snapshot.balance, 10_000);
    assert.equal(snapshot.coins.length, 1);
    assert.equal(snapshot.activity[0].delta, 10_000);
    assert.equal(snapshot.address, address(0, 1));
    assert.deepEqual(batches.filter(batch => batch[0] !== first).map(batch => batch.length), [39, 1]);
    assert.deepEqual(batches.find(batch => batch.length === 39).filter(target => target === first), []);
    assert.equal(snapshot.watched.filter(row => row.branch === 0).length, 21);
    assert.equal(derivations.filter(([branch, start]) => branch === 0 && start === 0).length, 1);
  } finally {
    await controller.lock();
    firstKey.resolve();
    tailKeys.resolve();
    bulk.resolve();
    pin.resolve({ height: 1850 });
  }
});

test("fallback polls the first address while the rest derives and drops late data after lock", { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const values = new Map();
  globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  const tailKeys = Promise.withResolvers();
  const watched = Promise.withResolvers();
  const earlyPayment = Promise.withResolvers();
  const lateStarted = Promise.withResolvers();
  const late = Promise.withResolvers();
  const first = address(0, 0);
  const empty = { used: false, confirmed: 0, pending: 0, utxos: [], history: [] };
  const paid = {
    ...empty, used: true, pending: 1_000,
    utxos: [{ txid: funding, vout: 0, value: 1_000, confirmed: false }]
  };
  let polls = 0;
  const payments = [];
  globalThis.walletTest = {
    exists: () => false,
    async invoke(req) {
      if (req.op === "create") return { words, id, profile: "hashstone" };
      if (req.op === "lock") return {};
      assert.equal(req.op, "addresses");
      if (req.branch !== 0 || req.start !== 0 || req.count !== 1) await tailKeys.promise;
      return { addresses: Array.from({ length: req.count }, (_, i) => address(req.branch, req.start + i)) };
    },
    networkStatus: async () => ({ height: 1850 }),
    openWalletScanner: async () => ({
      live: false, refresh: async () => {},
      async scan(targets) {
        assert.deepEqual(targets, [first]);
        if (++polls === 1) return [empty];
        if (polls === 2) return [paid];
        lateStarted.resolve();
        await late.promise;
        return [empty];
      }
    })
  };
  try {
    await controller.create();
    const scanning = controller.sync({
      onFirstAddress: (target, { live }) => {
        assert.equal(target, first);
        assert.equal(live, false);
        watched.resolve();
      },
      onFirstPayment: row => {
        payments.push(row);
        earlyPayment.resolve(row);
      }
    });
    const cancelled = assert.rejects(scanning, { name: "AbortError" });
    await watched.promise;
    await new Promise(setImmediate);
    t.mock.timers.tick(4_000);
    const row = await earlyPayment.promise;
    assert.equal(row.pending, 1_000);
    assert.equal(row.height, 1850);
    assert.equal(row.live, false);
    await new Promise(setImmediate);
    t.mock.timers.tick(4_000);
    await lateStarted.promise;
    await controller.lock();
    await cancelled;
    late.resolve();
    await new Promise(setImmediate);
    assert.equal(payments.length, 1);
  } finally {
    await controller.lock();
    late.resolve();
    tailKeys.resolve();
  }
});

test("Hashstone manual coin control preserves exact inputs and rejects stale or unapproved coins", async () => {
  const values = new Map();
  globalThis.localStorage = { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
  let spent = false;
  let confirmed = false;
  let returnSubset = false;
  const requests = [];
  const empty = { used: false, confirmed: 0, pending: 0, history: [], utxos: [] };
  const first = { txid: funding, vout: 0, value: 3_000, confirmed: true };
  const other = { txid: funding, vout: 1, value: 7_000, confirmed: true };
  const second = { txid: "44".repeat(32), vout: 2, value: 2_000 };
  const selectedOutpoints = [first, second].map(coin => coin.txid + ":" + coin.vout);
  const selected = [first, second].map(({ txid, vout }) => ({ txid, vout }));
  const quote = { amount: 1_000, fee: 100, change: 3_900, total: 5_000, vsize: 100, inputs: 2, selected };
  Object.assign(globalThis.walletTest, {
    async invoke(req) {
      if (req.op === "create") {
        assert.equal(req.profile, "hashstone");
        return { words, id: hashstoneId, profile: "hashstone" };
      }
      if (req.op === "lock") return {};
      if (req.op === "addresses") return { addresses: Array.from({ length: req.count }, (_, i) => address(req.branch, req.start + i)) };
      assert.equal(req.exactInputs, true);
      assert.deepEqual(req.coins.map(({ txid, vout }) => txid + ":" + vout), selectedOutpoints);
      requests.push(req);
      if (req.op === "quote") return returnSubset ? { ...quote, selected: [selected[0]] } : quote;
      if (req.op === "sign") return { ...quote, hex, txid, psbt };
      throw new Error("Unexpected engine action " + req.op);
    },
    networkStatus: async () => ({ height: 1850 }),
    getRawTx: async () => hex,
    openWalletScanner: async () => ({
      live: true, height: 1850, connection: 1, refresh: async () => {},
      async scan(targets) {
        return targets.map(target => target === address(0, 0) ? {
          ...empty, used: true, confirmed: 10_000, utxos: [first, other]
        } : target === address(0, 1) && !spent ? {
          ...empty, used: true, confirmed: confirmed ? 2_000 : 0, pending: confirmed ? 0 : 2_000,
          utxos: [{ ...second, confirmed }]
        } : empty);
      }
    })
  });
  try {
    const opened = await controller.create();
    assert.equal(opened.profile, "hashstone");
    assert.equal("policy" in opened, false);
    assert.equal(opened.id, hashstoneId);
    const snapshot = await controller.sync();
    assert.equal(snapshot.profile, "hashstone");
    assert.equal(snapshot.freshWallet, true);
    assert.deepEqual(snapshot.coins, [
      { ...first, address: address(0, 0), branch: 0, index: 0 },
      { ...other, address: address(0, 0), branch: 0, index: 0 },
      { ...second, confirmed: false, address: address(0, 1), branch: 0, index: 1 }
    ]);
    assert.equal(snapshot.reservedConfirmed + snapshot.reservedUnconfirmed, 0);
    for (const mode of ["schnorr-p521", "toString"])
      await assert.rejects(controller.quote({ ...payment, mode, selectedOutpoints }), /supported spending path/);
    await assert.rejects(controller.quote({ ...payment, selectedOutpoints: [] }), /between 1 and 50 coins/);
    await assert.rejects(controller.quote({ ...payment, selectedOutpoints: [selectedOutpoints[0], selectedOutpoints[0]] }), /duplicate/);
    await assert.rejects(controller.quote({ ...payment, selectedOutpoints: [funding + ":4294967295"] }), /invalid/);
    await assert.rejects(controller.quote({ ...payment, selectedOutpoints: [funding + ":3"] }), /no longer available/);
    await assert.rejects(controller.quote({ ...payment, selectedOutpoints }), /unconfirmed/);

    returnSubset = true;
    await assert.rejects(controller.quote({ ...payment, selectedOutpoints, includeUnconfirmed: true }), /invalid coin selection/);
    returnSubset = false;
    const reviewed = await controller.quote({ ...payment, selectedOutpoints, includeUnconfirmed: true });
    assert.equal(reviewed.pendingInputs, 1);
    spent = true;
    await assert.rejects(controller.sign(), /no longer available/);
    await assert.rejects(controller.quote({ ...payment, selectedOutpoints, includeUnconfirmed: true }), /no longer available/);
    assert.equal(requests.filter(req => req.op === "sign").length, 0);

    spent = false;
    confirmed = true;
    const confirmedQuote = await controller.quote({ ...payment, mode: "schnorr-p521-shrincs", selectedOutpoints });
    assert.deepEqual(confirmedQuote, quote);
    confirmed = false;
    await assert.rejects(controller.sign(), /unconfirmed/);
    confirmed = true;
    assert.deepEqual(await controller.sign(), { txid, hex, psbt });
    assert.equal(requests.filter(req => req.op === "sign").length, 1);
    assert.equal(requests.at(-1).mode, "schnorr-p521-shrincs");
    await controller.cancelPayment();
    for (const mode of ["p521", "shrincs", "schnorr-p521-shrincs"]) {
      await controller.quote({ ...payment, mode, selectedOutpoints });
      assert.equal(requests.at(-1).mode, mode);
    }
  } finally {
    await controller.lock();
  }
});

function recoveredWallet({ used = [], cursors = [0, 0] } = {}) {
  const values = new Map([[cursorsKey, JSON.stringify(cursors)], ["shrincsnet-wallet:v1", "retired"]]);
  globalThis.localStorage = {
    get length() { return values.size; },
    key: index => [...values.keys()][index],
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key)
  };
  const scanned = [];
  globalThis.walletTest = {
    exists: () => false,
    async invoke(req) {
      assert.equal("policy" in req, false);
      if (req.op === "restore") {
        assert.equal(req.profile, "hashstone");
        return { id, profile: req.profile };
      }
      if (req.op === "lock") return {};
      assert.equal(req.op, "addresses");
      assert.ok(req.count <= 2);
      return { addresses: Array.from({ length: req.count }, (_, i) => address(req.branch, req.start + i)) };
    },
    openWalletScanner: async () => ({
      live: true, height: 300, connection: 1, refresh: async () => {},
      scan: async targets => targets.map(target => {
        scanned.push(target);
        return { used: used.includes(target), confirmed: 0, pending: 0, utxos: [], history: [] };
      })
    }),
    networkStatus: async () => ({ height: 300 })
  };
  return { values, scanned };
}

async function compactReview(t) {
  const { values } = recoveredWallet({ used: [address(0, 0)] });
  const { invoke, openWalletScanner } = walletTest;
  const parents = [funding, "44".repeat(32), "55".repeat(32), "66".repeat(32)];
  const coins = parents.map(txid => ({ txid, vout: 0, value: 500, confirmed: true }));
  const selected = parents.slice(0, 3).map(txid => ({ txid, vout: 0 }));
  const quote = { amount: 1_000, fee: 100, change: 400, total: 1_500, vsize: 100, inputs: 3, selected, stateful: true };
  const scanner = await openWalletScanner();
  const scan = scanner.scan;
  scanner.scan = async targets => (await scan(targets)).map(row => row.used ?
    { ...row, confirmed: 2_000, utxos: coins } : row);
  walletTest.openWalletScanner = async () => scanner;
  walletTest.getRawTx = async () => hex;
  const signed = { ...quote, vsize: 91, txid, hex, psbt };
  walletTest.invoke = async req => {
    if (req.op === "quote") return quote;
    if (req.op === "exportPsbt") return { ...quote, psbt };
    if (req.op === "importPsbt") return signed;
    return invoke(req);
  };
  await controller.restore(words);
  t.after(() => controller.lock());
  await controller.sync();
  const request = { ...payment, mode: "shrincs", stateful: true };
  await controller.quote(request);
  return { values, signed, request, selected };
}

test("compact requests export only selected funding and reuse the reviewed change", async t => {
  const { values, selected, request } = await compactReview(t);
  await assert.rejects(controller.sign(), /external signer/);
  const bundle = JSON.parse(await controller.exportSigningRequest());
  assert.deepEqual(bundle, {
    format: "canopy-792cf696/1", ...request, changeIndex: 0, exactInputs: true, psbt,
    coins: selected.map(coin => ({ ...coin, value: 500, branch: 0, index: 0, raw: hex }))
  });
  assert.equal(await controller.exportPsbt(), psbt);
  assert.equal(values.get(cursorsKey), "[1,1]");
});

test("a compact import can shrink the witness but cannot change the approved fee or mode", async t => {
  const { signed, values } = await compactReview(t);
  signed.vsize = 101;
  await assert.rejects(controller.importPsbt(psbt), /size differs/);
  signed.vsize = 91;
  signed.stateful = false;
  await assert.rejects(controller.importPsbt(psbt), /signature mode/);
  signed.stateful = true;
  signed.fee++;
  await assert.rejects(controller.importPsbt(psbt), /differs from the quote/);
  assert.equal(values.get(cursorsKey), "[1,0]");
  signed.fee--;
  assert.deepEqual(await controller.importPsbt(psbt), { txid, hex, psbt, vsize: 91, stateful: true });
});

test("a rejected oversized offline request does not advance the change cursor", async t => {
  const { values } = await compactReview(t);
  const raw = "00".repeat(3_500_000);
  walletTest.getRawTx = async () => raw;
  await assert.rejects(controller.exportSigningRequest(), /too large/);
  assert.equal(values.get(cursorsKey), "[1,0]");
});

test("compact review refuses non-SHRINCS paths and missing stateful consent", async t => {
  const { request } = await compactReview(t);
  for (const mode of ["schnorr", "p521"])
    await assert.rejects(controller.quote({ ...request, mode }), /supported spending path/);
  await assert.rejects(controller.quote({ ...request, stateful: false }), /different SHRINCS mode/);
  assert.throws(() => controller.exportSigningRequest(), /Review a stateful/);
});

test("recovery scans a single pair of branches and waits for history before issuing", async t => {
  const { scanned } = recoveredWallet();
  await controller.restore(words);
  t.after(() => controller.lock());
  await assert.rejects(controller.receiveAddress(), /Sync transaction history/);
  const snapshot = await controller.sync();
  assert.equal(await controller.receiveAddress(), address(0, 0));
  assert.equal(new Set(scanned).size, 40);
  assert.equal(snapshot.watched.length, 40);
  assert.equal(snapshot.watched.some(row => "policy" in row), false);
  assert.deepEqual(Object.keys(controller.spendModeNames).sort(), ["p521", "schnorr", "schnorr-p521-shrincs", "shrincs"]);
});

test("discovery follows a payment at the gap boundary independently on each branch", async t => {
  const { scanned } = recoveredWallet({ used: [address(0, 19), address(0, 39), address(1, 2)] });
  await controller.restore(words);
  t.after(() => controller.lock());
  const snapshot = await controller.sync();
  assert.equal(snapshot.address, address(0, 40));
  assert.equal(snapshot.changeIndex, 3);
  assert.equal(new Set(scanned).size, 60 + 23);
});

test("sync preserves addresses issued in a second tab without trusting a retired cursor", async t => {
  const { values } = recoveredWallet({ cursors: [3, 5] });
  values.set("shrincsnet-wallet/cursors/v1/" + id, "[480,480]");
  await controller.restore(words);
  t.after(() => controller.lock());
  assert.equal((await controller.sync()).address, address(0, 3));
  values.set(cursorsKey, "[8,2]");
  const snapshot = await controller.sync();
  assert.equal(snapshot.receiveIndex, 8);
  assert.equal(snapshot.changeIndex, 5);
  assert.equal(values.get(cursorsKey), "[8,5]");
  assert.equal(await controller.nextAddress(), address(0, 9));
});

test("a corrupt cursor cannot redirect recovery or mask activity", async t => {
  const { values } = recoveredWallet({ cursors: [-1, 500], used: [address(0, 2)] });
  await controller.restore(words);
  t.after(() => controller.lock());
  assert.equal((await controller.sync()).address, address(0, 3));
  assert.equal(values.get(cursorsKey), "[3,0]");
});

test("reset leaves old browser records and unrelated wallet cursors untouched", async () => {
  const { values } = recoveredWallet();
  const other = "canopy/792cf696/cursors/" + hashstoneId;
  values.set(other, "[3,5]");
  await controller.restore(words);
  await controller.sync();
  await controller.reset();
  assert.equal(values.get("shrincsnet-wallet:v1"), "retired");
  assert.equal(values.get(other), "[3,5]");
  assert.equal(values.has(cursorsKey), false);
});

test("saved previews survive failed background scans and stay scoped to the unlocked wallet", { timeout: 5000 }, async () => {
  const values = new Map();
  globalThis.localStorage = {
    get length() { return values.size; },
    key: index => [...values.keys()][index],
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key)
  };
  const cacheKey = (record, profile) => "canopy/792cf696/snapshot-cache/" + record + "/" + profile;
  const firstAddressCache = "canopy/792cf696/address-cache/old-cache-vault/0/0";
  const empty = { used: false, confirmed: 0, pending: 0, history: [], utxos: [] };
  let record;
  let active;
  let restoreGate;
  let runScan;
  let mismatched = false;
  let chainChecks = 0;
  const batches = [];
  const requests = [];
  globalThis.walletTest = {
    exists: () => !!record,
    identity: () => record.id,
    save: async payload => {
      record = { id: record ? "new-cache-vault" : "old-cache-vault", payload };
      return record.id;
    },
    loadRecord: async () => record,
    remove: () => { record = undefined; },
    async invoke(req) {
      switch (req.op) {
        case "create": active = "hashstone"; return { words, id, profile: "hashstone" };
        case "restore":
          await restoreGate;
          active = req.profile;
          return { id: mismatched ? "55".repeat(16) : id, profile: active };
        case "lock": active = undefined; return {};
        case "addresses":
          requests.push(req);
          const entrySize = 228;
          return {
            addresses: Array.from({ length: req.count }, (_, i) => derive(active, req.branch, req.start + i)),
            cache: Buffer.alloc(req.count * entrySize + 32, 0x11).toString("base64")
          };
        default: throw new Error("Unexpected engine action " + req.op);
      }
    },
    networkStatus: async () => {
      chainChecks++;
      return { height: 1850 };
    },
    faucetUrl: () => "https://example.test/",
    openWalletScanner: async ({ signal }) => ({
      live: true, height: 1850, connection: 1, refresh: async () => {},
      async scan(targets) {
        signal.throwIfAborted();
        batches.push(targets);
        await runScan?.();
        return targets.map(target => target === derive("hashstone", 0, 0) ? {
          ...empty, used: true, confirmed: 10_000,
          history: [{ txid: funding, confirmed: true, time: 160, delta: 10_000 }],
          utxos: [{ txid: funding, vout: 0, confirmed: true, value: 10_000 }]
        } : empty);
      }
    })
  };
  async function persisted(key) {
    for (let i = 0; i < 200 && !values.has(key); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(values.has(key), "No entry at " + key);
  }
  try {
    await controller.create();
    assert.equal(await controller.prepareFreshReceive(), derive("hashstone", 0, 0));
    assert.equal(chainChecks, 0);
    await controller.verifyFaucetAddress(derive("hashstone", 0, 0));
    assert.equal(chainChecks, 1);
    await controller.save("initial password");
    const settled = await controller.sync();
    assert.equal(settled.balance, 10_000);
    assert.equal(settled.address, derive("hashstone", 0, 1));
    await persisted(cacheKey("old-cache-vault", "hashstone"));
    await persisted(firstAddressCache);
    await controller.lock();
    await controller.unlock("initial password");
    const warmStart = requests.length;
    await controller.sync();
    const warm = requests.slice(warmStart).filter(req => req.branch === 0 && req.start === 0);
    assert.equal(warm.length, 1);
    assert.equal(warm[0].count, 2);
    assert.ok(warm[0].cache);

    await controller.save("updated password");
    assert.equal(values.has(cacheKey("old-cache-vault", "hashstone")), false);
    assert.equal(values.has(firstAddressCache), false);
    await persisted(cacheKey("new-cache-vault", "hashstone"));
    assert.equal(await controller.nextAddress(), derive("hashstone", 0, 2));
    await controller.lock();

    const signer = Promise.withResolvers();
    restoreGate = signer.promise;
    const savedPreview = Promise.withResolvers();
    const opening = controller.unlock("updated password", savedPreview.resolve);
    const preview = await savedPreview.promise;
    await assert.rejects(controller.backup(), /Unlock/);
    assert.equal(preview.profile, "hashstone");
    assert.equal(preview.saved, "password");
    assert.equal(preview.cached, true);
    assert.equal(preview.live, false);
    assert.ok(preview.cachedAt > 0);
    assert.equal(preview.balance, settled.balance);
    assert.deepEqual(preview.coins, settled.coins);
    assert.equal(preview.address, null);
    assert.equal(preview.watched.find(row => row.branch === 0 && row.index === 1).phase, "issued");
    assert.equal(preview.watched.some(row => row.branch === 0 && row.current), false);
    await assert.rejects(controller.quote(payment), /Unlock/);
    signer.resolve();
    await opening;
    restoreGate = undefined;
    assert.deepEqual(controller.cachedSnapshot(), preview);

    const stalled = Promise.withResolvers();
    const scanning = Promise.withResolvers();
    runScan = () => {
      scanning.resolve();
      return stalled.promise;
    };
    const background = controller.sync({ fast: true });
    const failed = assert.rejects(background, /temporarily unavailable/);
    await scanning.promise;
    assert.deepEqual(batches.at(-1), [derive("hashstone", 0, 2)]);
    await assert.rejects(controller.quote(payment), /syncing/);
    await assert.rejects(controller.nextAddress(), /syncing/);
    stalled.reject(new Error("temporarily unavailable"));
    await failed;
    assert.deepEqual(controller.cachedSnapshot(), preview);
    await assert.rejects(controller.quote({ ...payment, selectedOutpoints: [funding + ":0"] }), /syncing/);

    const hanging = Promise.withResolvers();
    const scanStarted = Promise.withResolvers();
    runScan = () => {
      scanStarted.resolve();
      return hanging.promise;
    };
    const cancelled = assert.rejects(controller.sync(), { name: "AbortError" });
    await scanStarted.promise;
    await controller.lock();
    await cancelled;
    assert.equal(controller.cachedSnapshot(), undefined);
    runScan = undefined;
    hanging.resolve();
    const back = Promise.withResolvers();
    await controller.unlock("updated password", back.resolve);
    assert.equal((await back.promise).id, id);
    assert.equal(controller.cachedSnapshot().id, id);
    assert.equal((await controller.sync()).address, derive("hashstone", 0, 2));
    await controller.lock();
    mismatched = true;
    await controller.unlock("updated password");
    assert.equal(controller.cachedSnapshot(), undefined);
    await controller.reset();
    assert.equal(values.has(cacheKey("new-cache-vault", "hashstone")), false);
    assert.equal(values.has("canopy/792cf696/address-cache/new-cache-vault/0/0"), false);
  } finally {
    await controller.lock();
  }
});
