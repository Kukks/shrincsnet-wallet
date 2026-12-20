import { connectElectrum } from "./electrum.js";

export const API = "https://mempool.shrincsnet.com/api";
export const GENESIS = "00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6";
export const HASHCOVER_HEIGHT = 1850;
export const HASHCOVER_BLOCK = "0000017290092a4e4828d1831cbe749c56fb938e8c1fb87e784825f31a91bf3f";

const COIN_LIMIT = 2_100_000_000_000_000;
const HEX64 = /^[a-f0-9]{64}$/;
const RAW_HEX = /^[a-f0-9]+$/;
const ALPHABET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const BECH32M = 0x2bc830a3;
const POLY = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];

let lastStatus;
let validUntil = 0;
let checking;
let tripwireUnavailable = false;
const addressBurst = 18;
let addressBudget = addressBurst;
let lastAddressRequest = Date.now();

function invalid(what) {
  throw new Error("Invalid " + what + " from the SHRINCSnet explorer.");
}

function hash(value) {
  if (typeof value !== "string" || !HEX64.test(value)) invalid("block hash or transaction ID");
  return value;
}

function integer(value, field, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) invalid(field);
  return value;
}

function bool(value, field) {
  if (typeof value !== "boolean") invalid(field);
  return value;
}

function list(value, field, max = 10_000) {
  if (!Array.isArray(value) || value.length > max) invalid(field);
  return value;
}

function addressProgram(address) {
  if (typeof address !== "string" || !/^tb1z[023456789acdefghjklmnpqrstuvwxyz]{58}$/.test(address)) {
    throw new Error("Enter a lowercase SHRINCSnet P2MR address.");
  }
  const words = Array.from(address.slice(3), char => ALPHABET.indexOf(char));
  let sum = 1;
  for (const word of [3, 3, 0, 20, 2, ...words]) {
    const top = sum >>> 25;
    sum = ((sum & 0x1ffffff) << 5) ^ word;
    for (let bit = 0; bit < POLY.length; bit++) {
      if ((top >>> bit) & 1) sum ^= POLY[bit];
    }
  }
  if (sum !== BECH32M || (words.at(-7) & 15) !== 0) throw new Error("Invalid P2MR address checksum or padding.");
  let program = "";
  let acc = 0;
  let bits = 0;
  for (const word of words.slice(1, -6)) {
    acc = ((acc << 5) | word) & 4095;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      program += ((acc >>> bits) & 255).toString(16).padStart(2, "0");
    }
  }
  return "5220" + program;
}

function checkTransactionHex(hex, limit = 800_000) {
  if (typeof hex !== "string" || hex.length < 20 || hex.length > limit || hex.length % 2 !== 0 || !RAW_HEX.test(hex)) {
    throw new Error("Expected a complete lowercase hexadecimal transaction.");
  }
  return hex;
}

