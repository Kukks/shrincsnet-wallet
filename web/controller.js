import { invoke } from "./engine.js";
import * as net from "./network.js";
import * as vault from "./vault.js";

export const { explorerTx, faucetUrl } = net;

const GAP = 20;
const LIMIT = 500;
const MAX_ISSUED = LIMIT - GAP - 1;
const BATCH = 20;
const WATCH_BATCH = 40;
const POLL_INTERVAL = 30_000;
let epoch = 0;
let session;
let transition = Promise.resolve();
let opening = false;

function unlocked() {
  if (!session) throw new Error("Unlock the wallet first.");
  return session;
}

function current(wallet) {
  if (session !== wallet) throw new Error("The wallet session changed. Try again after unlocking.");
}

function cursorKey(id) {
  return "shrincsnet-wallet/cursors/v1/" + id;
}

function readCursors(id) {
  const saved = localStorage.getItem(cursorKey(id));
  if (saved === null) return [0, 0];
  const values = JSON.parse(saved);
  if (!Array.isArray(values) || values.length !== 2 ||
      values.some(n => !Number.isSafeInteger(n) || n < 0 || n >= LIMIT)) {
    throw new Error("The saved address positions are invalid.");
  }
  return values;
}

function cursor(wallet, branch, candidate) {
  const all = readCursors(wallet.id);
  if (candidate === undefined) return all[branch];
  all[branch] = Math.max(all[branch], candidate);
  localStorage.setItem(cursorKey(wallet.id), JSON.stringify(all));
  return all[branch];
}

function setSession(response, words, fresh = false) {
  if (!/^[a-f0-9]{32}$/.test(response.id)) throw new Error("Invalid wallet fingerprint from the signer.");
  readCursors(response.id);
  session = {
    id: response.id, words, fresh, lastUsed: [-1, -1], reserved: new Set(),
    addresses: [new Map(), new Map()], derivations: [new Map(), new Map()], rows: new Map(), dirty: new Map(), revision: 0
  };
  return session;
}

function lifecycle(operation) {
  const run = transition.then(operation);
  transition = run.catch(() => {});
  return run;
}

async function open(op, getWords) {
  if (session || opening) throw new Error("Lock the current wallet first.");
  opening = true;
  const token = ++epoch;
  return lifecycle(async () => {
    try {
      const words = getWords ? await getWords() : undefined;
      if (token !== epoch) throw new Error("Wallet opening cancelled.");
      const result = await invoke(words ? { op, words } : { op });
      if (token !== epoch) throw new Error("Wallet opening cancelled.");
      const phrase = words ?? result.words;
      if (typeof phrase !== "string" || phrase.length === 0) throw new Error("The recovery phrase is empty.");
      setSession(result, phrase, op === "create");
      return op === "create" ? { words: phrase, id: result.id } : { id: result.id };
    } catch (error) {
      await invoke({ op: "lock" }).catch(() => {});
      throw error;
    } finally {
      opening = false;
    }
  });
}

export async function init() {
  return { saved: vault.exists() };
}

export function create() {
  return open("create");
}

export function restore(words) {
  return open("restore", () => {
    if (typeof words !== "string" || !words.trim()) throw new Error("Enter the recovery words.");
    return words.normalize("NFKD").trim().replace(/\s+/g, " ");
  });
}

export function unlock(password) {
  return open("restore", () => vault.load(password));
}

export function save(password) {
  const wallet = unlocked();
  return lifecycle(async () => {
    current(wallet);
    if (password !== null) await vault.save(wallet.words, password);
    current(wallet);
  });
}

export function lock() {
  ++epoch;
  if (session) {
    session.words = "";
    session.watcher?.stop();
    stopScanner(session);
  }
  session = undefined;
  return lifecycle(() => invoke({ op: "lock" }));
}

export async function reset() {
  await lock();
  await lifecycle(() => vault.remove());
}

export async function backup() {
  return unlocked().words;
}

async function storedAddress(wallet, branch, index) {
  const addresses = wallet.addresses[branch];
  if (!addresses.has(index)) {
    const start = index - index % BATCH;
    const pending = wallet.derivations[branch];
    if (!pending.has(start)) {
      const count = Math.min(BATCH, LIMIT - start);
      pending.set(start, invoke({ op: "addresses", branch, start, count }).then(result => {
        current(wallet);
        if (!Array.isArray(result.addresses) || result.addresses.length !== count) throw new Error("Invalid signer address batch.");
        result.addresses.forEach((address, offset) => addresses.set(start + offset, address));
      }).finally(() => pending.delete(start)));
    }
    await pending.get(start);
  }
  return addresses.get(index);
}

