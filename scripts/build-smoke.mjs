import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const { chromium } = await import(process.env.WALLET_PLAYWRIGHT_MODULE
    ? pathToFileURL(resolve(process.env.WALLET_PLAYWRIGHT_MODULE)).href
    : "playwright");
const root = resolve(process.argv[2] ?? "dist");
const prefix = "/shrincsnet-wallet/";
const contentTypes = {
    ".wasm": "application/wasm",
    ".js": "application/javascript",
    ".mjs": "application/javascript",
    ".json": "application/json"
};

const server = createServer(async (request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    if (pathname === prefix + "smoke.html") {
        response.writeHead(200, {
            "content-type": "text/html",
            "content-security-policy": "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'"
        });
        response.end("<!doctype html><title>Wallet browser smoke</title>");
        return;
    }
    const file = resolve(root, pathname.slice(prefix.length));
    if (pathname.startsWith(prefix) && file.startsWith(root + sep)) {
        try {
            const bytes = await readFile(file);
            response.writeHead(200, { "content-type": contentTypes[extname(file)] ?? "application/octet-stream" });
            response.end(bytes);
            return;
        } catch {
            // Fall through to the missing-file response.
        }
    }
    response.writeHead(404);
    response.end();
});

const { words, outputs } = JSON.parse(await readFile(new URL("../tests/Signer/recovery.json", import.meta.url), "utf8"));

function witnessProgram(address) {
    const alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    let bits = 0;
    let value = 0;
    const bytes = [];
    for (const letter of address.slice(4, -6)) {
        value = (value << 5) | alphabet.indexOf(letter);
        bits += 5;
        if (bits >= 8) {
            bits -= 8;
            bytes.push((value >>> bits) & 255);
        }
    }
    assert.equal(bytes.length, 32);
    return Buffer.from(bytes);
}

function fundingTransaction(outputs) {
    const value = 100_000;
    const amount = Buffer.alloc(8);
    amount.writeBigUInt64LE(BigInt(value));
    const input = Buffer.from("0200000001" + "dd".repeat(32) + "0000000000ffffffff", "hex");
    const outputBytes = outputs.map(({ address }) => Buffer.concat([
        amount, Buffer.from("225220", "hex"), witnessProgram(address)
    ]));
    const raw = Buffer.concat([input, Buffer.from([outputs.length]), ...outputBytes, Buffer.alloc(4)]);
    const hash = data => createHash("sha256").update(data).digest();
    const txid = hash(hash(raw)).reverse().toString("hex");
    return outputs.map(({ branch, index }, vout) => ({
        txid, vout, value, branch, index, raw: raw.toString("hex")
    }));
}