async function request(path, { method = "GET", body, json = false, signal } = {}) {
  const timeout = AbortSignal.timeout(12_000);
  let response;
  try {
    response = await fetch(API + path, {
      method, body, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: body === undefined ? undefined : { "Content-Type": "text/plain" },
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store"
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error(timeout.aborted ? "SHRINCSnet request timed out." : "Could not reach the SHRINCSnet explorer.");
  }
  if (response.status === 429) throw new Error("SHRINCSnet is rate limiting this connection. Retry in a few seconds.");
  if (!response.ok) {
    const error = new Error(method === "POST"
      ? "The explorer did not accept the transaction (HTTP " + response.status + "). Check the transaction ID before retrying."
      : "SHRINCSnet explorer returned HTTP " + response.status + ".");
    error.status = response.status;
    throw error;
  }
  try {
    return json ? await response.json() : (await response.text()).trim();
  } catch {
    invalid("response");
  }
}

async function optionalTripwire() {
  if (tripwireUnavailable) return null;
  try {
    return await request("/v1/p2mr/tripwire", { json: true });
  } catch (error) {
    if (error?.status === 404 || error?.status === 410) tripwireUnavailable = true;
    return null;
  }
}

async function inspectNetwork() {
  const [genesis, activation, tip, tripwire] = await Promise.all([
    request("/block-height/0"),
    request("/block-height/" + HASHCOVER_HEIGHT),
    request("/blocks/tip/hash").then(hash),
    optionalTripwire()
  ]);
  if (genesis !== GENESIS || activation !== HASHCOVER_BLOCK) {
    throw new Error("Explorer did not match the pinned SHRINCSnet chain.");
  }
  const block = await request("/block/" + tip, { json: true });
  const height = integer(block?.height, "tip height");
  if (block?.id !== tip || height < HASHCOVER_HEIGHT) {
    throw new Error("Could not verify an active Hashcover tip on SHRINCSnet.");
  }
  if (tripwire !== null && (tripwire?.supported !== true || tripwire?.active !== true))
    invalid("tripwire deployment");
  return Object.freeze({ height, tip, hashcoverActive: true, tripwire: tripwire === null ? null : Object.freeze({
    supported: true, active: true, tripped: bool(tripwire.tripped, "tripwire status")
  }) });
}

export function networkStatus({ fresh = false } = {}) {
  if (checking) return checking;
  if (!fresh && Date.now() < validUntil) return Promise.resolve(lastStatus);
  validUntil = 0;
  checking = inspectNetwork().then(status => {
    lastStatus = status;
    validUntil = Date.now() + 30_000;
    return status;
  }).finally(() => { checking = undefined; });
  return checking;
}

async function addressRequest(address, suffix, signal) {
  addressProgram(address);
  await networkStatus();
  for (;;) {
    signal?.throwIfAborted();
    const now = Date.now();
    addressBudget = Math.min(addressBurst, addressBudget + (now - lastAddressRequest) / 550);
    lastAddressRequest = now;
    if (addressBudget >= 1) {
      addressBudget--;
      break;
    }
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", cancel);
        resolve();
      }, Math.ceil((1 - addressBudget) * 550));
      const cancel = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }
  return request("/address/" + address + suffix, { json: true, signal });
}

function stats(data) {
  const funded = integer(data?.funded_txo_sum, "funded value");
  const spent = integer(data?.spent_txo_sum, "spent value");
  return { balance: funded - spent, used: integer(data?.tx_count, "address transaction count") > 0 };
}

export async function getAddress(address, signal) {
  const data = await addressRequest(address, "", signal);
  if (data?.address !== address) invalid("address summary");
  const confirmed = stats(data.chain_stats);
  const pending = stats(data.mempool_stats);
  const balance = integer(confirmed.balance + pending.balance, "address balance", 0, COIN_LIMIT);
  return { balance, confirmed: confirmed.balance, pending: pending.balance, used: confirmed.used || pending.used };
}

export async function getUtxos(address, signal) {
  const items = list(await addressRequest(address, "/utxo", signal), "unspent outputs");
  const seen = new Set();
  return items.map(item => {
    const txid = hash(item?.txid);
    const vout = integer(item?.vout, "output index", 0, 0xffffffff);
    const key = txid + ":" + vout;
    if (seen.has(key)) invalid("duplicate unspent output");
    seen.add(key);
    return {
      txid, vout, address, value: integer(item?.value, "output value", 0, COIN_LIMIT),
      confirmed: bool(item?.status?.confirmed, "confirmation status")
    };
  });
}

export async function getHistory(address, signal) {
  const script = addressProgram(address);
  const items = list(await addressRequest(address, "/txs", signal), "address history");
  function value(output) {
    return output?.scriptpubkey === script ? integer(output.value, "history value", 0, COIN_LIMIT) : 0;
  }
  return items.map(tx => {
    const incoming = list(tx?.vout, "transaction outputs").reduce((sum, output) => sum + value(output), 0);
    const outgoing = list(tx?.vin, "transaction inputs").reduce((sum, input) => sum + value(input?.prevout), 0);
    const confirmed = bool(tx?.status?.confirmed, "confirmation status");
    return { txid: hash(tx?.txid), confirmed, time: confirmed ? integer(tx.status.block_time, "block time") : null,
      delta: integer(incoming - outgoing, "history balance change", -COIN_LIMIT, COIN_LIMIT) };
  });
}

