import { invoke } from "./engine.js";
import * as net from "./network.js";
import * as vault from "./vault.js";
import * as demoVault from "./demo-vault.js";
import { createAddressCache, clearAddressCache } from "./address-cache.js";
import { createSnapshotCache, clearSnapshotCache } from "./snapshot-cache.js";
import { createDerivationPool } from "./derivation-pool.js";

export const { explorerTx, faucetUrl } = net;

export const profile = "hashstone";
export const spendModeNames = Object.freeze({
  "schnorr-p521-shrincs": "Schnorr + P-521 + SHRINCS",
  schnorr: "Schnorr only",
  p521: "P-521 only",
  shrincs: "SHRINCS only"
});

const GAP = 20;
const LIMIT = 500;
const MAX_ISSUED = LIMIT - GAP - 1;
const BATCH = 2;
const WATCH_BATCH = 40;
const POLL_INTERVAL = 30_000;
const FIRST_ADDRESS_POLL_INTERVAL = 4_000;
let epoch = 0;
let session;
let transition = Promise.resolve();
let opening = false;
let savedVault;

function unlocked() {
  if (!session) throw new Error("Unlock the wallet first.");
  current(session);
  return session;
}

function current(wallet) {
  if (session !== wallet) throw new Error("The wallet session changed. Try again after unlocking.");
}

const cursorPrefix = "canopy/792cf696/cursors/";

function readCursors(id) {
  try {
    const pair = JSON.parse(localStorage.getItem(cursorPrefix + id));
    if (Array.isArray(pair) && pair.length === 2 &&
        pair.every(n => Number.isSafeInteger(n) && n >= 0 && n < LIMIT)) return pair;
  } catch {}
  return [0, 0];
}

function cursor(wallet, branch, candidate) {
  const saved = readCursors(wallet.id);
  for (const i of [0, 1]) {
    wallet.cursors[i] = Math.max(wallet.cursors[i], saved[i], wallet.lastUsed[i] + 1);
  }
  if (candidate !== undefined) {
    wallet.cursors[branch] = Math.max(wallet.cursors[branch], candidate);
    try {
      localStorage.setItem(cursorPrefix + wallet.id, JSON.stringify(wallet.cursors));
    } catch {}
  }
  return wallet.cursors[branch];
}

function backupPayload(words) {
  return JSON.stringify({ words, profile });
}

function unpackBackup(payload, record) {
  const saved = JSON.parse(payload);
  if (saved?.profile !== profile || typeof saved.words !== "string" || !saved.words.trim())
    throw new Error("This backup does not belong to the restarted Hashstone signet.");
  return { words: saved.words, record };
}

function newSession(response, words, fresh) {
  if (!/^[a-f0-9]{32}$/.test(response.id)) throw new Error("Invalid wallet fingerprint from the signer.");
  if (response.profile !== profile) throw new Error("The signer opened a different wallet profile.");
  if (typeof words !== "string" || !words.length) throw new Error("The recovery phrase is empty.");
  return {
    id: response.id, words, fresh, cursors: readCursors(response.id), lastUsed: [-1, -1],
    reserved: new Set(), addresses: [new Map(), new Map()], derivations: new Map(),
    rows: new Map(), dirty: new Map(), revision: 0
  };
}

function bindAddressCache(wallet) {
  wallet.cache?.close();
  wallet.cache = savedVault?.id ? createAddressCache(wallet.words, wallet.id, savedVault.id) : undefined;
}

function displayPreview(snapshot, record) {
  if (!snapshot) return;
  const [receive, change] = readCursors(snapshot.id);
  const receiveIndex = Math.max(receive, snapshot.receiveIndex);
  const changeIndex = Math.max(change, snapshot.changeIndex);
  return {
    ...snapshot, address: snapshot.receiveIndex === receiveIndex ? snapshot.address : null,
    watched: snapshot.watched.map(row => {
      if (row.used) return { ...row, current: false };
      const target = row.branch === 0 ? receiveIndex : changeIndex;
      if (row.index === target && target === (row.branch === 0 ? snapshot.receiveIndex : snapshot.changeIndex))
        return { ...row, current: true, phase: row.branch === 0 ? "receive" : "change" };
      return { ...row, current: false, phase: row.index < target ? "issued" : "lookahead" };
    }),
    cached: true, freshWallet: false, live: false, saved: record.mode
  };
}