function outpoint(coin) {
  return coin.txid + ":" + coin.vout;
}

function recordActivity(draft, rows) {
  for (const row of rows) {
    const other = draft.activity.get(row.txid);
    const delta = row.delta === null || other?.delta === null ? null : row.delta + (other?.delta ?? 0);
    if (delta !== null && !Number.isSafeInteger(delta)) throw new Error("Invalid activity total.");
    draft.activity.set(row.txid, {
      ...row, delta,
      confirmed: row.confirmed && (other?.confirmed ?? true),
      time: row.time ?? other?.time ?? 0
    });
  }
}

function stopScanner(wallet) {
  wallet.abortScanner?.abort();
  wallet.abortScanner = undefined;
  wallet.scanner = undefined;
}

function flagChanged(wallet, addresses) {
  for (const address of addresses) wallet.dirty.set(address, ++wallet.revision);
  wallet.watcher?.queue();
}

function scanner(wallet) {
  if (!wallet.scanner) {
    wallet.abortScanner = new AbortController();
    wallet.scanner = net.openWalletScanner({
      signal: wallet.abortScanner.signal,
      onChange: addresses => {
        if (session === wallet) flagChanged(wallet, addresses);
      }
    });
  }
  return wallet.scanner;
}

async function collect(wallet, source, rows, batch, run, onProgress) {
  const targets = await Promise.all(batch.map(async ({ branch, index }) => ({
    branch, index, address: await storedAddress(wallet, branch, index)
  })));
  run.signal.throwIfAborted();
  const data = await source.scan(targets.map(row => row.address), { fresh: run.fresh });
  current(wallet);
  run.signal.throwIfAborted();
  for (let i = 0; i < targets.length; i++) rows.set(targets[i].address, { ...targets[i], ...data[i] });
  run.scanned += targets.length;
  onProgress?.({ scanned: run.scanned });
}

async function discover(wallet, source, rows, run, onProgress) {
  const index = [0, 0];
  const lastUsed = [-1, -1];
  for (;;) {
    for (const row of rows.values()) {
      if (row.used) lastUsed[row.branch] = Math.max(lastUsed[row.branch], row.index);
    }
    const batch = [];
    for (const branch of [0, 1]) {
      const stop = Math.max(lastUsed[branch] + 1 + GAP, cursor(wallet, branch) + 1);
      if (stop > LIMIT) throw new Error("Discovery exceeded 500 addresses. This wallet needs a wider recovery scan.");
      const end = batch.length + WATCH_BATCH / 2;
      while (index[branch] < stop && batch.length < end) {
        const i = index[branch]++;
        if (!rows.has(wallet.addresses[branch].get(i))) batch.push({ branch, index: i });
      }
    }
    if (!batch.length) return lastUsed;
    await collect(wallet, source, rows, batch, run, onProgress);
  }
}