export async function scanAddress(address, { signal } = {}) {
  const summary = await getAddress(address, signal);
  if (!summary.used) return { ...summary, utxos: [], history: [] };
  const [utxos, receivedHistory] = await Promise.all([getUtxos(address, signal), getHistory(address, signal)]);
  const details = new Map(utxos.map(utxo => [utxo.txid, utxo.confirmed]));
  const history = receivedHistory.map(row => details.has(row.txid) && details.get(row.txid) !== row.confirmed
    ? { ...row, confirmed: details.get(row.txid), time: null } : row);
  const balance = sumUtxos(utxos);
  const pending = history.reduce((sum, row) => sum + (row.confirmed ? 0 : row.delta), 0);
  if (utxos.some(utxo => !utxo.confirmed && !history.some(row => row.txid === utxo.txid))) {
    throw new Error("SHRINCSnet is still indexing a mempool transaction. Retrying shortly.");
  }
  return { used: true, balance, confirmed: integer(balance - pending, "confirmed balance", 0, COIN_LIMIT),
    pending: integer(pending, "pending balance", -COIN_LIMIT, COIN_LIMIT), utxos, history };
}

function sumUtxos(utxos) {
  return integer(utxos.reduce((sum, coin) => sum + coin.value, 0), "unspent balance", 0, COIN_LIMIT);
}

const scriptMethod = "blockchain.scripthash.";
const headerMethod = "blockchain.headers.subscribe";
const emptyAddress = Object.freeze({ used: false, balance: 0, confirmed: 0, pending: 0,
  utxos: Object.freeze([]), history: Object.freeze([]) });

async function sha256(bytes) {
  return new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", bytes));
}

function hexBytes(hex) {
  if (typeof hex !== "string" || hex.length % 2 !== 0 || !RAW_HEX.test(hex)) invalid("hexadecimal data");
  return Uint8Array.from(hex.match(/../g), byte => parseInt(byte, 16));
}