await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser;
const deadline = setTimeout(() => browser?.close(), 150_000);
try {
    browser = await chromium.launch({ executablePath: process.env.WALLET_CHROMIUM_PATH });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${server.address().port}${prefix}smoke.html`);
    async function invoke(request) {
        return page.evaluate(async request => {
            const { invoke: engine } = await import("./engine.js");
            return engine(request);
        }, request);
    }
    const selfTest = await invoke({ op: "selfTest" });
    assert.ok(selfTest.checks.includes("SHRINCS"));

    for (const profile of ["v1", "v2", "v3", "v4", "v8"])
        await assert.rejects(invoke({ op: "restore", words, profile }), /restarted Hashstone/);
    const restore = await invoke({ op: "restore", words });
    assert.match(restore.id, /^[0-9a-f]{32}$/);
    assert.equal(restore.profile, "hashstone");
    const receive = outputs[0].address;
    for (const { branch, index, address, root, scripts } of outputs) {
        const batch = await invoke({ op: "addresses", branch, start: index, count: 1 });
        assert.deepEqual(batch.addresses, [address]);
        assert.equal(Buffer.from(batch.cache, "base64").length, 228 + 32);
        const tree = await invoke({ op: "tree", branch, index });
        assert.equal(tree.address, address);
        assert.equal(tree.scriptPubKey, "5220" + root);
        assert.deepEqual(tree.leaves.map(leaf => leaf.script), Object.values(scripts));
        for (const leaf of tree.leaves) {
            assert.equal(leaf.version, 0xc2);
            assert.equal(leaf.opcodes.at(-1).name, "OP_CHECKSIG");
            assert.match(leaf.control, /^c3[0-9a-f]{128}$/);
        }
    }
    const validQr = await page.evaluate(async address => {
        const { qrSvg } = await import("./qr.js");
        return qrSvg(address).querySelector("path")?.getAttribute("d").startsWith("M");
    }, receive);
    assert.equal(validQr, true);
    const addresses = outputs.map(({ branch, index }) => ({ branch, index }));
    const { descriptors } = await invoke({ op: "watch", addresses });
    assert.equal(new Set(descriptors.map(item => item.descriptor)).size, 4);
    for (const { descriptor } of descriptors) {
        assert.match(descriptor, /^mr\(.+#[a-z0-9]{8}$/);
        assert.equal(descriptor.match(/hidden\([0-9a-f]{64}\)/g).length, 4);
        assert.doesNotMatch(descriptor, /raw\(|pk\(/);
    }
    const coins = fundingTransaction([outputs[0], outputs[2]]);
    for (const [mode, sizes, signers] of [
        ["schnorr", [64, 34, 65], ["Schnorr"]],
        ["p521", [132, 68, 65], ["P-521"]],
        ["shrincs", [5777, 50, 65], ["SHRINCS"]],
        ["schnorr-p521-shrincs", [5777, 132, 64, 152, 65], ["SHRINCS", "P-521", "Schnorr"]]
    ]) {
        const payment = { address: outputs[1].address, amount: 150_000, rate: 2, mode, changeIndex: 1, coins };
        const quote = await invoke({ op: "quote", ...payment });
        const unsigned = await invoke({ op: "exportPsbt", ...payment });
        assert.match(unsigned.psbt, /^cHNidP/);
        assert.equal(unsigned.hex, undefined);
        await assert.rejects(invoke({ op: "importPsbt", ...payment, psbt: unsigned.psbt }), /needs (a|every) signature/i);
        const signed = await invoke({ op: "sign", ...payment });
        const imported = await invoke({ op: "importPsbt", ...payment, psbt: signed.psbt });
        assert.equal(imported.hex, signed.hex);
        const transaction = await invoke({ op: "inspect", hex: signed.hex, prevoutScripts: signed.prevoutScripts });
        assert.equal(transaction.vsize, signed.vsize);
        assert.equal(transaction.inputDetails.length, signed.inputs);
        assert.equal(transaction.outputs[1].address, outputs[3].address);
        for (const input of transaction.inputDetails) {
            assert.equal(input.path, "p2mr-script");
            assert.deepEqual(input.witness.map(item => item.length / 2), sizes);
            assert.deepEqual(input.witnessRoles, [...signers.map(name => name + " signature"), "Tapscript", "Control block"]);
        }
        await assert.rejects(invoke({ op: "importPsbt", ...payment, amount: 150_001, psbt: signed.psbt }), /differs/i);
        assert.equal(signed.inputs, 2);
        assert.equal(signed.fee, quote.fee);
        assert.equal(signed.vsize, quote.vsize);
        assert.equal(signed.fee, signed.vsize * payment.rate);
        assert.match(signed.hex, /^[0-9a-f]+$/);
        assert.match(signed.txid, /^[0-9a-f]{64}$/);
        assert.ok(mode.includes("shrincs") ? signed.vsize > 2500 : signed.vsize < 500);
        console.log(`Chromium WASM ${mode} passed with ${signed.inputs} inputs, ${signed.vsize} vB and ${signed.fee} sats.`);
    }
    const invalid = coins.map(coin => ({ ...coin, value: coin.value + 1 }));
    const payment = { op: "sign", address: outputs[1].address, amount: 150_000, rate: 2,
        mode: "schnorr", changeIndex: 1, coins };
    await assert.rejects(invoke({ ...payment, coins: invalid }), /funding output/i);
    await assert.rejects(invoke({ ...payment, changePolicy: "v8" }), /restarted Hashstone/);
    await assert.rejects(invoke({ ...payment, mode: "hybrid" }), /Choose Schnorr/);
    await invoke({ op: "lock" });
    await assert.rejects(invoke({ op: "addresses", branch: 0, start: 0, count: 1 }), /unlock/i);
    assert.equal((await invoke({ op: "restore", words })).id, restore.id);
    console.log("Chromium WASM recovery, descriptors and four two-input Hashstone paths passed.");
} finally {
    clearTimeout(deadline);
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
}
