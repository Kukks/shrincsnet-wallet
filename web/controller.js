import { invoke } from "./engine.js";
import * as net from "./network.js";
import * as vault from "./vault.js";
import * as demoVault from "./demo-vault.js";
import { createAddressCache, clearAddressCache } from "./address-cache.js";

export const { explorerTx, faucetUrl } = net;

export const walletProfiles = Object.freeze({
  v1: "Canopy v1 · Original wallet",
  v2: "Canopy v2 · Per-address SHRINCS"
});

const GAP = 20;
const LIMIT = 500;
const MAX_ISSUED = LIMIT - GAP - 1;
const BATCH = 20;
const HD_BATCH = 4;
const WATCH_BATCH = 40;
const POLL_INTERVAL = 30_000;
let epoch = 0;
let session;
let transition = Promise.resolve();
let opening = false;
let savedVault;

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

function profileName(profile) {
  if (typeof profile !== "string" || !Object.hasOwn(walletProfiles, profile)) throw new Error("Unsupported wallet profile.");
  return profile;
}

function profileKey(id) {
  return "shrincsnet-wallet/last-viewed-profile/" + id;
}

function forgetProfile(record) {
  if (!record?.id) return;
  try {
    localStorage.removeItem(profileKey(record.id));
  } catch {
    // The preference is scoped to the retired vault record.
  }
}

function backupPayload(words, profile) {
  return profile === "v1" ? words : JSON.stringify({ words, profile });
}

function unpackBackup(payload, record) {
  if (!payload.startsWith("{")) return { words: payload, profile: "v1", record };
  const { words, profile } = JSON.parse(payload);
  return { words, profile: profileName(profile), record };
}

export function activeProfile() {
  return session?.profile;
}

function newSession(response, words, profile, fresh = false) {
  if (!/^[a-f0-9]{32}$/.test(response.id)) throw new Error("Invalid wallet fingerprint from the signer.");
  if (response.profile !== profile) throw new Error("The signer opened a different wallet profile.");
  if (typeof words !== "string" || !words.length) throw new Error("The recovery phrase is empty.");
  readCursors(response.id);
  return {
    id: response.id, profile, words, fresh, lastUsed: [-1, -1], reserved: new Set(),
    addresses: [new Map(), new Map()], derivations: [new Map(), new Map()], rows: new Map(), dirty: new Map(), revision: 0
  };
}

function bindAddressCache(wallet) {
  wallet.cache?.close();
  wallet.cache = wallet.profile === "v2" && savedVault?.id
    ? createAddressCache(wallet.words, wallet.id, savedVault.id) : undefined;
}

function lifecycle(operation) {
  const run = transition.then(operation);
  transition = run.catch(() => {});
  return run;
}

async function open(op, getBackup, persist = false) {
  if (session || opening) throw new Error("Lock the current wallet first.");
  opening = true;
  const token = ++epoch;
  return lifecycle(async () => {
    try {
      if (persist && vault.exists()) throw new Error("Unlock the saved test wallet before creating another.");
      const backup = getBackup ? await getBackup() : undefined;
      const preferred = backup?.record?.id ? localStorage.getItem(profileKey(backup.record.id)) : null;
      const recognized = preferred !== null && Object.hasOwn(walletProfiles, preferred);
      const profile = recognized ? preferred : backup?.profile ?? "v2";
      const profileWarning = preferred !== null && !recognized
        ? "The last-viewed profile could not be read. Opened the saved profile instead." : undefined;
      if (token !== epoch) throw new Error("Wallet opening cancelled.");
      const result = await invoke(backup ? { op, words: backup.words, profile } : { op, profile });
      if (token !== epoch) throw new Error("Wallet opening cancelled.");
      const next = newSession(result, backup?.words ?? result.words, profile, op === "create");
      if (backup?.record) savedVault = backup.record;
      let storageUnavailable = false;
      if (persist) {
        try {
          const id = await demoVault.save(backupPayload(next.words, profile));
          savedVault = { id, mode: "demo" };
        } catch (error) {
          if (!(error instanceof demoVault.DemoStorageError)) throw error;
          savedVault = undefined;
          storageUnavailable = true;
        }
      }
      if (token !== epoch) throw new Error("Wallet opening cancelled.");
      bindAddressCache(next);
      session = next;
      return { id: result.id, profile, saved: savedVault?.mode ?? null, storageUnavailable, profileWarning };
    } catch (error) {
      await invoke({ op: "lock" }).catch(() => {});
      throw error;
    } finally {
      opening = false;
    }
  });
}

