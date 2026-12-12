import { invoke } from "./engine.js";
import * as net from "./network.js";
import * as vault from "./vault.js";

export const { explorerTx, faucetUrl } = net;

const GAP = 20;
const LIMIT = 500;
const MAX_ISSUED = LIMIT - GAP - 1;
const BATCH = 20;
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
  session = { id: response.id, words, fresh, lastUsed: [-1, -1], reserved: new Set(), addresses: [new Map(), new Map()] };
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
  if (session) session.words = "";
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
    const count = Math.min(BATCH, LIMIT - start);
    const result = await invoke({ op: "addresses", branch, start, count });
    current(wallet);
    if (!Array.isArray(result.addresses) || result.addresses.length !== count) throw new Error("Invalid signer address batch.");
    result.addresses.forEach((address, offset) => addresses.set(start + offset, address));
  }
  return addresses.get(index);
}

function outpoint(coin) {
  return coin.txid + ":" + coin.vout;
}

function recordActivity(draft, rows) {
  for (const row of rows) {
    const other = draft.activity.get(row.txid);
    const delta = row.delta + (other?.delta ?? 0);
    if (!Number.isSafeInteger(delta)) throw new Error("Invalid activity total.");
    draft.activity.set(row.txid, {
      ...row, delta,
      confirmed: row.confirmed || !!other?.confirmed,
      time: row.time ?? other?.time ?? 0
    });
  }
}

async function discover(wallet, draft, branch, onProgress) {
  let lastUsed = -1;
  let index = 0;
  let horizon = cursor(wallet, branch) + 1;
  while (index < Math.max(lastUsed + 1 + GAP, horizon)) {
    if (index >= LIMIT) throw new Error("Discovery exceeded 500 addresses. This wallet needs a wider recovery scan.");
    current(wallet);
    const address = await storedAddress(wallet, branch, index);
    const row = await net.scanAddress(address);
    current(wallet);
    if (row.used) lastUsed = index;
    draft.confirmed += row.confirmed;
    draft.pending += row.pending;
    if (!Number.isSafeInteger(draft.pending) || !Number.isSafeInteger(draft.confirmed)) throw new Error("Invalid wallet balance.");
    recordActivity(draft, row.history);
    for (const utxo of row.utxos) {
      if (!utxo.confirmed || utxo.value <= 0 || wallet.reserved.has(outpoint(utxo))) continue;
      const coin = { txid: utxo.txid, vout: utxo.vout, value: utxo.value, branch, index };
      if (draft.coins.has(outpoint(coin))) throw new Error("The explorer returned conflicting unspent outputs.");
      draft.coins.set(outpoint(coin), coin);
    }
    onProgress?.({ scanned: ++draft.scanned });
    index++;
    horizon = Math.max(horizon, cursor(wallet, branch) + 1);
  }
  return lastUsed;
}

export async function sync({ onProgress } = {}) {
  const wallet = unlocked();
  if (wallet.syncing) return wallet.syncing;
  if (wallet.busy) throw new Error("Wait for the current payment action to finish.");
  wallet.syncing = (async () => {
    const { height } = await net.networkStatus({ fresh: true });
    current(wallet);
    const draft = { activity: new Map(), coins: new Map(), confirmed: 0, pending: 0, scanned: 0 };
    const lastUsed = [];
    for (const branch of [0, 1]) lastUsed.push(await discover(wallet, draft, branch, onProgress));
    current(wallet);
    const index = cursor(wallet, 0, lastUsed[0] + 1);
    cursor(wallet, 1, lastUsed[1] + 1);
    const address = index <= MAX_ISSUED ? await storedAddress(wallet, 0, index) : null;
    current(wallet);
    wallet.lastUsed = lastUsed;
    wallet.coins = draft.coins;
    wallet.fresh = false;
    return {
      id: wallet.id, height, address, balance: draft.confirmed + draft.pending,
      confirmed: draft.confirmed, pending: draft.pending,
      spendable: [...draft.coins.values()].reduce((sum, coin) => sum + coin.value, 0),
      activity: [...draft.activity.values()].sort((a, b) => b.time - a.time)
    };
  })().finally(() => { wallet.syncing = undefined; });
  return wallet.syncing;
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
  if (wallet.syncing || !wallet.coins) throw new Error("Wait for transaction history to finish syncing.");
  const index = cursor(wallet, 0) + 1;
  if (index > wallet.lastUsed[0] + GAP || index > MAX_ISSUED) {
    throw new Error("Receive address limit reached. Sync after receiving a payment before issuing more addresses.");
  }
  const address = await storedAddress(wallet, 0, index);
  current(wallet);
  if (cursor(wallet, 0) >= index) throw new Error("The receive address changed. Refresh the wallet.");
  cursor(wallet, 0, index);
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

export async function quote({ address, amount, rate, mode }) {
  const wallet = unlocked();
  if (wallet.busy || wallet.syncing || !wallet.coins) throw new Error("Wait for the wallet to finish syncing or signing.");
  if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(rate) || rate < 1 || rate > 1000 ||
      !["schnorr", "shrincs"].includes(mode) || typeof address !== "string" || !address.startsWith("tb1")) {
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
    const plan = { address, amount, rate, mode, changeIndex,
      coins: [...wallet.coins.values()].filter(coin => !wallet.reserved.has(outpoint(coin))) };
    if (!plan.coins.length) throw new Error("A confirmed unspent output is required.");
    const result = await invoke({ op: "quote", ...plan });
    current(wallet);
    checkSelection(plan, result);
    wallet.plan = { request: plan, expected: result };
    return result;
  } finally {
    wallet.busy = false;
  }
}

export async function sign() {
  const wallet = unlocked();
  if (wallet.signed) return wallet.signed.result;
  if (wallet.busy || wallet.syncing || !wallet.plan) throw new Error("Review a fresh transaction quote before signing.");
  wallet.busy = true;
  const { request, expected } = wallet.plan;
  try {
    await net.networkStatus({ fresh: true });
    current(wallet);
    const selected = new Set(expected.selected.map(outpoint));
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
    if (cursor(wallet, 1) !== request.changeIndex) throw new Error("The change address advanced. Quote the payment again.");
    if (expected.change > 0) cursor(wallet, 1, request.changeIndex + 1);
    const result = await invoke({ op: "sign", ...request, coins });
    current(wallet);
    checkSelection(request, result);
    for (const field of ["amount", "fee", "total", "change", "vsize", "inputs"]) {
      if (result[field] !== expected[field]) throw new Error("The signed result differs from the quote. Review a new payment.");
    }
    if (result.selected.map(outpoint).some(id => !selected.has(id)) || result.selected.length !== selected.size ||
        typeof result.hex !== "string" || !/^[a-f0-9]{64}$/.test(result.txid)) {
      throw new Error("The signed inputs differ from the quote.");
    }
    wallet.plan = undefined;
    wallet.signed = { result: { hex: result.hex, txid: result.txid }, selected };
    return wallet.signed.result;
  } catch (error) {
    wallet.plan = undefined;
    throw error;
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
