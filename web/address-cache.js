const prefix = "shrincsnet-wallet/address-cache/";
const encoder = new TextEncoder();
const salts = Object.freeze({
  v2: encoder.encode("Canopy v2 address cache"),
  v3: encoder.encode("Canopy v3 address cache"),
  v4: encoder.encode("Canopy v4 address cache"),
  "v4-v5": encoder.encode("Canopy v5 No-secp address cache"),
  "v4-v6": encoder.encode("Canopy v6 dual-hybrid address cache"),
  "v4-v7": encoder.encode("Canopy v7 No-NIST address cache")
});
const entrySizes = Object.freeze({ v2: 48, v3: 48, v4: 48 + 66, "v4-v5": 48 + 66, "v4-v6": 48 + 66, "v4-v7": 48 });
const ivSize = 12;
const gcmTagSize = 16;
const maxAddresses = 500;

function scope(recordId, profile) {
  return prefix + profile + "/" + encodeURIComponent(recordId) + "/";
}

function decode(text, expectedSize) {
  if (typeof text !== "string" || text.length !== Math.ceil(expectedSize / 3) * 4) return;
  const bytes = Uint8Array.from(atob(text), character => character.charCodeAt(0));
  if (bytes.length === expectedSize) return bytes;
}

function encode(bytes) {
  return btoa(String.fromCharCode(...bytes));
}

async function deriveKey(words, walletId, salt) {
  const normalized = words.normalize("NFKD").trim().toLowerCase().replace(/\s+/g, " ");
  const bytes = encoder.encode(normalized);
  try {
    const material = await crypto.subtle.importKey("raw", bytes, "HKDF", false, ["deriveKey"]);
    return await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: encoder.encode(walletId) }, material,
      { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  } finally {
    bytes.fill(0);
  }
}

export function createAddressCache(words, walletId, recordId, profile) {
  if (!Object.hasOwn(salts, profile)) throw new Error("Unsupported address cache profile.");
  const namespace = scope(recordId, profile);
  let key = deriveKey(words, walletId, salts[profile]).catch(() => undefined);
  const entry = (branch, start, count) => {
    if ((branch !== 0 && branch !== 1) || !Number.isSafeInteger(start) || start < 0 ||
        !Number.isSafeInteger(count) || count < 1 || start + count > maxAddresses) return;
    const name = namespace + branch + "/" + start;
    const additionalData = encoder.encode(name + "/" + count + "/" + walletId);
    return { name, additionalData, size: count * entrySizes[profile] + 32 };
  };
  return {
    async read(branch, start, count) {
      try {
        const item = entry(branch, start, count);
        if (!key || !item) return;
        const data = decode(localStorage.getItem(item.name), ivSize + item.size + gcmTagSize);
        if (!data) return;
        const material = await key;
        if (!material || !key) return;
        const plaintext = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: data.subarray(0, ivSize), additionalData: item.additionalData },
          material, data.subarray(ivSize));
        if (key) return encode(new Uint8Array(plaintext));
      } catch {
        // The signer can derive a fresh batch whenever cache data is unavailable.
      }
    },
    async write(branch, start, count, cache) {
      try {
        const item = entry(branch, start, count);
        if (!key || !item) return;
        const plaintext = decode(cache, item.size);
        if (!plaintext) return;
        const material = await key;
        if (!material || !key) return;
        const iv = crypto.getRandomValues(new Uint8Array(ivSize));
        const ciphertext = await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: item.additionalData }, material, plaintext);
        const data = new Uint8Array(ivSize + ciphertext.byteLength);
        data.set(iv);
        data.set(new Uint8Array(ciphertext), ivSize);
        if (key) localStorage.setItem(item.name, encode(data));
      } catch {
        // Persistence is optional, including when browser storage is full or disabled.
      }
    },
    close() {
      key = undefined;
    }
  };
}

export function clearAddressCache(recordId) {
  if (!recordId) return;
  try {
    const namespaces = Object.keys(salts).map(profile => scope(recordId, profile));
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const name = localStorage.key(i);
      if (namespaces.some(namespace => name?.startsWith(namespace))) localStorage.removeItem(name);
    }
  } catch {
    // Retired vault IDs are never reused for saved address batches.
  }
}
