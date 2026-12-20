const prefix = "shrincsnet-wallet/snapshot-cache/v1/";
const profiles = ["v1", "v2", "v3", "v4"];
const policies = ["v1", "v2", "v3", "v4", "v5", "v6", "v7"];
const phases = ["used", "issued", "receive", "change", "lookahead"];
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const salt = encoder.encode("Canopy dashboard snapshot v1");
const ivSize = 12;
const tagSize = 16;
const maxBytes = 512 * 1024;
const openCaches = new Map();
const walletId = /^[a-f0-9]{32}$/;
const txid = /^[a-f0-9]{64}$/;
const address = /^tb1z[023456789acdefghjklmnpqrstuvwxyz]{58}$/;

function scope(recordId) {
  if (typeof recordId !== "string" || !recordId.length || recordId.length > 128) return;
  try {
    return prefix + encodeURIComponent(recordId) + "/";
  } catch {}
}

function base64(bytes) {
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
  }
  return btoa(chunks.join(""));
}

function decryptable(value) {
  if (typeof value !== "string" || value.length > Math.ceil((maxBytes + ivSize + tagSize) / 3) * 4) return;
  const bytes = Uint8Array.from(atob(value), character => character.charCodeAt(0));
  if (bytes.length > ivSize + tagSize && bytes.length <= maxBytes + ivSize + tagSize) return bytes;
}