export function cachedSnapshot() {
  if (session) return displayPreview(session.preview, savedVault);
}

async function openSigner(op, backup, valid, onPreview) {
  const record = backup?.record;
  const cache = record?.id ? createSnapshotCache(backup.words, profile, record.id) : undefined;
  const request = backup ? { op, words: backup.words, profile } : { op, profile };
  async function readPreview() {
    let preview;
    try {
      const snapshot = await cache?.read();
      if (snapshot?.profile === profile && valid()) preview = displayPreview(snapshot, record);
    } catch {
      return;
    }
    if (preview) onPreview?.(preview);
    return preview;
  }
  try {
    const [result, preview] = await Promise.all([
      invoke(request),
      readPreview()
    ]);
    return { result, cache, preview: preview?.id === result.id ? preview : undefined };
  } catch (error) {
    cache?.close();
    throw error;
  }
}

function closeSession(wallet) {
  wallet.watcher?.stop();
  stopScanner(wallet);
  wallet.cache?.close();
  wallet.snapshotCache?.close();
  wallet.words = "";
  wallet.preview = undefined;
}

function lifecycle(operation) {
  const run = transition.then(operation);
  transition = run.catch(() => {});
  return run;
}

async function open(op, getBackup, persist = false, onPreview) {
  if (session || opening) throw new Error("Lock the current wallet first.");
  opening = true;
  const token = ++epoch;
  return lifecycle(async () => {
    let cache;
    try {
      if (persist && vault.exists()) throw new Error("Unlock the saved test wallet before creating another.");
      const backup = getBackup ? await getBackup() : undefined;
      if (token !== epoch) throw new Error("Wallet opening cancelled.");
      const opened = await openSigner(op, backup, () => token === epoch, onPreview);
      const { result, preview } = opened;
      cache = opened.cache;
      if (token !== epoch) throw new Error("Wallet opening cancelled.");
      const next = newSession(result, backup?.words ?? result.words, op === "create");
      if (backup?.record) savedVault = backup.record;
      let storageUnavailable = false;
      if (persist) {
        try {
          const id = await demoVault.save(backupPayload(next.words));
          savedVault = { id, mode: "demo" };
        } catch (error) {
          if (!(error instanceof demoVault.DemoStorageError)) throw error;
          savedVault = undefined;
          storageUnavailable = true;
        }
      }
      if (token !== epoch) throw new Error("Wallet opening cancelled.");
      bindAddressCache(next);
      next.snapshotCache = cache ?? (savedVault?.id
        ? createSnapshotCache(next.words, profile, savedVault.id) : undefined);
      next.preview = preview;
      session = next;
      return { id: result.id, profile, saved: savedVault?.mode ?? null, storageUnavailable };
    } catch (error) {
      cache?.close();
      await invoke({ op: "lock" }).catch(() => {});
      throw error;
    } finally {
      opening = false;
    }
  });
}

export async function init(onPreview) {
  if (vault.exists()) {
    savedVault = { id: vault.identity(), mode: "password", local: true };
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
      return { ...await reopen(onPreview), reopened: true };
    } catch (error) {
      return { saved: "demo", error };
    }
  }
  return { saved: savedVault?.mode ?? null };
}

export function create() {
  return open("create", undefined, true);
}

export function restore(words) {
  return open("restore", () => {
    if (typeof words !== "string" || !words.trim()) throw new Error("Enter the recovery words.");
    return { words: words.normalize("NFKD").trim().replace(/\s+/g, " ") };
  }, true);
}

async function loadDemo(mode, password) {
  const record = await demoVault.read();
  if (record?.mode !== mode) throw new Error("The saved test wallet changed. Reload the page to open it.");
  const payload = await demoVault.load(record, password);
  return unpackBackup(payload, { id: record.id, mode });
}

export function reopen(onPreview) {
  return open("restore", () => loadDemo("demo"), false, onPreview);
}

