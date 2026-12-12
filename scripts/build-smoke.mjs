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

const words = "abandon ".repeat(11) + "about";
const expectedId = "3fee447ea6b659223962deecfa78389e";
const expectedAddress = "tb1zfq503eduzpnuzw3d4sqj8wagfaxq22hju9gxlssp6za4ej7z7q7qupy0yc";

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

function fundingTransaction(addresses) {
    const value = 100_000;
    const amount = Buffer.alloc(8);
    amount.writeBigUInt64LE(BigInt(value));
    const input = Buffer.from("0200000001" + "dd".repeat(32) + "0000000000ffffffff02", "hex");
    const outputs = addresses.map(address => Buffer.concat([
        amount, Buffer.from("225220", "hex"), witnessProgram(address)
    ]));
    const raw = Buffer.concat([input, ...outputs, Buffer.alloc(4)]);
    const hash = data => createHash("sha256").update(data).digest();
    const txid = hash(hash(raw)).reverse().toString("hex");
    return addresses.map((_, vout) => ({ txid, vout, value, branch: vout, index: 10, raw: raw.toString("hex") }));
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

    const restore = await invoke({ op: "restore", words });
    assert.equal(restore.id, expectedId);
    const [receive, change] = await Promise.all([0, 1].map(async branch =>
        (await invoke({ op: "addresses", branch, start: 10, count: 1 })).addresses[0]
    ));
    assert.equal(receive, expectedAddress);
    assert.notEqual(change, receive);
    const tree = await invoke({ op: "tree", branch: 0, index: 10 });
    assert.equal(tree.address, receive);
    assert.equal(tree.scriptPubKey, "5220" + tree.root);
    assert.deepEqual(tree.leaves.map(leaf => leaf.opcodes.at(-1).name), ["OP_CHECKSIG", "OP_CHECKSHRINCS"]);
    const validQr = await page.evaluate(async address => {
        const { qrSvg } = await import("./qr.js");
        return qrSvg(address).querySelector("path")?.getAttribute("d").startsWith("M");
    }, receive);
    assert.equal(validQr, true);
    const descriptors = await invoke({ op: "watch" });
    assert.match(descriptors.receiveDescriptor, /^mr\(.+#[a-z0-9]{8}$/);
    assert.match(descriptors.changeDescriptor, /^mr\(.+#[a-z0-9]{8}$/);
    assert.notEqual(descriptors.receiveDescriptor, descriptors.changeDescriptor);

    const coins = fundingTransaction([receive, change]);
    for (const mode of ["schnorr", "shrincs"]) {
        const payment = { address: expectedAddress, amount: 150_000, rate: 2, mode, changeIndex: 11, coins };
        const quote = await invoke({ op: "quote", ...payment });
        const unsigned = await invoke({ op: "exportPsbt", ...payment });
        assert.match(unsigned.psbt, /^cHNidP/);
        assert.equal(unsigned.hex, undefined);
        await assert.rejects(invoke({ op: "importPsbt", ...payment, psbt: unsigned.psbt }), /needs a signature/i);
        const signed = await invoke({ op: "sign", ...payment });
        const imported = await invoke({ op: "importPsbt", ...payment, psbt: signed.psbt });
        assert.equal(imported.hex, signed.hex);
        const transaction = await invoke({ op: "inspect", hex: signed.hex, prevoutScripts: signed.prevoutScripts });
        assert.equal(transaction.vsize, signed.vsize);
        assert.equal(transaction.inputDetails.length, signed.inputs);
        assert.ok(transaction.inputDetails.every(input => input.path === "p2mr-script" && input.witness.length === 3));
        assert.equal(transaction.inputDetails[0].witness[0].length, mode === "schnorr" ? 128 : 11554);
        await assert.rejects(invoke({ op: "importPsbt", ...payment, amount: 150_001, psbt: signed.psbt }), /differs/i);
        assert.equal(signed.inputs, 2);
        assert.equal(signed.fee, quote.fee);
        assert.equal(signed.vsize, quote.vsize);
        assert.equal(signed.fee, signed.vsize * payment.rate);
        assert.match(signed.hex, /^[0-9a-f]+$/);
        assert.match(signed.txid, /^[0-9a-f]{64}$/);
        assert.ok(mode === "schnorr" ? signed.vsize < 500 : signed.vsize > 2500);
        console.log(`Chromium WASM ${mode} passed with ${signed.inputs} inputs, ${signed.vsize} vB and ${signed.fee} sats.`);
    }
    const invalid = coins.map((coin, index) => ({ ...coin, value: coin.value + index + 1 }));
    await assert.rejects(invoke({
        op: "sign", address: expectedAddress, amount: 150_000, rate: 2,
        mode: "schnorr", changeIndex: 11, coins: invalid
    }), /funding output/i);
    await invoke({ op: "lock" });
    await assert.rejects(invoke({ op: "addresses", branch: 0, start: 10, count: 1 }), /unlock/i);
    assert.equal((await invoke({ op: "restore", words })).id, expectedId);
    console.log("Chromium WASM primitives, restore, addresses, QR, locked state, and funding verification passed.");
} finally {
    clearTimeout(deadline);
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
}
