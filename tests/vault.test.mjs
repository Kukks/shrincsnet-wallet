import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../web/vault.js", import.meta.url), "utf8");
const vault = await import("data:text/javascript;charset=utf-8," + encodeURIComponent(source));

const mnemonic = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const passphrase = "public fixture only";
const storage = new Map();
const localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key)
};
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });

test("round-trip, explicit removal, and fresh salt/IV", async () => {
    assert.equal(vault.exists(), false);
    await assert.rejects(vault.load(passphrase), /no saved wallet/);
    await assert.rejects(vault.save(mnemonic, "short"), /at least 10/);
    await vault.save(mnemonic, passphrase);
    assert.equal(vault.exists(), true);
    const first = [...storage.values()][0];
    assert.ok(!first.includes(mnemonic));
    assert.ok(!first.includes(passphrase));
    assert.equal(await vault.load(passphrase), mnemonic);
    await assert.rejects(vault.save("replacement", passphrase), /already exists/);
    assert.equal([...storage.values()][0], first);
    vault.remove();
    assert.equal(vault.exists(), false);
    await vault.save(mnemonic, passphrase);
    const second = [...storage.values()][0];
    assert.notEqual(JSON.parse(first).salt, JSON.parse(second).salt);
    assert.notEqual(JSON.parse(first).iv, JSON.parse(second).iv);
    vault.remove();
});

test("wrong passphrase and tampered vault fail closed", async () => {
    await vault.save(mnemonic, passphrase);
    const [[name, value]] = storage.entries();
    await assert.rejects(vault.load("invalid passphrase"), /Wrong passphrase or damaged/);
    const payload = JSON.parse(value);
    payload.data = (payload.data[0] === "A" ? "B" : "A") + payload.data.slice(1);
    storage.set(name, JSON.stringify(payload));
    await assert.rejects(vault.load(passphrase), /Wrong passphrase or damaged/);
    payload.version = 2;
    storage.set(name, JSON.stringify(payload));
    await assert.rejects(vault.load(passphrase), /Wrong passphrase or damaged/);
    storage.set(name, "{");
    await assert.rejects(vault.load(passphrase), /Wrong passphrase or damaged/);
    vault.remove();
});

test("concurrent saves cannot silently replace the first wallet", async () => {
    let tail = Promise.resolve();
    const locks = {
        request: (_name, callback) => {
            const result = tail.then(callback);
            tail = result.catch(() => {});
            return result;
        }
    };
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks } });
    try {
        const results = await Promise.allSettled([
            vault.save(mnemonic, passphrase), vault.save("replacement", passphrase)
        ]);
        assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
        assert.equal(results.filter(result => result.status === "rejected").length, 1);
        const expected = results[0].status === "fulfilled" ? mnemonic : "replacement";
        assert.equal(await vault.load(passphrase), expected);
        vault.remove();
    } finally {
        delete globalThis.navigator;
    }
});

test("blocked site storage produces actionable errors", async () => {
    Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get() { throw new Error("blocked"); }
    });
    try {
        assert.throws(vault.exists, /browser allows site storage/);
        assert.throws(vault.remove, /browser allows site storage/);
        await assert.rejects(vault.save(mnemonic, passphrase), /browser allows site storage/);
        await assert.rejects(vault.load(passphrase), /browser allows site storage/);
    } finally {
        Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorage });
    }
});