export function unlock(password, onPreview) {
  return open("restore", async () => {
    if (!vault.exists()) return loadDemo("password", password);
    const { id, payload } = await vault.loadRecord(password);
    return unpackBackup(payload, { id, mode: "password", local: true });
  }, false, onPreview);
}

export function save(password) {
  const wallet = unlocked();
  return lifecycle(async () => {
    current(wallet);
    const previous = savedVault;
    const payload = backupPayload(wallet.words);
    if (savedVault?.mode === "demo") {
      const id = await demoVault.protect(payload, password, savedVault.id);
      savedVault = { id, mode: "password" };
    } else {
      const id = await vault.save(payload, password);
      savedVault = { id, mode: "password", local: true };
    }
    wallet.snapshotCache?.close();
    if (previous?.id) {
      clearAddressCache(previous.id);
      clearSnapshotCache(previous.id);
    }
    current(wallet);
    bindAddressCache(wallet);
    wallet.snapshotCache = createSnapshotCache(wallet.words, profile, savedVault.id);
    if (wallet.latestSnapshot) void wallet.snapshotCache.write(wallet.latestSnapshot);
    return { saved: savedVault.mode };
  });
}

export function lock() {
  ++epoch;
  if (session) closeSession(session);
  session = undefined;
  return lifecycle(() => invoke({ op: "lock" }));
}

export async function reset() {
  await lifecycle(async () => {
    if (savedVault?.local) vault.remove();
    else if (savedVault) await demoVault.remove(savedVault.id);
    if (session?.id) {
      try { localStorage.removeItem(cursorPrefix + session.id); } catch {}
    }
    session?.cache?.close();
    session?.snapshotCache?.close();
    if (savedVault?.id) {
      clearAddressCache(savedVault.id);
      clearSnapshotCache(savedVault.id);
    }
    savedVault = undefined;
  });
  await lock();
}

export async function backup() {
  return unlocked().words;
}

function derivationKey(branch, start) {
  return branch + "/" + start;
}

async function deriveAddresses(wallet, branch, start, count,
  { cached, pool, signal, persist = true } = {}) {
  current(wallet);
  signal?.throwIfAborted();
  const request = { op: "addresses", branch, start, count };
  if (cached) request.cache = cached;
  const result = await (pool ? pool.derive(request) : invoke(request));
  current(wallet);
  signal?.throwIfAborted();
  if (!Array.isArray(result.addresses) || result.addresses.length !== count) throw new Error("Invalid signer address batch.");
  const addresses = wallet.addresses[branch];
  result.addresses.forEach((address, offset) => addresses.set(start + offset, address));
  if (persist && result.cache && result.cache !== cached)
    void wallet.cache?.write(branch, start, count, result.cache);
  return result.cache;
}

async function storedAddress(wallet, branch, index, run) {
  const addresses = wallet.addresses[branch];
  if (!addresses.has(index)) {
    const start = index - index % BATCH;
    const pending = wallet.derivations;
    const key = derivationKey(branch, start);
    let active = pending.get(key);
    if (!active || active.signal?.aborted) {
      const count = Math.min(BATCH, LIMIT - start);
      const request = fillAddressBatch(wallet, branch, start, count, run);
      active = { signal: run?.signal, request: request.finally(() => {
        if (pending.get(key) === active) pending.delete(key);
      }) };
      pending.set(key, active);
    }
    await active.request;
  }
  return addresses.get(index);
}

async function fillAddressBatch(wallet, branch, start, count, run) {
  const first = wallet.firstDerivation;
  const isFirstBatch = branch === 0 && first?.start === start;
  const cached = isFirstBatch ? undefined : await wallet.cache?.read(branch, start, count);
  await first?.address;
  const { pool, signal } = run ?? {};
  if (cached) return deriveAddresses(wallet, branch, start, count, { cached, signal });

  const addresses = wallet.addresses[branch];
  const parts = [];
  for (let index = start; index < start + count; index++) {
    if (addresses.has(index)) continue;
    const previous = parts.at(-1);
    if (previous && previous.start + previous.count === index) previous.count++;
    else parts.push({ start: index, count: 1 });
  }
  const full = parts[0]?.count === count;
  await Promise.all(parts.map(part => deriveAddresses(wallet, branch, part.start, part.count,
    { pool, signal, persist: full })));
  if (!full && parts.length && wallet.cache) {
    await deriveAddresses(wallet, branch, start, count, { signal });
  }
}

