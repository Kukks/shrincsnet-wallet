import { decryptWallet, encryptWallet } from "./vault.js";

const database = "canopy-792cf696";
const storeName = "vault";
const recordKey = "wallet";
const associatedData = new TextEncoder().encode("Canopy Hashstone 792cf696 demo vault");

export class DemoStorageError extends Error {
  constructor(cause) {
    super("Could not access demo wallet storage. Check that the browser allows site storage.", { cause });
  }
}

function open() {
  return new Promise((resolve, reject) => {
    let request;
    try {
      request = indexedDB.open(database, 1);
    } catch (error) {
      throw new DemoStorageError(error);
    }
    let blocked = false;
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onerror = () => reject(new DemoStorageError(request.error));
    request.onblocked = () => {
      blocked = true;
      reject(new DemoStorageError());
    };
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
}

async function transaction(mode, action) {
  const db = await open();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, mode);
      let result;
      let failure;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure ?? new DemoStorageError(tx.error));
      const read = tx.objectStore(storeName).get(recordKey);
      read.onsuccess = () => {
        try {
          result = action(tx.objectStore(storeName), read.result);
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
    });
  } catch (error) {
    if (error instanceof DOMException) throw new DemoStorageError(error);
    throw error;
  } finally {
    db.close();
  }
}

export function read() {
  return transaction("readonly", (_, record) => {
    if (record === undefined) return null;
    if (record?.version !== 1 || typeof record.id !== "string" ||
        !["demo", "password"].includes(record.mode)) throw new Error("The saved test wallet is damaged.");
    return record;
  });
}

export async function save(words) {
  const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plaintext = new TextEncoder().encode(words);
  try {
    const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: associatedData }, key, plaintext);
    const id = crypto.randomUUID();
    return await transaction("readwrite", (store, existing) => {
      if (existing !== undefined) throw new Error("This browser already has a saved test wallet. Reload to open it.");
      store.add({ version: 1, id, mode: "demo", key, iv, data }, recordKey);
      return id;
    });
  } finally {
    plaintext.fill(0);
  }
}

export async function load(record, password) {
  if (record.mode === "password") return decryptWallet(record.value, password);
  if (record.mode !== "demo") throw new Error("Unsupported saved test wallet.");
  try {
    const { key, iv, data } = record;
    if (key?.algorithm?.name !== "AES-GCM" || key.extractable || iv?.byteLength !== 12 ||
        !(data instanceof ArrayBuffer) || data.byteLength < 17 || data.byteLength > 528)
      throw new TypeError("Invalid browser vault");
    const bytes = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: associatedData }, key, data));
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } finally {
      bytes.fill(0);
    }
  } catch (error) {
    throw new Error("The saved test wallet could not be opened. Restore it with your recovery words.", { cause: error });
  }
}

export async function protect(words, password, expectedID) {
  const value = await encryptWallet(words, password);
  const id = crypto.randomUUID();
  return await transaction("readwrite", (store, existing) => {
    if (existing?.id !== expectedID || existing?.mode !== "demo")
      throw new Error("The browser wallet changed. Reload before protecting it.");
    store.put({ version: 1, id, mode: "password", value }, recordKey);
    return id;
  });
}

export function remove(expectedID) {
  return transaction("readwrite", (store, existing) => {
    if (expectedID !== undefined && existing?.id !== expectedID)
      throw new Error("The browser wallet changed. Reload before removing it.");
    store.delete(recordKey);
  });
}