export async function init() {
  if (vault.exists()) {
    savedVault = { id: vault.identity(), mode: "password", legacy: true };
    return { saved: "password" };
  }
  try {
    const record = await demoVault.read();
    savedVault = record ? { id: record.id, mode: record.mode } : undefined;
  } catch (error) {
    if (error instanceof demoVault.DemoStorageError) {
      savedVault = undefined;
      return { saved: null, storageUnavailable: true };
    }
    savedVault = { mode: "damaged" };
    return { saved: "damaged", error };
  }
  if (savedVault?.mode === "demo") {
    try {
      return { ...await reopen(), reopened: true };
    } catch (error) {
      return { saved: "demo", error };
    }
  }
  return { saved: savedVault?.mode ?? null };
}

export function create() {
  return open("create", undefined, true);
}

export function restore(words, profile = "v1") {
  return open("restore", () => {
    if (typeof words !== "string" || !words.trim()) throw new Error("Enter the recovery words.");
    return { words: words.normalize("NFKD").trim().replace(/\s+/g, " "), profile: profileName(profile) };
  }, true);
}

async function loadDemo(mode, password) {
  const record = await demoVault.read();
  if (record?.mode !== mode) throw new Error("The saved test wallet changed. Reload the page to open it.");
  const payload = await demoVault.load(record, password);
  return unpackBackup(payload, { id: record.id, mode });
}

export function reopen() {
  return open("restore", () => loadDemo("demo"));
}

export function unlock(password) {
  return open("restore", async () => {
    if (!vault.exists()) return loadDemo("password", password);
    const { id, payload } = await vault.loadRecord(password);
    return unpackBackup(payload, { id, mode: "password", legacy: true });
  });
}

export function save(password) {
  const wallet = unlocked();
  return lifecycle(async () => {
    current(wallet);
    const previous = savedVault;
    const payload = backupPayload(wallet.words, wallet.profile);
    if (savedVault?.mode === "demo") {
      const id = await demoVault.protect(payload, password, savedVault.id);
      savedVault = { id, mode: "password" };
    } else {
      const id = await vault.save(payload, password);
      savedVault = { id, mode: "password", legacy: true };
    }
    forgetProfile(previous);
    if (previous?.id) clearAddressCache(previous.id);
    bindAddressCache(wallet);
    current(wallet);
    return { saved: savedVault.mode };
  });
}

export function switchProfile(profile) {
  const wallet = unlocked();
  return lifecycle(async () => {
    current(wallet);
    profileName(profile);
    if (profile === wallet.profile) return;
    if (wallet.busy || wallet.signed || wallet.plan) throw new Error("Finish the current payment before switching profiles.");
    wallet.busy = true;
    wallet.watcher?.stop();
    stopScanner(wallet);
    let replaced = false;
    try {
      await wallet.syncing?.catch(() => {});
      current(wallet);
      const result = await invoke({ op: "restore", words: wallet.words, profile });
      replaced = true;
      current(wallet);
      const next = newSession(result, wallet.words, profile);
      if (next.id === wallet.id) throw new Error("Wallet profiles must have different fingerprints.");
      if (savedVault?.id) localStorage.setItem(profileKey(savedVault.id), profile);
      bindAddressCache(next);
      session = next;
      wallet.cache?.close();
      wallet.words = "";
    } catch (error) {
      if (replaced && session === wallet) {
        try {
          await invoke({ op: "restore", words: wallet.words, profile: wallet.profile });
        } catch {
          void lock().catch(() => {});
        }
      }
      throw error;
    } finally {
      wallet.busy = false;
    }
  });
}

export function lock() {
  ++epoch;
  if (session) {
    session.cache?.close();
    session.words = "";
    session.watcher?.stop();
    stopScanner(session);
  }
  session = undefined;
  return lifecycle(() => invoke({ op: "lock" }));
}

export async function reset() {
  await lifecycle(async () => {
    if (savedVault?.legacy) vault.remove();
    else if (savedVault) await demoVault.remove(savedVault.id);
    forgetProfile(savedVault);
    session?.cache?.close();
    if (savedVault?.id) clearAddressCache(savedVault.id);
    savedVault = undefined;
  });
  await lock();
}

export async function backup() {
  return unlocked().words;
}

async function storedAddress(wallet, branch, index) {
  const addresses = wallet.addresses[branch];
  if (!addresses.has(index)) {
    const batch = wallet.profile === "v2" ? HD_BATCH : BATCH;
    const start = index - index % batch;
    const pending = wallet.derivations[branch];
    if (!pending.has(start)) {
      const count = Math.min(batch, LIMIT - start);
      pending.set(start, deriveAddresses(wallet, branch, start, count).finally(() => pending.delete(start)));
    }
    await pending.get(start);
  }
  return addresses.get(index);
}