function priorityReceive(wallet, index) {
  const start = index - index % BATCH;
  if (wallet.firstDerivation?.index === index) return wallet.firstDerivation;
  const active = wallet.derivations.get(derivationKey(0, start));
  if (wallet.addresses[0].has(index) || (active && !active.signal?.aborted)) {
    return { index, address: storedAddress(wallet, 0, index) };
  }
  const count = Math.min(BATCH, LIMIT - start);
  const first = { index, start, cached: false, address: null };
  first.address = (async () => {
    const cached = await wallet.cache?.read(0, start, count);
    if (cached) {
      first.cached = true;
      await deriveAddresses(wallet, 0, start, count, { cached });
    } else await deriveAddresses(wallet, 0, index, 1, { persist: false });
    return wallet.addresses[0].get(index);
  })().finally(() => {
    if (wallet.firstDerivation === first) wallet.firstDerivation = undefined;
  });
  wallet.firstDerivation = first;
  return first;
}

export async function prepareFreshReceive() {
  const wallet = unlocked();
  if (!wallet.fresh) return;
  const index = cursor(wallet, 0);
  if (index > MAX_ISSUED) return;
  const address = await priorityReceive(wallet, index).address;
  current(wallet);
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
  wallet.firstChange?.(addresses);
  wallet.watcher?.queue();
}

function scanner(wallet) {
  if (!wallet.scanner) {
    const abort = wallet.abortScanner = new AbortController();
    wallet.scanner = net.openWalletScanner({
      signal: abort.signal,
      onChange: addresses => {
        if (session === wallet && !abort.signal.aborted) flagChanged(wallet, addresses);
      }
    });
  }
  return wallet.scanner;
}

function watchFirstAddress(wallet, run, rows, priority, { onFirstAddress, onFirstPayment }) {
  const { index } = priority;
  let address, source, revision, connection, live, inflight, timer;
  let version = 0;
  let stopped = false;
  let shown;

  function stable() {
    return revision === wallet.dirty.get(address) && connection === source.connection && live === source.live;
  }

  function schedule(delay) {
    if (stopped || run.signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => refresh().catch(() => {}), delay);
  }

  async function read() {
    const previousRevision = wallet.dirty.get(address);
    const previousConnection = source.connection;
    const [data] = await source.scan([address], { fresh: run.fresh && !version });
    const [, chain] = await run.ready;
    current(wallet);
    run.signal.throwIfAborted();
    const row = { address, branch: 0, index, ...data };
    const liveChanged = live !== source.live;
    revision = previousRevision;
    connection = previousConnection;
    live = source.live;
    if (!version) run.scanned++;
    rows.set(address, row);
    version++;
    if (!wallet.fresh || index !== cursor(wallet, 0)) return;
    if (liveChanged) onFirstAddress?.(address, { live });
    if (!onFirstPayment) return;
    const funded = row.utxos.some(coin => coin.value > 0);
    if (!shown && !funded) return;
    const status = JSON.stringify([row.confirmed, row.pending, live, row.utxos.map(coin =>
      [outpoint(coin), coin.value, coin.confirmed]).sort()]);
    if (status === shown) return;
    shown = status;
    onFirstPayment({ ...row, height: live ? source.height : chain.height, live, id: wallet.id });
  }

  function refresh() {
    clearTimeout(timer);
    if (inflight) return inflight;
    inflight = read().then(() => {
      if (!stable()) schedule(0);
      else if (!source.live) schedule(FIRST_ADDRESS_POLL_INTERVAL);
    }, error => {
      schedule(source.live ? 1_200 : FIRST_ADDRESS_POLL_INTERVAL);
      throw error;
    }).finally(() => { inflight = undefined; });
    return inflight;
  }

  function changed(addresses) {
    if (address && (addresses.includes(address) || (version && !stable()))) schedule(0);
  }
  wallet.firstChange = changed;
  const initial = Promise.all([priority.address, run.source]).then(async ([target, scanner]) => {
    current(wallet);
    run.signal.throwIfAborted();
    address = target;
    source = scanner;
    // A verified socket may subscribe before the explorer check returns.
    if (!source.live) await run.ready;
    run.signal.throwIfAborted();
    await refresh();
  });
  return {
    index, initial,
    get version() { return version; },
    get dirty() { return [address, revision]; },
    async settle() {
      await initial;
      while (inflight || !stable()) await refresh();
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
      if (wallet.firstChange === changed) wallet.firstChange = undefined;
    }
  };
}

