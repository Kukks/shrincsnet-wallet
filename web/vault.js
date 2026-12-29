const storageKey = "canopy/792cf696/vault";
const iterations = 600_000;
const maxWordsBytes = 512;
const encoder = new TextEncoder();
const associatedData = encoder.encode("Canopy Hashstone 792cf696 password vault");

function storage(action) {
    try {
        return action(globalThis.localStorage);
    } catch (error) {
        throw new Error("Could not access saved wallet storage. Check that the browser allows site storage.", { cause: error });
    }
}

function read() {
    return storage(local => local.getItem(storageKey));
}

function recordId(value) {
    try {
        const { salt } = JSON.parse(value);
        decode(salt, 16);
        return "password-" + salt;
    } catch {
        return undefined;
    }
}

function browserCrypto() {
    if (!globalThis.crypto?.subtle) {
        throw new Error("Encrypted wallet storage needs a secure browser context (HTTPS or localhost).");
    }
    return globalThis.crypto;
}

function encode(bytes) {
    return btoa(String.fromCharCode(...bytes));
}

function decode(value, minLength, maxLength = minLength) {
    if (typeof value !== "string" || value.length > Math.ceil(maxLength / 3) * 4) {
        throw new TypeError("Invalid vault field");
    }
    const bytes = Uint8Array.from(atob(value), character => character.charCodeAt(0));
    if (bytes.length < minLength || bytes.length > maxLength || encode(bytes) !== value) {
        throw new TypeError("Invalid vault field");
    }
    return bytes;
}

async function deriveKey(crypto, password, salt) {
    const bytes = encoder.encode(password);
    try {
        const material = await crypto.subtle.importKey("raw", bytes, "PBKDF2", false, ["deriveKey"]);
        return await crypto.subtle.deriveKey(
            { name: "PBKDF2", hash: "SHA-256", salt, iterations },
            material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]
        );
    } finally {
        bytes.fill(0);
    }
}

export function exists() {
    return read() !== null;
}

export function identity() {
    return recordId(read());
}

export async function encryptWallet(words, password) {
    if (typeof password !== "string" || Array.from(password).length < 10) {
        throw new Error("Use at least 10 characters for your vault passphrase.");
    }
    if (typeof words !== "string" || !words.trim()) {
        throw new Error("No recovery phrase to save.");
    }
    const crypto = browserCrypto();
    const bytes = encoder.encode(words);
    try {
        if (bytes.length > maxWordsBytes) throw new Error("Recovery phrase is too long to save.");
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const key = await deriveKey(crypto, password, salt);
        const encrypted = new Uint8Array(await crypto.subtle.encrypt(
            { name: "AES-GCM", iv, additionalData: associatedData }, key, bytes
        ));
        return JSON.stringify({ version: 1, salt: encode(salt), iv: encode(iv), data: encode(encrypted) });
    } finally {
        bytes.fill(0);
    }
}

export async function save(words, password) {
    if (exists()) throw new Error("A saved wallet already exists. Remove it before saving a different wallet.");
    const value = await encryptWallet(words, password);
    const write = () => {
        if (exists()) throw new Error("A saved wallet already exists. Remove it before saving a different wallet.");
        storage(local => local.setItem(storageKey, value));
    };
    if (globalThis.navigator?.locks) {
        await globalThis.navigator.locks.request(storageKey, write);
    } else {
        write();
    }
    return recordId(value);
}

export async function decryptWallet(value, password) {
    const crypto = browserCrypto();
    try {
        if (typeof password !== "string" || value.length > 1024) throw new TypeError("Invalid vault");
        const { version, salt, iv, data } = JSON.parse(value);
        if (version !== 1) throw new TypeError("Unsupported vault version");
        const nonce = decode(iv, 12);
        const ciphertext = decode(data, 17, maxWordsBytes + 16);
        const key = await deriveKey(crypto, password, decode(salt, 16));
        const plaintext = new Uint8Array(await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: nonce, additionalData: associatedData }, key, ciphertext
        ));
        try {
            return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
        } finally {
            plaintext.fill(0);
        }
    } catch {
        throw new Error("Wrong passphrase or damaged saved wallet.");
    }
}

export async function loadRecord(password) {
    const value = read();
    if (value === null) throw new Error("This browser has no saved wallet.");
    const payload = await decryptWallet(value, password);
    return { id: recordId(value), payload };
}

export async function load(password) {
    return (await loadRecord(password)).payload;
}

export function remove() {
    storage(local => local.removeItem(storageKey));
}