async function snapshotWallet(wallet, { onProgress, fast }) {
  const scannerPromise = scanner(wallet);
  const run = { signal: wallet.abortScanner.signal, scanned: 0, fresh: !fast };
  const source = await scannerPromise;
  await source.refresh();
  current(wallet);
  run.signal.throwIfAborted();
  const initialCheck = wallet.rows.size === 0;
  const chain = !source.live || !fast || initialCheck
    ? await net.networkStatus({ fresh: !fast || initialCheck }) : null;
  const dirty = new Map(wallet.dirty);
  const rows = new Map(wallet.rows);
  const resubscribe = source.live && (wallet.lastScanner !== source || wallet.lastConnection !== source.connection);
  const batch = [...rows.values()].filter(row => !fast || resubscribe || dirty.has(row.address));
  if (fast && !source.live) {
    const cursors = readCursors(wallet.id);
    for (const row of rows.values()) {
      if (row.index <= cursors[row.branch] && !batch.includes(row)) batch.push(row);
    }
  }
  for (let offset = 0; offset < batch.length; offset += WATCH_BATCH) {
    await collect(wallet, source, rows, batch.slice(offset, offset + WATCH_BATCH), run, onProgress);
  }
  const lastUsed = await discover(wallet, source, rows, run, onProgress);
  current(wallet);
  run.signal.throwIfAborted();
  const height = source.live ? source.height : (chain ?? await net.networkStatus()).height;
  current(wallet);
  run.signal.throwIfAborted();
  const index = cursor(wallet, 0, lastUsed[0] + 1);
  const changeIndex = cursor(wallet, 1, lastUsed[1] + 1);
  const address = index <= MAX_ISSUED ? await storedAddress(wallet, 0, index) : null;
  current(wallet);
  run.signal.throwIfAborted();
  const draft = { activity: new Map(), coins: new Map(), confirmed: 0, pending: 0 };
  const watched = [...rows.values()].sort((a, b) => a.branch - b.branch || a.index - b.index).map(row => {
    draft.confirmed += row.confirmed;
    draft.pending += row.pending;
    if (!Number.isSafeInteger(draft.pending) || !Number.isSafeInteger(draft.confirmed)) throw new Error("Invalid wallet balance.");
    recordActivity(draft, row.history);
    let spendable = 0;
    let unconfirmed = 0;
    for (const utxo of row.utxos) {
      if (utxo.value <= 0 || wallet.reserved.has(outpoint(utxo))) continue;
      const { txid, vout, value, confirmed } = utxo;
      const coin = { txid, vout, value, confirmed, branch: row.branch, index: row.index };
      if (draft.coins.has(outpoint(coin))) throw new Error("SHRINCSnet returned conflicting unspent outputs.");
      draft.coins.set(outpoint(coin), coin);
      if (confirmed) spendable += value;
      else unconfirmed += value;
    }
    const active = row.branch === 0 ? index : changeIndex;
    const phase = row.used ? "used" : row.index < active ? "issued" :
      row.index === active ? (row.branch === 0 ? "receive" : "change") : "lookahead";
    return { ...row, spendable, unconfirmed, phase, current: row.index === active && active <= MAX_ISSUED };
  });
  for (const [address, revision] of dirty) {
    if (wallet.dirty.get(address) === revision) wallet.dirty.delete(address);
  }
  wallet.rows = rows;
  wallet.lastScanner = source;
  wallet.lastConnection = source.connection;
  wallet.lastUsed = lastUsed;
  wallet.coins = draft.coins;
  wallet.activity = draft.activity;
  wallet.fresh = false;
  return {
    id: wallet.id, height, address, balance: draft.confirmed + draft.pending,
    confirmed: draft.confirmed, pending: draft.pending,
    spendable: watched.reduce((sum, row) => sum + row.spendable, 0),
    mempoolSpendable: watched.reduce((sum, row) => sum + row.unconfirmed, 0),
    activity: [...draft.activity.values()].sort((a, b) => Number(a.confirmed) - Number(b.confirmed) || b.time - a.time),
    watched, live: source.live
  };
}

export async function sync({ onProgress, fast = false } = {}) {
  const wallet = unlocked();
  if (wallet.syncing) return wallet.syncing;
  if (wallet.busy) throw new Error("Wait for the current payment action to finish.");
  wallet.syncing = snapshotWallet(wallet, { onProgress, fast }).finally(() => { wallet.syncing = undefined; });
  return wallet.syncing;
}

export function watchWallet({ onSnapshot, onError, immediate = false } = {}) {
  const wallet = unlocked();
  wallet.watcher?.stop();
  let stopped = false;
  let timer;
  let running = false;
  let queued = false;
  const watcher = {
    queue(delay = 350) {
      if (stopped) return;
      if (running) {
        queued = true;
        return;
      }
      clearTimeout(timer);
      timer = setTimeout(tick, delay);
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      stopScanner(wallet);
      if (wallet.watcher === watcher) wallet.watcher = undefined;
    }
  };
  async function tick() {
    if (stopped || session !== wallet) return;
    if (wallet.busy) {
      watcher.queue(1200);
      return;
    }
    running = true;
    let updated = false;
    try {
      const snapshot = await sync({ fast: true });
      if (!stopped && session === wallet) {
        onSnapshot?.(snapshot);
        updated = true;
      }
    } catch (error) {
      if (!stopped && session === wallet) onError?.(error);
    } finally {
      running = false;
      watcher.queue(queued || (updated && wallet.dirty.size) ? 350 : POLL_INTERVAL);
      queued = false;
    }
  }
  wallet.watcher = watcher;
  watcher.queue(immediate || wallet.dirty.size ? 350 : POLL_INTERVAL);
  return () => watcher.stop();
}