async function collect(wallet, rows, batch, run, onProgress) {
  current(wallet);
  run.signal.throwIfAborted();
  const missing = ({ branch, index }) => !wallet.addresses[branch].has(index);
  const pending = batch.filter(missing);
  const deriving = pending.length;
  if (deriving) onProgress?.({ scanned: run.scanned, deriving, derived: 0 });
  let derived = 0;
  const targets = await Promise.all(batch.map(async ({ branch, index }) => {
    const address = await storedAddress(wallet, branch, index, run);
    run.signal.throwIfAborted();
    const ready = deriving - pending.filter(missing).length;
    if (ready > derived) {
      derived = ready;
      onProgress?.({ scanned: run.scanned, deriving, derived });
    }
    return { branch, index, address };
  }));
  const [[source]] = await Promise.all([run.ready, run.first?.initial]);
  current(wallet);
  run.signal.throwIfAborted();
  if (deriving) onProgress?.({ scanned: run.scanned, checking: targets.length });
  const data = await source.scan(targets.map(row => row.address), { fresh: run.fresh });
  current(wallet);
  run.signal.throwIfAborted();
  for (let i = 0; i < targets.length; i++) rows.set(targets[i].address, { ...targets[i], ...data[i] });
  run.scanned += targets.length;
  onProgress?.({ scanned: run.scanned });
}

async function discover(wallet, rows, run, onProgress) {
  const position = [0, 0];
  for (;;) {
    const lastUsed = [-1, -1];
    const scanned = [new Set(), new Set()];
    for (const row of rows.values()) {
      if (row.used) lastUsed[row.branch] = Math.max(lastUsed[row.branch], row.index);
      scanned[row.branch].add(row.index);
    }
    const batch = [];
    for (const branch of [0, 1]) {
      const stop = Math.max(lastUsed[branch] + 1 + GAP, cursor(wallet, branch) + 1);
      if (stop > LIMIT) throw new Error("Discovery exceeded 500 addresses. This wallet needs a wider recovery scan.");
      while (position[branch] < stop && batch.length < WATCH_BATCH) {
        const index = position[branch]++;
        if (branch === 0 && index === run.first?.index || scanned[branch].has(index)) continue;
        batch.push({ branch, index });
      }
    }
    if (batch.length) await collect(wallet, rows, batch, run, onProgress);
    else {
      const version = run.first?.version;
      await run.first?.settle();
      if (version === run.first?.version) return lastUsed;
    }
  }
}