async function deriveAddresses(wallet, branch, start, count) {
  const cached = await wallet.cache?.read(branch, start, count);
  current(wallet);
  const request = { op: "addresses", branch, start, count };
  if (cached) request.cache = cached;
  const result = await invoke(request);
  current(wallet);
  if (!Array.isArray(result.addresses) || result.addresses.length !== count) throw new Error("Invalid signer address batch.");
  result.addresses.forEach((address, offset) => wallet.addresses[branch].set(start + offset, address));
  if (result.cache && result.cache !== cached) void wallet.cache?.write(branch, start, count, result.cache);
}

export async function prepareFreshReceive() {
  const wallet = unlocked();
  if (wallet.profile !== "v2" || !wallet.fresh) return;
  const index = cursor(wallet, 0);
  if (index > MAX_ISSUED) return;
  if (!wallet.addresses[0].has(index)) {
    await Promise.all([net.networkStatus(), deriveAddresses(wallet, 0, index, 1)]);
  } else {
    await net.networkStatus();
  }
  current(wallet);
  const address = wallet.addresses[0].get(index);
  net.faucetUrl(address);
  return address;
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
      outgoing: (other?.outgoing ?? false) || row.delta < 0,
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
  const missing = ({ branch, index }) => !wallet.addresses[branch].has(index);
  const pending = wallet.profile === "v2" ? batch.filter(missing) : [];
  const deriving = pending.length;
  if (deriving) onProgress?.({ scanned: run.scanned, deriving, derived: 0 });
  const targets = [];
  const groupSize = deriving ? HD_BATCH : batch.length;
  let derived = 0;
  for (let offset = 0; offset < batch.length; offset += groupSize) {
    const group = batch.slice(offset, offset + groupSize);
    targets.push(...await Promise.all(group.map(async ({ branch, index }) => ({
      branch, index, address: await storedAddress(wallet, branch, index)
    }))));
    run.signal.throwIfAborted();
    const ready = deriving - pending.filter(missing).length;
    if (ready > derived) {
      derived = ready;
      onProgress?.({ scanned: run.scanned, deriving, derived });
    }
  }
  run.signal.throwIfAborted();
  if (deriving) onProgress?.({ scanned: run.scanned, checking: targets.length });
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
  const draft = { activity: new Map(), coins: new Map(), confirmed: 0, pending: 0,
    reservedConfirmed: 0, reservedUnconfirmed: 0 };
  const watched = [...rows.values()].sort((a, b) => a.branch - b.branch || a.index - b.index).map(row => {
    draft.confirmed += row.confirmed;
    draft.pending += row.pending;
    if (!Number.isSafeInteger(draft.pending) || !Number.isSafeInteger(draft.confirmed)) throw new Error("Invalid wallet balance.");
    recordActivity(draft, row.history);
    let spendable = 0;
    let unconfirmed = 0;
    for (const utxo of row.utxos) {
      if (utxo.value <= 0) continue;
      const { txid, vout, value, confirmed } = utxo;
      if (wallet.reserved.has(outpoint(utxo))) {
        draft[confirmed ? "reservedConfirmed" : "reservedUnconfirmed"] += value;
        continue;
      }
      const coin = { txid, vout, value, confirmed, address: row.address, branch: row.branch, index: row.index };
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
  for (const txid of wallet.submitted ?? []) {
    const tx = draft.activity.get(txid);
    if (tx) tx.outgoing = true;
  }
  wallet.activity = draft.activity;
  const freshWallet = wallet.fresh && wallet.profile === "v2";
  wallet.fresh = false;
  return {
    id: wallet.id, height, address, freshWallet, balance: draft.confirmed + draft.pending,
    confirmed: draft.confirmed, pending: draft.pending,
    spendable: watched.reduce((sum, row) => sum + row.spendable, 0),
    mempoolSpendable: watched.reduce((sum, row) => sum + row.unconfirmed, 0),
    reservedConfirmed: draft.reservedConfirmed, reservedUnconfirmed: draft.reservedUnconfirmed,
    coins: [...draft.coins.values()].map(coin => ({ ...coin })),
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
  let receiveCount;
  let changeCount;
  if (wallet.profile === "v2") {
    const cursors = readCursors(wallet.id);
    const counts = cursors.map((position, branch) =>
      Math.min(LIMIT, Math.max(position + 1, wallet.lastUsed[branch] + 1 + GAP)));
    for (const { branch, index } of wallet.rows.values())
      counts[branch] = Math.max(counts[branch], index + 1);
    [receiveCount, changeCount] = counts;
  }
  const { receiveDescriptor, changeDescriptor } = await invoke({ op: "watch", receiveCount, changeCount });
  current(wallet);
  if (typeof receiveDescriptor !== "string" || typeof changeDescriptor !== "string") {
    throw new Error("Cannot export the wallet descriptors.");
  }
  if (wallet.profile === "v2") {
    if (receiveDescriptor.split("\n").length !== receiveCount || changeDescriptor.split("\n").length !== changeCount) {
      throw new Error("The signer returned a different watch-only range.");
    }
    return { receiveDescriptor, changeDescriptor, receiveCount, changeCount };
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

const MAX_INPUTS = 50;
const OUTPOINT_PATTERN = /^[a-f0-9]{64}:(?:0|[1-9][0-9]{0,9})$/;

function checkSelection(plan, result) {
  const eligible = new Set(plan.coins.map(outpoint));
  if (!Array.isArray(result.selected) || !result.selected.length || result.selected.length > MAX_INPUTS ||
      (plan.exactInputs && result.selected.length !== eligible.size) ||
      new Set(result.selected.map(outpoint)).size !== result.selected.length ||
      result.selected.some(coin => !eligible.has(outpoint(coin)))) {
    throw new Error("The signer returned an invalid coin selection.");
  }
}

function manualInputs(wallet, selectedOutpoints) {
  if (!Array.isArray(selectedOutpoints) || !selectedOutpoints.length || selectedOutpoints.length > MAX_INPUTS)
    throw new Error("Select between 1 and 50 coins.");
  if (new Set(selectedOutpoints).size !== selectedOutpoints.length ||
      selectedOutpoints.some(id => typeof id !== "string" || !OUTPOINT_PATTERN.test(id) || Number(id.slice(65)) >= 0xffffffff))
    throw new Error("The coin selection includes an invalid or duplicate outpoint.");
  const coins = selectedOutpoints.map(id => wallet.coins.get(id));
  if (coins.some((coin, i) => !coin || wallet.reserved.has(selectedOutpoints[i])))
    throw new Error("A selected coin is no longer available. Update your coin selection.");
  return coins;
}

async function checkInputs(wallet, coins, includeUnconfirmed) {
  const addresses = [...new Set(coins.map(coin => coin.address))];
  const source = await scanner(wallet);
  const available = new Map();
  for (let offset = 0; offset < addresses.length; offset += WATCH_BATCH) {
    current(wallet);
    const batch = addresses.slice(offset, offset + WATCH_BATCH);
    const rows = await source.scan(batch, { fresh: true });
    for (const [i, row] of rows.entries()) {
      for (const coin of row.utxos) {
        const id = outpoint(coin);
        if (available.has(id)) throw new Error("SHRINCSnet returned conflicting unspent outputs.");
        available.set(id, { ...coin, address: batch[i] });
      }
    }
  }
  current(wallet);
  return coins.map(coin => {
    const id = outpoint(coin);
    const latest = available.get(id);
    if (!latest || latest.address !== coin.address || latest.value !== coin.value || wallet.reserved.has(id)) {
      flagChanged(wallet, [coin.address]);
      throw new Error("A selected coin is no longer available. Update your coin selection and review again.");
    }
    if (!latest.confirmed && !includeUnconfirmed) {
      flagChanged(wallet, [coin.address]);
      throw new Error("A selected coin is unconfirmed. Allow unconfirmed inputs or choose another coin.");
    }
    return { ...coin, confirmed: latest.confirmed };
  });
}

export async function quote({ address, amount, rate, mode, includeUnconfirmed = false, selectedOutpoints }) {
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
    const exactInputs = selectedOutpoints !== undefined;
    const coins = exactInputs
      ? await checkInputs(wallet, manualInputs(wallet, selectedOutpoints), includeUnconfirmed)
      : [...wallet.coins.values()].filter(coin => (coin.confirmed || includeUnconfirmed) && !wallet.reserved.has(outpoint(coin)));
    const plan = { address, amount, rate, mode, changeIndex, includeUnconfirmed, exactInputs, coins };
    if (!plan.coins.length) throw new Error(includeUnconfirmed ? "An unspent output is required." : "A confirmed unspent output is required.");
    const result = await invoke({ op: "quote", ...plan });
    current(wallet);
    checkSelection(plan, result);
    wallet.plan = { request: plan, expected: result };
    const confirmations = new Map(coins.map(coin => [outpoint(coin), coin.confirmed]));
    const pendingInputs = result.selected.filter(item => !confirmations.get(outpoint(item))).length;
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
    const reviewedCoins = request.coins.filter(coin => selected.has(outpoint(coin)));
    await checkInputs(wallet, reviewedCoins, request.includeUnconfirmed);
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
    (wallet.submitted ??= new Set()).add(txid);
    wallet.signed = undefined;
    return txid;
  } finally {
    wallet.busy = false;
  }
}