export async function transactionDetails(txid) {
  const wallet = unlocked();
  const [detail, raw] = await Promise.all([net.getTransaction(txid), net.getRawTx(txid)]);
  current(wallet);
  const known = wallet.activity?.get(txid);
  if (!known) return { ...detail, raw };
  return { ...detail, raw, confirmed: known.confirmed, time: known.confirmed ? known.time || detail.time : null };
}

export function watchAddress(address) {
  const wallet = unlocked();
  const owned = wallet.addresses.some(branch => [...branch.values()].includes(address));
  if (!owned) throw new Error("This address is outside the wallet's scan range.");
  flagChanged(wallet, [address]);
}

export async function watchDescriptors() {
  const wallet = unlocked();
  const { receiveDescriptor, changeDescriptor } = await invoke({ op: "watch" });
  current(wallet);
  if (typeof receiveDescriptor !== "string" || typeof changeDescriptor !== "string") {
    throw new Error("Cannot export the wallet descriptors.");
  }
  return { receiveDescriptor, changeDescriptor };
}

export async function receiveAddress() {
  const wallet = unlocked();
  if (!wallet.fresh && !wallet.coins) throw new Error("Sync transaction history first to find a fresh receive address.");
  await net.networkStatus();
  current(wallet);
  const index = cursor(wallet, 0);
  if (index > MAX_ISSUED) throw new Error("This wallet has no more receive addresses in its scan range.");
  return storedAddress(wallet, 0, index);
}

export async function nextAddress() {
  const wallet = unlocked();
  if (!wallet.coins) throw new Error("Wait for transaction history to finish syncing.");
  const index = cursor(wallet, 0) + 1;
  if (index > wallet.lastUsed[0] + GAP || index > MAX_ISSUED) {
    throw new Error("Receive address limit reached. Sync after receiving a payment before issuing more addresses.");
  }
  const address = await storedAddress(wallet, 0, index);
  current(wallet);
  if (cursor(wallet, 0) >= index) throw new Error("The receive address changed. Refresh the wallet.");
  cursor(wallet, 0, index);
  flagChanged(wallet, [address]);
  return address;
}

function checkSelection(plan, result) {
  const eligible = new Set(plan.coins.map(outpoint));
  if (!Array.isArray(result.selected) || !result.selected.length || result.selected.length > 50 ||
      new Set(result.selected.map(outpoint)).size !== result.selected.length ||
      result.selected.some(coin => !eligible.has(outpoint(coin)))) {
    throw new Error("The signer returned an invalid coin selection.");
  }
}

export async function quote({ address, amount, rate, mode, includeUnconfirmed = false }) {
  const wallet = unlocked();
  if (wallet.syncing) await wallet.syncing;
  current(wallet);
  if (wallet.busy || !wallet.coins) throw new Error("Wait for the wallet to finish syncing or signing.");
  if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(rate) || rate < 1 || rate > 1000 ||
      !["schnorr", "shrincs"].includes(mode) || typeof includeUnconfirmed !== "boolean" ||
      typeof address !== "string" || !address.startsWith("tb1")) {
    throw new Error("Enter a testnet address, amount in sats and fee rate from 1 to 1,000 sat/vB.");
  }
  if (wallet.signed) throw new Error("Broadcast the signed transaction or lock this session before creating another.");
  const changeIndex = cursor(wallet, 1);
  if (amount !== 0 && (changeIndex > wallet.lastUsed[1] + GAP || changeIndex > MAX_ISSUED)) {
    throw new Error("The wallet needs a fresh change address. Sync before quoting again.");
  }
  wallet.busy = true;
  wallet.plan = undefined;
  try {
    await net.networkStatus();
    current(wallet);
    const plan = { address, amount, rate, mode, changeIndex, includeUnconfirmed,
      coins: [...wallet.coins.values()].filter(coin => (coin.confirmed || includeUnconfirmed) && !wallet.reserved.has(outpoint(coin))) };
    if (!plan.coins.length) throw new Error(includeUnconfirmed ? "An unspent output is required." : "A confirmed unspent output is required.");
    const result = await invoke({ op: "quote", ...plan });
    current(wallet);
    checkSelection(plan, result);
    wallet.plan = { request: plan, expected: result };
    const pendingInputs = result.selected.filter(item => !wallet.coins.get(outpoint(item))?.confirmed).length;
    return pendingInputs ? { ...result, pendingInputs } : result;
  } finally {
    wallet.busy = false;
  }
}