async function snapshotWallet(wallet, options) {
  const { onProgress, fast, scannerPromise, signal } = options;
  const stop = new AbortController();
  const run = { signal: AbortSignal.any([signal, stop.signal]), scanned: 0, fresh: !fast };
  const rows = new Map(wallet.rows);
  const dirty = new Map(wallet.dirty);
  const initialCheck = wallet.rows.size === 0;
  run.source = scannerPromise.then(async source => {
    run.signal.throwIfAborted();
    await source.refresh();
    current(wallet);
    run.signal.throwIfAborted();
    return source;
  });
  run.ready = run.source.then(async source => {
    const chain = !source.live || !fast || initialCheck
      ? await net.networkStatus({ fresh: !fast || initialCheck }) : null;
    current(wallet);
    run.signal.throwIfAborted();
    return [source, chain];
  });
  void run.ready.catch(() => {});
  try {
    run.pool = createDerivationPool({ words: wallet.words, id: wallet.id, profile, invoke, signal: run.signal });
    const index = cursor(wallet, 0);
    if (initialCheck && index <= MAX_ISSUED)
      run.first = watchFirstAddress(wallet, run, rows, priorityReceive(wallet, index), options);
    const discovery = async () => {
      if (!initialCheck) {
        const [source] = await run.ready;
        const resubscribe = source.live && (wallet.lastScanner !== source || wallet.lastConnection !== source.connection);
        const batch = [...rows.values()].filter(row => !fast || resubscribe || dirty.has(row.address))
          .map(row => ({ branch: row.branch, index: row.index }));
        if (fast && !source.live) {
          for (const row of rows.values()) {
            const cursorAt = wallet.cursors[row.branch];
            if (row.index <= cursorAt && !batch.some(item =>
                item.branch === row.branch && item.index === row.index))
              batch.push({ branch: row.branch, index: row.index });
          }
        }
        for (let offset = 0; offset < batch.length; offset += WATCH_BATCH) {
          await collect(wallet, rows, batch.slice(offset, offset + WATCH_BATCH), run, onProgress);
        }
      }
      return discover(wallet, rows, run, onProgress);
    };
    const [lastUsed, [source, chain]] = await Promise.all([discovery(), run.ready, run.first?.initial]);
    run.first?.stop();
    if (run.first) {
      const [address, revision] = run.first.dirty;
      dirty.set(address, revision);
    }
    return await finalizeSnapshot(wallet, rows, dirty, lastUsed, source, chain, run);
  } finally {
    run.first?.stop();
    stop.abort();
    run.pool?.close();
  }
}

async function finalizeSnapshot(wallet, rows, dirty, lastUsed, source, chain, run) {
  current(wallet);
  run.signal.throwIfAborted();
  const height = source.live ? source.height : (chain ?? await net.networkStatus()).height;
  current(wallet);
  run.signal.throwIfAborted();
  wallet.lastUsed = lastUsed;
  const index = cursor(wallet, 0, lastUsed[0] + 1);
  const changeIndex = cursor(wallet, 1, lastUsed[1] + 1);
  const address = index <= MAX_ISSUED ? await storedAddress(wallet, 0, index, run) : null;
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
    const active = row.index === (row.branch === 0 ? index : changeIndex);
    const phase = row.used ? "used" : active ? (row.branch === 0 ? "receive" : "change")
      : row.index < wallet.cursors[row.branch] ? "issued" : "lookahead";
    return { ...row, spendable, unconfirmed, phase,
      current: active && (row.branch === 0 ? index : changeIndex) <= MAX_ISSUED };
  });
  for (const [address, revision] of dirty) {
    if (wallet.dirty.get(address) === revision) wallet.dirty.delete(address);
  }
  wallet.rows = rows;
  wallet.lastScanner = source;
  wallet.lastConnection = source.connection;
  wallet.coins = draft.coins;
  for (const txid of wallet.submitted ?? []) {
    const tx = draft.activity.get(txid);
    if (tx) tx.outgoing = true;
  }
  wallet.activity = draft.activity;
  const freshWallet = wallet.fresh;
  wallet.fresh = false;
  return {
    id: wallet.id, profile,
    height, address, receiveIndex: index, changeIndex, freshWallet,
    balance: draft.confirmed + draft.pending,
    confirmed: draft.confirmed, pending: draft.pending,
    spendable: watched.reduce((sum, row) => sum + row.spendable, 0),
    mempoolSpendable: watched.reduce((sum, row) => sum + row.unconfirmed, 0),
    reservedConfirmed: draft.reservedConfirmed, reservedUnconfirmed: draft.reservedUnconfirmed,
    coins: [...draft.coins.values()].map(coin => ({ ...coin })),
    activity: [...draft.activity.values()].sort((a, b) => Number(a.confirmed) - Number(b.confirmed) || b.time - a.time),
    watched, live: source.live
  };
}

export async function sync({ fast = false, ...callbacks } = {}) {
  const wallet = unlocked();
  if (wallet.syncing) return wallet.syncing;
  if (wallet.busy) throw new Error("Wait for the current payment action to finish.");
  const scannerPromise = scanner(wallet);
  const { signal } = wallet.abortScanner;
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  wallet.syncing = Promise.race([snapshotWallet(wallet, { ...callbacks, fast, scannerPromise, signal }), cancelled])
    .then(snapshot => {
      current(wallet);
      signal.throwIfAborted();
      wallet.latestSnapshot = snapshot;
      wallet.preview = undefined;
      void wallet.snapshotCache?.write(snapshot);
      return snapshot;
    }).finally(() => {
      signal.removeEventListener("abort", abort);
      wallet.syncing = undefined;
    });
  return wallet.syncing;
}