function hexString(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function addressStatus(status) {
  return status === null ? null : hash(status);
}

async function headerHash(header) {
  if (typeof header !== "string" || header.length !== 160) invalid("Electrum block header");
  return hexString((await sha256(await sha256(hexBytes(header)))).reverse());
}

export async function openWalletScanner({ signal, onChange } = {}) {
  const subscriptions = new Map();
  const revisions = new Map();
  const watched = new Map();
  const snapshots = new Map();
  let height;
  let header;
  let ready = false;
  let open = false;
  let connection = 0;
  let lastPing = 0;
  let socket;
  let connecting;
  let retryAfter = 0;

  function notify(method, params) {
    if (method === headerMethod) {
      const tip = params?.[0];
      const nextHeight = integer(tip?.height, "Electrum tip height", HASHCOVER_HEIGHT);
      if (typeof tip?.hex !== "string" || tip.hex.length !== 160 || !RAW_HEX.test(tip.hex)) invalid("Electrum tip header");
      if (tip.hex !== header) {
        height = nextHeight;
        header = tip.hex;
        if (ready) onChange?.([]);
      }
    } else if (method === scriptMethod + "subscribe") {
      const id = hash(params?.[0]);
      if (!watched.has(id)) return;
      const status = addressStatus(params?.[1]);
      if (subscriptions.get(id) !== status) {
        subscriptions.set(id, status);
        revisions.set(id, (revisions.get(id) ?? 0) + 1);
        if (ready) onChange?.([watched.get(id)]);
      }
    }
  }

  function connect() {
    if (connecting) return connecting;
    if (open || Date.now() < retryAfter) return;
    connecting = openConnection().finally(() => { connecting = undefined; });
    return connecting;
  }

  async function openConnection() {
    let candidate;
    let closed = false;
    try {
      candidate = await connectElectrum(notify, () => {
        closed = true;
        open = false;
        retryAfter = Date.now() + 30_000;
        subscriptions.clear();
        snapshots.clear();
        if (ready && !signal?.aborted) onChange?.([]);
      }, signal);
      socket = candidate;
      const [genesis, activation, tip] = await candidate.batch([
        ["blockchain.block.header", [0]], ["blockchain.block.header", [HASHCOVER_HEIGHT]],
        [headerMethod, []]
      ]);
      if (await headerHash(genesis) !== GENESIS || await headerHash(activation) !== HASHCOVER_BLOCK) {
        throw new Error("Electrum did not match the pinned SHRINCSnet chain.");
      }
      signal?.throwIfAborted();
      if (closed) return;
      notify(headerMethod, [tip]);
      open = true;
      ready = true;
      connection++;
      lastPing = Date.now();
    } catch (error) {
      candidate?.close(error);
      retryAfter = Date.now() + 30_000;
      signal?.throwIfAborted();
    }
  }

  async function electrumScan(addresses, fresh) {
    const pairs = await Promise.all(addresses.map(async address => {
      const id = hexString((await sha256(hexBytes(addressProgram(address)))).reverse());
      watched.set(id, address);
      return { id, address };
    }));
    const missing = pairs.filter(({ id }) => fresh || !subscriptions.has(id));
    const subscribeRevisions = missing.map(({ id }) => revisions.get(id));
    const initial = await socket.batch(missing.map(({ id }) => [scriptMethod + "subscribe", [id]]));
    for (let i = 0; i < missing.length; i++) {
      const { id } = missing[i];
      if (revisions.get(id) === subscribeRevisions[i]) subscriptions.set(id, addressStatus(initial[i]));
    }

    const changed = pairs.filter(({ id }) => subscriptions.get(id) !== null &&
      snapshots.get(id)?.status !== subscriptions.get(id));
    const statuses = changed.map(({ id }) => subscriptions.get(id));
    const generations = changed.map(({ id }) => revisions.get(id));
    const calls = changed.flatMap(({ id }) => [
      [scriptMethod + "get_balance", [id]], [scriptMethod + "listunspent", [id]], [scriptMethod + "get_history", [id]]
    ]);
    const results = [];
    for (let offset = 0; offset < calls.length; offset += 48) {
      results.push(...await socket.batch(calls.slice(offset, offset + 48)));
    }
    await Promise.all(changed.map(async ({ id, address }, i) => {
      const [balance, entries, activity] = results.slice(i * 3, i * 3 + 3);
      const utxos = list(entries, "Electrum UTXOs").map(output => ({
        txid: hash(output?.tx_hash), vout: integer(output?.tx_pos, "Electrum output index", 0, 0xffffffff),
        value: integer(output?.value, "Electrum output value", 0, COIN_LIMIT),
        confirmed: integer(output?.height, "Electrum output height") > 0, address
      }));
      const confirmed = integer(balance?.confirmed, "Electrum confirmed balance", 0, COIN_LIMIT);
      const pending = integer(balance?.unconfirmed, "Electrum mempool balance", -COIN_LIMIT, COIN_LIMIT);
      if (sumUtxos(utxos) !== confirmed + pending || new Set(utxos.map(coin => coin.txid + ":" + coin.vout)).size !== utxos.length)
        throw new Error("SHRINCSnet updated during the scan.");
      const history = list(activity, "Electrum history").map(item => ({
        txid: hash(item?.tx_hash), height: integer(item?.height, "Electrum transaction height", -1)
      }));
      const byTxid = new Map(history.map(item => [item.txid, item.height]));
      if (byTxid.size !== history.length || utxos.some(coin => !byTxid.has(coin.txid) ||
          coin.confirmed !== (byTxid.get(coin.txid) > 0)) ||
          (pending !== 0 && history.every(item => item.height > 0))) {
        throw new Error("SHRINCSnet updated during the scan.");
      }
      const status = history.length ? hexString(await sha256(new TextEncoder().encode(
        history.map(row => row.txid + ":" + row.height + ":").join("")))) : null;
      if (status !== statuses[i] || revisions.get(id) !== generations[i]) {
        throw new Error("SHRINCSnet updated during the scan.");
      }
      const previousHistory = snapshots.get(id)?.row.history ?? [];
      const enriched = await enrichHistory(address, history, previousHistory, signal);
      if (revisions.get(id) !== generations[i]) throw new Error("SHRINCSnet updated during the scan.");
      snapshots.set(id, { status, row: { used: history.length > 0, balance: confirmed + pending,
        confirmed, pending, utxos, history: enriched } });
    }));
    return pairs.map(({ id }) => subscriptions.get(id) === null ? emptyAddress : snapshots.get(id)?.row);
  }

  await connect();
  return {
    get live() { return open; },
    get height() { return height; },
    get connection() { return connection; },
    close() { socket?.close(); },
    async refresh() {
      await connect();
      if (open && Date.now() - lastPing >= 25_000) {
        try {
          await socket.batch([["server.ping", []]]);
          lastPing = Date.now();
        } catch {
          signal?.throwIfAborted();
        }
      }
    },
    async scan(addresses, { fresh = false } = {}) {
      signal?.throwIfAborted();
      await connect();
      if (open) {
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const rows = await electrumScan(addresses, fresh || attempt > 0);
            if (rows.every(Boolean)) return rows;
          } catch {
            signal?.throwIfAborted();
            if (!open) break;
          }
        }
        if (open) socket.close(new Error("SHRINCSnet Electrum snapshot could not be reconciled."));
      }
      const batch = new AbortController();
      const batchSignal = signal ? AbortSignal.any([signal, batch.signal]) : batch.signal;
      try {
        return await Promise.all(addresses.map(address => scanAddress(address, { signal: batchSignal })));
      } catch (error) {
        batch.abort(error);
        throw error;
      }
    }
  };
}

