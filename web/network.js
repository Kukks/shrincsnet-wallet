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
let nextAddressRequest = 0;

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

async function request(path, { method = "GET", body, json = false } = {}) {
  const timeout = AbortSignal.timeout(12_000);
  let response;
  try {
    response = await fetch(API + path, {
      method, body, signal: timeout,
      headers: body === undefined ? undefined : { "Content-Type": "text/plain" },
      credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store"
    });
  } catch {
    throw new Error(timeout.aborted ? "SHRINCSnet request timed out." : "Could not reach the SHRINCSnet explorer.");
  }
  if (response.status === 429) throw new Error("SHRINCSnet is rate limiting this connection. Retry in a few seconds.");
  if (!response.ok) {
    throw new Error(method === "POST"
      ? "The explorer did not accept the transaction (HTTP " + response.status + "). Check the transaction ID before retrying."
      : "SHRINCSnet explorer returned HTTP " + response.status + ".");
  }
  try {
    return json ? await response.json() : (await response.text()).trim();
  } catch {
    invalid("response");
  }
}

async function inspectNetwork() {
  const [genesis, activation, tip, tripwire] = await Promise.all([
    request("/block-height/0"),
    request("/block-height/" + HASHCOVER_HEIGHT),
    request("/blocks/tip/hash").then(hash),
    request("/v1/p2mr/tripwire", { json: true })
  ]);
  if (genesis !== GENESIS || activation !== HASHCOVER_BLOCK) {
    throw new Error("Explorer did not match the pinned SHRINCSnet chain.");
  }
  const block = await request("/block/" + tip, { json: true });
  const height = integer(block?.height, "tip height");
  if (block?.id !== tip || height < HASHCOVER_HEIGHT) {
    throw new Error("Could not verify an active Hashcover tip on SHRINCSnet.");
  }
  if (tripwire?.supported !== true || tripwire?.active !== true) invalid("tripwire deployment");
  return Object.freeze({ height, tip, hashcoverActive: true, tripwire: Object.freeze({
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

async function addressRequest(address, suffix) {
  addressProgram(address);
  await networkStatus();
  const now = Date.now();
  const start = Math.max(now, nextAddressRequest);
  nextAddressRequest = start + 510;
  if (start > now) await new Promise(resolve => setTimeout(resolve, start - now));
  return request("/address/" + address + suffix, { json: true });
}

function stats(data) {
  const funded = integer(data?.funded_txo_sum, "funded value");
  const spent = integer(data?.spent_txo_sum, "spent value");
  return { balance: funded - spent, used: integer(data?.tx_count, "address transaction count") > 0 };
}

export async function getAddress(address) {
  const data = await addressRequest(address, "");
  if (data?.address !== address) invalid("address summary");
  const confirmed = stats(data.chain_stats);
  const pending = stats(data.mempool_stats);
  const balance = integer(confirmed.balance + pending.balance, "address balance", 0, COIN_LIMIT);
  return { balance, confirmed: confirmed.balance, pending: pending.balance, used: confirmed.used || pending.used };
}

export async function getUtxos(address) {
  const items = list(await addressRequest(address, "/utxo"), "unspent outputs");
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

export async function getHistory(address) {
  const script = addressProgram(address);
  const items = list(await addressRequest(address, "/txs"), "address history");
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

export async function scanAddress(address) {
  const summary = await getAddress(address);
  if (!summary.used) return { ...summary, utxos: [], history: [] };
  const [utxos, history] = await Promise.all([getUtxos(address), getHistory(address)]);
  return { ...summary, utxos, history };
}

export async function getRawTx(txid) {
  const id = hash(txid);
  await networkStatus();
  return checkTransactionHex(await request("/tx/" + id + "/hex"), 8_000_000);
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