export function watchWallet({ onStart, onSnapshot, onError, immediate = false, ...syncCallbacks } = {}) {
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
    if (wallet.busy || wallet.syncing) {
      watcher.queue(1200);
      return;
    }
    running = true;
    let updated = false;
    try {
      onStart?.();
      if (stopped || session !== wallet) return;
      const snapshot = await sync({ ...syncCallbacks, fast: true });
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
  const rows = wallet.latestSnapshot?.watched ?? [...wallet.rows.values()];
  if (!rows.length) throw new Error("Sync the wallet before exporting descriptors.");
  const entries = rows.map(row => ({ branch: row.branch, index: row.index }));
  const result = await invoke({ op: "watch", addresses: entries });
  current(wallet);
  if (!Array.isArray(result.descriptors) || result.descriptors.length !== entries.length)
    throw new Error("The signer returned a different watch-only range.");
  return { descriptors: result.descriptors, count: entries.length };
}

export async function receiveAddress() {
  const wallet = unlocked();
  if (!wallet.fresh && !wallet.rows.size)
    throw new Error("Sync transaction history first to find a fresh receive address.");
  const index = cursor(wallet, 0);
  if (index > MAX_ISSUED) throw new Error("This wallet has no more receive addresses in its scan range.");
  return wallet.fresh ? priorityReceive(wallet, index).address :
    storedAddress(wallet, 0, index);
}

export async function verifyFaucetAddress(address) {
  const wallet = unlocked();
  const index = cursor(wallet, 0);
  if (index > MAX_ISSUED) throw new Error("This wallet has no more receive addresses in its scan range.");
  await net.networkStatus();
  current(wallet);
  const owned = await storedAddress(wallet, 0, index);
  current(wallet);
  if (address !== owned || index !== cursor(wallet, 0)) {
    throw new Error("Review your current receiving address before requesting test coins.");
  }
}

export async function nextAddress() {
  const wallet = unlocked();
  if (wallet.syncing || !wallet.coins) throw new Error("Wait for transaction history to finish syncing.");
  if (wallet.busy) throw new Error("Wait for the current wallet action to finish.");
  const index = cursor(wallet, 0) + 1;
  const used = wallet.lastUsed[0];
  if (index > used + GAP || index > MAX_ISSUED) {
    throw new Error("Receive address limit reached. Sync after receiving a payment before issuing more addresses.");
  }
  wallet.busy = true;
  try {
    const address = await storedAddress(wallet, 0, index);
    current(wallet);
    if (cursor(wallet, 0) >= index) throw new Error("The receive address changed. Refresh the wallet.");
    cursor(wallet, 0, index);
    flagChanged(wallet, [address]);
    return address;
  } finally {
    wallet.busy = false;
  }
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

export async function quote({ address, amount, rate, mode, stateful = false, includeUnconfirmed = false, selectedOutpoints }) {
  const wallet = unlocked();
  if (wallet.syncing || !wallet.coins) throw new Error("Wait for the wallet to finish syncing.");
  if (wallet.busy) throw new Error("Wait for the current payment action to finish.");
  if (!Object.hasOwn(spendModeNames, mode) || typeof stateful !== "boolean" || stateful && !mode.includes("shrincs"))
    throw new Error("Choose a supported spending path.");
  if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(rate) || rate < 1 || rate > 1000 ||
      typeof includeUnconfirmed !== "boolean" ||
      typeof address !== "string" || !address.startsWith("tb1")) {
    throw new Error("Enter a testnet address, amount in sats and fee rate from 1 to 1,000 sat/vB.");
  }
  if (wallet.signed) throw new Error("Broadcast the signed transaction or lock this session before creating another.");
  const changeIndex = cursor(wallet, 1);
  const usedChange = wallet.lastUsed[1];
  if (amount !== 0 && (changeIndex > usedChange + GAP || changeIndex > MAX_ISSUED)) {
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
    const plan = { address, amount, rate, mode, stateful, changeIndex, includeUnconfirmed, exactInputs, coins };
    if (!plan.coins.length) throw new Error(includeUnconfirmed ? "An unspent output is required." : "A confirmed unspent output is required.");
    const result = await invoke({ op: "quote", ...plan });
    current(wallet);
    checkSelection(plan, result);
    if (Boolean(result.stateful) !== stateful) throw new Error("The signer returned a different SHRINCS mode.");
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
  if (wallet.plan?.request.stateful) throw new Error("Use an external signer with protected SHRINCS state.");
  return completePayment("sign");
}

export function exportPsbt() {
  return completePayment("exportPsbt");
}

export function exportSigningRequest() {
  if (!unlocked().plan?.request.stateful) throw new Error("Review a stateful SHRINCS payment first.");
  return completePayment("exportPsbt", undefined, true);
}

export function importPsbt(psbt) {
  if (typeof psbt !== "string" || psbt.length > 1_000_000 || !/^cHNidP[a-zA-Z0-9+/]+={0,2}$/.test(psbt)) {
    throw new Error("Enter a Base64-encoded PSBT under 1 MB.");
  }
  return completePayment("importPsbt", psbt);
}

function signingRequest(request, coins, selected, psbt) {
  const { address, amount, mode, rate, changeIndex } = request;
  const inputs = coins.filter(coin => selected.has(outpoint(coin))).map(({ txid, vout, value, branch, index, raw }) =>
    ({ txid, vout, value, branch, index, raw }));
  const bundle = JSON.stringify({ format: "canopy-792cf696/1", address, amount, rate, mode, changeIndex,
    stateful: true, exactInputs: true, coins: inputs, psbt });
  if (bundle.length > 20_000_000) throw new Error("This request is too large. Review fewer inputs.");
  return bundle;
}

async function completePayment(op, psbt, offline = false) {
  const wallet = unlocked();
  if (wallet.syncing) throw new Error("Wait for the wallet to finish syncing.");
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
    if (cursor(wallet, 1) !== expectedCursor)
      throw new Error("The change address advanced. Quote the payment again.");
    const result = await invoke({ op, ...request, coins, psbt });
    current(wallet);
    checkSelection(request, result);
    const bounded = request.stateful && op === "importPsbt";
    if (Boolean(result.stateful) !== request.stateful || !Number.isSafeInteger(result.vsize) || result.vsize < 1 ||
        (bounded ? result.vsize > expected.vsize : result.vsize !== expected.vsize))
      throw new Error("The signature mode or transaction size differs from the quote.");
    for (const field of ["amount", "fee", "total", "change", "inputs"]) {
      if (result[field] !== expected[field]) throw new Error("The signer result differs from the quote. Review a new payment.");
    }
    if (result.selected.map(outpoint).some(id => !selected.has(id)) || result.selected.length !== selected.size ||
        typeof result.psbt !== "string" || !result.psbt.startsWith("cHNidP")) {
      throw new Error("The signer result differs from the reviewed inputs.");
    }

    const bundle = offline ? signingRequest(request, coins, selected, result.psbt) : undefined;
    if (op !== "exportPsbt" && (typeof result.hex !== "string" || !/^[a-f0-9]{64}$/.test(result.txid)))
      throw new Error("The signer did not return a valid transaction.");
    if (expected.change > 0 && !plan.changeReserved) {
      if (cursor(wallet, 1) !== expectedCursor)
        throw new Error("The change address advanced. Quote the payment again.");
      cursor(wallet, 1, request.changeIndex + 1);
      plan.changeReserved = true;
    }

    if (op === "exportPsbt") return bundle ?? result.psbt;
    wallet.plan = undefined;
    const scripts = result.prevoutScripts ? { prevoutScripts: result.prevoutScripts } : {};
    const compact = bounded ? { stateful: true, vsize: result.vsize } : {};
    wallet.signed = { result: { hex: result.hex, txid: result.txid, psbt: result.psbt, ...scripts, ...compact }, selected };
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