async function enrichHistory(address, history, previous, signal) {
  const last = history.slice(-25);
  const cached = new Map(previous.map(row => [row.txid, row]));
  if (last.some(row => !cached.has(row.txid) || (row.height > 0 && !cached.get(row.txid).time))) {
    try {
      for (const row of await getHistory(address, signal)) cached.set(row.txid, row);
    } catch (error) {
      signal?.throwIfAborted();
    }
  }
  const script = addressProgram(address);
  await Promise.all(last
    .filter(row => !cached.has(row.txid))
    .slice(-5)
    .map(async ({ txid }) => {
      try {
        const tx = await getTransaction(txid, signal);
        const incoming = tx.outputs.reduce((sum, output) => sum + (output.script === script ? output.value : 0), 0);
        const outgoing = tx.inputs.reduce((sum, input) => sum + (input.prevout?.script === script ? input.prevout.value : 0), 0);
        cached.set(txid, { delta: incoming - outgoing, time: tx.time });
      } catch {
        signal?.throwIfAborted();
      }
    }));
  return last.map(({ txid, height }) => ({
    txid, confirmed: height > 0, time: height > 0 ? cached.get(txid)?.time ?? null : null,
    delta: cached.get(txid)?.delta ?? null
  }));
}

export async function getRawTx(txid) {
  const id = hash(txid);
  await networkStatus();
  return checkTransactionHex(await request("/tx/" + id + "/hex"), 8_000_000);
}

export async function getTransaction(txid, signal) {
  const id = hash(txid);
  await networkStatus();
  const data = await request("/tx/" + id, { json: true, signal });
  if (data?.txid !== id) invalid("transaction");
  function bytes(value, name) {
    if (typeof value !== "string" || value.length > 8_000_000 ||
        (value.length > 0 && (value.length % 2 !== 0 || !RAW_HEX.test(value)))) invalid(name);
    return value;
  }
  function output(row) {
    return { script: bytes(row?.scriptpubkey, "output script"), value: integer(row?.value, "output value", 0, COIN_LIMIT),
      address: typeof row?.scriptpubkey_address === "string" ? row.scriptpubkey_address : null };
  }
  const confirmed = bool(data?.status?.confirmed, "transaction confirmation status");
  return {
    txid: id, confirmed, time: confirmed ? integer(data.status.block_time, "block time") : null,
    weight: integer(data.weight, "transaction weight", 1, 4_000_000),
    fee: integer(data.fee, "transaction fee", 0, COIN_LIMIT),
    inputs: list(data.vin, "transaction inputs").map(input => ({
      txid: hash(input?.txid), vout: integer(input?.vout, "input output index", 0, 0xffffffff),
      script: bytes(input?.scriptsig ?? "", "input script"), prevout: input?.prevout ? output(input.prevout) : null,
      witness: list(input?.witness ?? [], "witness stack").map(item => bytes(item, "witness item"))
    })),
    outputs: list(data.vout, "transaction outputs").map(output)
  };
}

export async function getFees() {
  await networkStatus();
  const data = await request("/v1/fees/recommended", { json: true });
  return Object.fromEntries(["fastestFee", "halfHourFee", "hourFee", "minimumFee"].map(key => {
    const value = data?.[key];
    if (!Number.isFinite(value) || value < 0 || value > 100_000) invalid("fee estimate");
    return [key, value];
  }));
}

export async function broadcast(hex, expectedTxid, beforePost) {
  const id = hash(expectedTxid);
  const raw = checkTransactionHex(hex);
  await networkStatus({ fresh: true });
  beforePost?.();
  const actual = hash(await request("/tx", { method: "POST", body: raw }));
  if (actual !== id) throw new Error("Unexpected transaction ID from the explorer. Check chain status before retrying.");
  return actual;
}

export const explorerTx = txid => "https://mempool.shrincsnet.com/tx/" + hash(txid);
export function faucetUrl(address) {
  addressProgram(address);
  return "https://faucet.shrincsnet.com/?address=" + address;
}