export async function sign() {
  const wallet = unlocked();
  if (wallet.signed) return wallet.signed.result;
  return completePayment("sign");
}

export function exportPsbt() {
  return completePayment("exportPsbt");
}

export function importPsbt(psbt) {
  if (typeof psbt !== "string" || psbt.length > 1_000_000 || !/^cHNidP[a-zA-Z0-9+/]+={0,2}$/.test(psbt)) {
    throw new Error("Enter a Base64-encoded PSBT under 1 MB.");
  }
  return completePayment("importPsbt", psbt);
}

async function completePayment(op, psbt) {
  const wallet = unlocked();
  if (wallet.syncing) await wallet.syncing;
  current(wallet);
  if (wallet.busy || !wallet.plan) throw new Error("Review a fresh transaction quote first.");
  wallet.busy = true;
  const plan = wallet.plan;
  const { request, expected } = plan;
  try {
    await net.networkStatus({ fresh: true });
    current(wallet);
    const selected = new Set(expected.selected.map(outpoint));
    if (expected.selected.some(coin => {
      const currentCoin = wallet.coins.get(outpoint(coin));
      return !currentCoin || (!currentCoin.confirmed && !request.includeUnconfirmed) || wallet.reserved.has(outpoint(coin));
    }))
      throw new Error("A reviewed input is no longer available. Quote the payment again.");
    const first = new Map();
    for (const coin of expected.selected) {
      if (!first.has(coin.txid)) first.set(coin.txid, outpoint(coin));
    }
    const coins = [];
    for (const coin of request.coins) {
      if (first.get(coin.txid) === outpoint(coin)) {
        const raw = await net.getRawTx(coin.txid);
        current(wallet);
        coins.push({ ...coin, raw });
      } else {
        coins.push(coin);
      }
    }
    const expectedCursor = request.changeIndex + Number(plan.changeReserved ?? false);
    if (cursor(wallet, 1) !== expectedCursor) throw new Error("The change address advanced. Quote the payment again.");
    const result = await invoke({ op, ...request, coins, psbt });
    current(wallet);
    checkSelection(request, result);
    for (const field of ["amount", "fee", "total", "change", "vsize", "inputs"]) {
      if (result[field] !== expected[field]) throw new Error("The signer result differs from the quote. Review a new payment.");
    }
    if (result.selected.map(outpoint).some(id => !selected.has(id)) || result.selected.length !== selected.size ||
        typeof result.psbt !== "string" || !result.psbt.startsWith("cHNidP")) {
      throw new Error("The signer result differs from the reviewed inputs.");
    }

    if (expected.change > 0 && !plan.changeReserved) {
      if (cursor(wallet, 1) !== expectedCursor) throw new Error("The change address advanced. Quote the payment again.");
      cursor(wallet, 1, request.changeIndex + 1);
      plan.changeReserved = true;
    }

    if (op === "exportPsbt") return result.psbt;
    if (typeof result.hex !== "string" || !/^[a-f0-9]{64}$/.test(result.txid)) {
      throw new Error("The signer did not return a valid transaction.");
    }
    wallet.plan = undefined;
    const scripts = result.prevoutScripts ? { prevoutScripts: result.prevoutScripts } : {};
    wallet.signed = { result: { hex: result.hex, txid: result.txid, psbt: result.psbt, ...scripts }, selected };
    return wallet.signed.result;
  } finally {
    wallet.busy = false;
  }
}

export async function cancelPayment() {
  const wallet = unlocked();
  if (wallet.busy) throw new Error("Wait for the current payment action to finish.");
  wallet.plan = undefined;
  wallet.signed = undefined;
}

export async function publish() {
  const wallet = unlocked();
  if (wallet.busy || !wallet.signed) throw new Error("Review and sign a payment first.");
  wallet.busy = true;
  try {
    await net.networkStatus({ fresh: true });
    current(wallet);
    const { result, selected } = wallet.signed;
    selected.forEach(id => wallet.reserved.add(id));
    const txid = await net.broadcast(result.hex, result.txid, () => current(wallet));
    current(wallet);
    wallet.signed = undefined;
    return txid;
  } finally {
    wallet.busy = false;
  }
}