async function deriveKey(words, data) {
  const normalized = words.normalize("NFKD").trim().toLowerCase().replace(/\s+/g, " ");
  if (!normalized.length) return;
  const bytes = encoder.encode(normalized);
  try {
    const material = await crypto.subtle.importKey("raw", bytes, "HKDF", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: data }, material,
      { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  } finally {
    bytes.fill(0);
  }
}

function field(value, valid) {
  if (!valid) throw new TypeError("Invalid cached snapshot field.");
  return value;
}

function matching(value, pattern) {
  return field(value, typeof value === "string" && pattern.test(value));
}

function integer(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return field(value, Number.isSafeInteger(value) && value >= min && value <= max);
}

function signed(value) {
  return integer(value, Number.MIN_SAFE_INTEGER);
}

function flag(value) {
  return field(value, typeof value === "boolean");
}

function items(value, max) {
  return field(value, Array.isArray(value) && value.length <= max);
}

function output(coin) {
  return {
    txid: matching(coin.txid, txid), vout: integer(coin.vout, 0, 0xffffffff),
    value: integer(coin.value), confirmed: flag(coin.confirmed)
  };
}

function transaction(tx) {
  return {
    txid: matching(tx.txid, txid), confirmed: flag(tx.confirmed),
    time: tx.time === null ? null : integer(tx.time),
    delta: tx.delta === null ? null : signed(tx.delta)
  };
}

function position(row, fallbackPolicy) {
  return { address: matching(row.address, address), branch: integer(row.branch, 0, 1),
    index: integer(row.index, 0, 499), policy: policies.includes(row.policy) ? row.policy : fallbackPolicy };
}

function project(snapshot) {
  const fallbackPolicy = policies.includes(snapshot.policy) ? snapshot.policy
    : policies.includes(snapshot.profile) ? snapshot.profile : undefined;
  let detailBudget = 2_000;
  const watched = items(snapshot.watched, 1_000).map(row => {
    const { branch, ...location } = position(row, fallbackPolicy);
    const confirmed = integer(row.confirmed);
    const pending = signed(row.pending);
    const utxos = branch === 0 ? items(row.utxos, detailBudget) : [];
    detailBudget -= utxos.length;
    const history = branch === 0 ? items(row.history, detailBudget) : [];
    detailBudget -= history.length;
    return {
      ...location, branch, balance: integer(confirmed + pending), confirmed, pending,
      used: flag(row.used), spendable: integer(row.spendable), unconfirmed: integer(row.unconfirmed),
      phase: field(row.phase, phases.includes(row.phase)), current: flag(row.current),
      utxos: utxos.filter(coin => coin.value > 0).map(output),
      history: history.filter(tx => tx.delta > 0).map(transaction)
    };
  });
  const result = {
    id: matching(snapshot.id, walletId), height: integer(snapshot.height),
    policy: fallbackPolicy,
    address: snapshot.address === null ? null : matching(snapshot.address, address),
    receiveIndex: integer(snapshot.receiveIndex, 0, 499), changeIndex: integer(snapshot.changeIndex, 0, 499),
    balance: integer(snapshot.balance), confirmed: integer(snapshot.confirmed), pending: signed(snapshot.pending),
    spendable: integer(snapshot.spendable), mempoolSpendable: integer(snapshot.mempoolSpendable),
    reservedConfirmed: integer(snapshot.reservedConfirmed), reservedUnconfirmed: integer(snapshot.reservedUnconfirmed),
    coins: items(snapshot.coins, 500).map(coin => ({ ...output(coin), ...position(coin, fallbackPolicy) })),
    activity: items(snapshot.activity, 500).map(tx => ({ ...transaction(tx), outgoing: flag(tx.outgoing) })),
    watched
  };
  if (snapshot.cursors && typeof snapshot.cursors === "object" && !Array.isArray(snapshot.cursors)) {
    const cursors = {};
    for (const [policy, pair] of Object.entries(snapshot.cursors)) {
      if (!policies.includes(policy) || !Array.isArray(pair) || pair.length !== 2) continue;
      cursors[policy] = [integer(pair[0], 0, 499), integer(pair[1], 0, 499)];
    }
    if (Object.keys(cursors).length) result.cursors = cursors;
  }
  if (fallbackPolicy) result.policy = fallbackPolicy;
  return result;
}

function retire(name) {
  const owner = openCaches.get(name);
  if (owner) owner.key = undefined;
  openCaches.delete(name);
}

globalThis.addEventListener?.("storage", event => {
  if (event.newValue !== null) return;
  try {
    if (event.storageArea !== localStorage) return;
    if (event.key === null) {
      for (const name of openCaches.keys()) removeEntry(name);
    } else if (openCaches.has(event.key)) {
      const namespace = event.key.slice(0, event.key.lastIndexOf("/") + 1);
      for (const profile of profiles) removeEntry(namespace + profile);
    }
  } catch {}
});

export function createSnapshotCache(words, profile, recordId) {
  const namespace = scope(recordId);
  if (!namespace || !profiles.includes(profile)) return { async read() {}, async write() {}, close() {} };
  const name = namespace + profile;
  const additionalData = encoder.encode(name);
  retire(name);
  const owner = { key: deriveKey(words, additionalData).catch(() => undefined) };
  openCaches.set(name, owner);
  let fingerprint;
  let revision = 0;
  let lastWrite;
  return {
    async read(expectedWalletId = fingerprint) {
      try {
        const key = await owner.key;
        if (!key || !owner.key) return;
        const data = decryptable(localStorage.getItem(name));
        if (!data) return;
        const encrypted = data.subarray(ivSize);
        const plaintext = new Uint8Array(await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: data.subarray(0, ivSize), additionalData }, key, encrypted));
        try {
          if (!owner.key) return;
          const [cachedAt, snapshot] = JSON.parse(decoder.decode(plaintext));
          if ((expectedWalletId !== undefined && expectedWalletId !== snapshot.id) ||
              (fingerprint !== undefined && fingerprint !== snapshot.id)) return;
          return { ...project(snapshot), profile, cachedAt: integer(cachedAt, 1),
            cached: true, live: false, freshWallet: false };
        } finally {
          plaintext.fill(0);
        }
      } catch {}
    },
    async write(snapshot) {
      try {
        const id = snapshot?.id;
        if (!owner.key || snapshot?.cached || typeof id !== "string" || !walletId.test(id) ||
            (snapshot.profile !== undefined && snapshot.profile !== profile) ||
            (fingerprint !== undefined && fingerprint !== id)) return;
        const latest = ++revision;
        const cachedAt = Date.now();
        const key = await owner.key;
        if (!key || !owner.key || revision !== latest) return;
        const display = project(snapshot);
        if (display.id !== id) return;
        const body = JSON.stringify(display);
        const bytes = encoder.encode(body);
        const header = "[" + cachedAt + ",";
        let digest;
        try {
          if (bytes.length + header.length + 1 > maxBytes) return;
          digest = base64(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
        } finally {
          bytes.fill(0);
        }
        if (!owner.key || revision !== latest || digest === lastWrite) return;
        const iv = crypto.getRandomValues(new Uint8Array(ivSize));
        const plaintext = encoder.encode(header + body + "]");
        try {
          const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, key, plaintext);
          if (!owner.key || revision !== latest) return;
          const data = new Uint8Array(ivSize + ciphertext.byteLength);
          data.set(iv);
          data.set(new Uint8Array(ciphertext), ivSize);
          localStorage.setItem(name, base64(data));
          fingerprint = id;
          lastWrite = digest;
        } finally {
          plaintext.fill(0);
        }
      } catch {}
    },
    close() {
      if (openCaches.get(name) === owner) retire(name);
    }
  };
}

export function clearSnapshotCache(recordId) {
  const namespace = scope(recordId);
  if (!namespace) return;
  for (const profile of profiles) removeEntry(namespace + profile, true);
}

function removeEntry(name, notify = false) {
  retire(name);
  try {
    const storage = localStorage;
    if (storage.getItem(name) === null) {
      if (!notify) return;
      // Removing an absent key cannot notify a tab that's preparing its first snapshot.
      storage.setItem(name, "");
    }
    storage.removeItem(name);
  } catch {}
}
