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
const v2 = JSON.parse(await readFile(new URL("../tests/Signer/recovery-v2.json", import.meta.url), "utf8"));
const v3 = JSON.parse(await readFile(new URL("../tests/Signer/recovery-v3.json", import.meta.url), "utf8"));
const v4 = JSON.parse(await readFile(new URL("../tests/Signer/recovery-v4.json", import.meta.url), "utf8"));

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
    return outputs.map(({ branch, index, policy }, vout) => ({
        txid, vout, value, branch, index, raw: raw.toString("hex"), ...(policy ? { policy } : {})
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

    const restore = await invoke({ op: "restore", words });
    assert.equal(restore.id, expectedId);
    assert.equal(restore.profile, "v1");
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

    const coins = fundingTransaction([receive, change].map((address, branch) => ({ address, branch, index: 10 })));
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

    await assert.rejects(invoke({ op: "restore", words, profile: "v9" }), /profile/i);
    const modern = await invoke({ op: "restore", words, profile: "v2" });
    assert.equal(modern.profile, "v2");
    assert.notEqual(modern.id, expectedId);
    for (const { branch, index, address, root, schnorrPath, shrincsPath, schnorrScript, shrincsScript } of v2.outputs) {
        const output = await invoke({ op: "tree", branch, index });
        assert.deepEqual([output.address, output.root], [address, root]);
        assert.deepEqual(output.derivation, { profile: "Canopy v2", schnorrPath, shrincsPath });
        assert.deepEqual(output.leaves.map(leaf => leaf.script), [schnorrScript, shrincsScript]);
        assert.deepEqual(output.leaves[1].opcodes.map(op => op.name), ["OP_PUSHBYTES_48", "OP_CHECKSHRINCS"]);
    }

    const samples = [[0, 10], [0, 11], [1, 0]].map(([branch, index]) =>
        v2.outputs.find(output => output.branch === branch && output.index === index));
    const payment = { address: expectedAddress, amount: 250_000, rate: 2, mode: "shrincs",
        changeIndex: 1, coins: fundingTransaction(samples) };
    const quote = await invoke({ op: "quote", ...payment });
    const signed = await invoke({ op: "sign", ...payment });
    assert.equal(signed.inputs, samples.length);
    assert.equal(signed.vsize, quote.vsize);
    assert.equal(signed.fee, quote.fee);
    const inspected = await invoke({ op: "inspect", hex: signed.hex, prevoutScripts: signed.prevoutScripts });
    for (const input of inspected.inputDetails) {
        assert.equal(input.path, "p2mr-script");
        assert.equal(input.witness[0].length, 11554);
        assert.equal(input.witness[1], samples[input.vout].shrincsScript);
    }
    assert.equal((await invoke({ op: "importPsbt", ...payment, psbt: signed.psbt })).hex, signed.hex);
    await assert.rejects(invoke({ op: "quote", ...payment, mode: "hybrid" }), /supported by this wallet/i);
    assert.equal((await invoke({ op: "restore", words, profile: "v2" })).id, modern.id);

    const hybrid = await invoke({ op: "restore", words, profile: "v3" });
    assert.equal(hybrid.profile, "v3");
    assert.ok(![expectedId, modern.id].includes(hybrid.id));
    for (const { branch, index, address, root, schnorrPath, hybridSchnorrPath, shrincsPath, schnorrScript, shrincsScript } of v3.outputs) {
        const output = await invoke({ op: "tree", branch, index });
        assert.deepEqual([output.address, output.root], [address, root]);
        assert.deepEqual(output.derivation, { profile: "Canopy v3", schnorrPath, hybridSchnorrPath, shrincsPath });
        assert.deepEqual(output.leaves.map(leaf => leaf.script), [schnorrScript, shrincsScript]);
        assert.equal(output.leaves[1].name, "Schnorr + SHRINCS");
        assert.notEqual(schnorrScript.slice(2, 66), shrincsScript.slice(2, 66));
        assert.deepEqual(output.leaves[1].opcodes.map(op => op.name),
            ["OP_PUSHBYTES_32", "OP_CHECKSIGVERIFY", "OP_PUSHBYTES_48", "OP_CHECKSHRINCS"]);
    }
    const hybridSamples = [v3.outputs[0], v3.outputs.find(output => output.branch === 1 && output.index === 0)];
    const hybridPayment = { address: expectedAddress, amount: 150_000, rate: 2, mode: "hybrid",
        changeIndex: 1, coins: fundingTransaction(hybridSamples) };
    await assert.rejects(invoke({ op: "quote", ...hybridPayment, mode: "shrincs" }), /supported by this wallet/i);
    const hybridQuote = await invoke({ op: "quote", ...hybridPayment });
    const hybridUnsigned = await invoke({ op: "exportPsbt", ...hybridPayment });
    assert.match(hybridUnsigned.psbt, /^cHNidP/);
    await assert.rejects(invoke({ op: "importPsbt", ...hybridPayment, psbt: hybridUnsigned.psbt }), /needs/i);
    const hybridSigned = await invoke({ op: "sign", ...hybridPayment });
    assert.equal(hybridSigned.inputs, hybridSamples.length);
    assert.equal(hybridSigned.vsize, hybridQuote.vsize);
    assert.equal(hybridSigned.fee, hybridQuote.fee);
    const hybridTx = await invoke({ op: "inspect", hex: hybridSigned.hex, prevoutScripts: hybridSigned.prevoutScripts });
    for (const input of hybridTx.inputDetails) {
        assert.equal(input.path, "p2mr-script");
        assert.deepEqual(input.witness.map(item => item.length / 2), [5777, 64, 84, 33]);
        assert.equal(input.witness[2], hybridSamples[input.vout].shrincsScript);
    }
    assert.equal((await invoke({ op: "importPsbt", ...hybridPayment, psbt: hybridSigned.psbt })).hex, hybridSigned.hex);
    const schnorrSigned = await invoke({ op: "sign", ...hybridPayment, mode: "schnorr" });
    const schnorrTx = await invoke({ op: "inspect", hex: schnorrSigned.hex, prevoutScripts: schnorrSigned.prevoutScripts });
    for (const input of schnorrTx.inputDetails) {
        assert.deepEqual(input.witness.map(item => item.length / 2), [64, 34, 33]);
        assert.equal(input.witness[1], hybridSamples[input.vout].schnorrScript);
    }
    assert.ok(schnorrSigned.fee < hybridSigned.fee);
    assert.equal((await invoke({ op: "restore", words, profile: "v3" })).id, hybrid.id);

    const hashstone = await invoke({ op: "restore", words, profile: "v4" });
    assert.equal(hashstone.profile, "v4");
    assert.ok(![expectedId, modern.id, hybrid.id].includes(hashstone.id));
    for (const { branch, index, address, root, schnorrPath, p521Path, shrincsPath, schnorrScript, shrincsScript } of v4.outputs) {
        const output = await invoke({ op: "tree", branch, index });
        assert.deepEqual([output.address, output.root], [address, root]);
        assert.deepEqual(output.derivation, { profile: "Canopy v4", schnorrPath, shrincsPath, p521Path });
        assert.deepEqual(output.leaves.map(leaf => leaf.script), [schnorrScript, shrincsScript]);
        assert.equal(output.leaves[1].name, "P-521 + SHRINCS");
        assert.deepEqual(output.leaves[1].opcodes.map(op => op.name),
            ["OP_PUSHBYTES_66", "OP_CHECKSIGVERIFY", "OP_PUSHBYTES_48", "OP_CHECKSHRINCS"]);
    }
    const hashstoneSamples = [v4.outputs[0], v4.outputs.find(output => output.branch === 1 && output.index === 0)];
    const hashstonePayment = { address: expectedAddress, amount: 150_000, rate: 2, mode: "hybrid",
        changeIndex: 1, coins: fundingTransaction(hashstoneSamples) };
    await assert.rejects(invoke({ op: "quote", ...hashstonePayment, mode: "shrincs" }),
        /supported by this wallet/i);
    const hashstoneQuote = await invoke({ op: "quote", ...hashstonePayment });
    const hashstoneUnsigned = await invoke({ op: "exportPsbt", ...hashstonePayment });
    assert.match(hashstoneUnsigned.psbt, /^cHNidP/);
    await assert.rejects(invoke({ op: "importPsbt", ...hashstonePayment, psbt: hashstoneUnsigned.psbt }), /needs/i);
    const hashstoneSigned = await invoke({ op: "sign", ...hashstonePayment });
    assert.equal(hashstoneSigned.inputs, hashstoneSamples.length);
    assert.equal(hashstoneSigned.vsize, hashstoneQuote.vsize);
    assert.equal(hashstoneSigned.fee, hashstoneQuote.fee);
    const hashstoneTx = await invoke({ op: "inspect", hex: hashstoneSigned.hex, prevoutScripts: hashstoneSigned.prevoutScripts });
    for (const input of hashstoneTx.inputDetails) {
        assert.equal(input.path, "p2mr-script");
        assert.deepEqual(input.witness.map(item => item.length / 2), [5777, 132, 118, 33]);
        assert.equal(input.witness[2], hashstoneSamples[input.vout].shrincsScript);
        assert.deepEqual(input.witnessRoles, ["SHRINCS signature", "P-521 signature", "Tapscript", "Control block"]);
        assert.equal(input.leaf.name, "P-521 + SHRINCS");
    }
    assert.equal((await invoke({ op: "importPsbt", ...hashstonePayment, psbt: hashstoneSigned.psbt })).hex, hashstoneSigned.hex);
    const hashstoneSchnorr = await invoke({ op: "sign", ...hashstonePayment, mode: "schnorr" });
    const hashstoneSchnorrTx = await invoke({ op: "inspect", hex: hashstoneSchnorr.hex, prevoutScripts: hashstoneSchnorr.prevoutScripts });
    for (const input of hashstoneSchnorrTx.inputDetails) {
        assert.deepEqual(input.witness.map(item => item.length / 2), [64, 34, 33]);
        assert.equal(input.witness[1], hashstoneSamples[input.vout].schnorrScript);
    }
    assert.ok(hashstoneSchnorr.fee < hashstoneSigned.fee);
    assert.equal((await invoke({ op: "restore", words, profile: "v4" })).id, hashstone.id);

    const policyTrees = {};
    for (const policy of ["v4", "v5", "v6", "v7"]) {
        const tree = await invoke({ op: "tree", branch: 0, index: 10, policy });
        policyTrees[policy] = tree;
        assert.equal(tree.policy, policy);
        assert.equal(tree.derivation.profile, `Canopy ${policy}`);
    }
    assert.deepEqual(policyTrees.v4.leaves.map(leaf => leaf.name), ["Schnorr", "P-521 + SHRINCS"]);
    assert.deepEqual(policyTrees.v5.leaves.map(leaf => leaf.name), ["P-521 + SHRINCS"]);
    assert.deepEqual(policyTrees.v6.leaves.map(leaf => leaf.name), ["Schnorr + SHRINCS", "P-521 + SHRINCS"]);
    assert.deepEqual(policyTrees.v7.leaves.map(leaf => leaf.name), ["Schnorr + SHRINCS"]);
    assert.equal(new Set(Object.values(policyTrees).map(tree => tree.address)).size, 4);

    const rotated = await invoke({ op: "rotatePolicy", policy: "v6" });
    assert.equal(rotated.id, hashstone.id);
    assert.equal(rotated.profile, "v4");
    assert.equal(rotated.policy, "v6");
    assert.equal(rotated.registry, true);
    const mixedCoins = fundingTransaction(["v4", "v5", "v6", "v7"].map(policy => ({
        address: policyTrees[policy].address, branch: 0, index: 10, policy
    })));
    const mixedPayment = {
        address: expectedAddress, amount: 150_000, rate: 2, mode: "hybrid",
        exactInputs: true, changePolicy: "v6", changeIndex: 1, coins: mixedCoins
    };
    const mixedQuote = await invoke({ op: "quote", ...mixedPayment });
    assert.deepEqual(mixedQuote.inputSpending.map(item => item.mode),
        ["p521-shrincs", "p521-shrincs", "p521-shrincs", "schnorr-shrincs"]);
    assert.equal(mixedQuote.changePolicy, "v6");
    const mixedSigned = await invoke({ op: "sign", ...mixedPayment });
    assert.equal(mixedSigned.inputs, 4);
    const mixedTx = await invoke({ op: "inspect", hex: mixedSigned.hex, prevoutScripts: mixedSigned.prevoutScripts });
    assert.deepEqual(mixedTx.inputDetails.map(input => input.leaf.name),
        ["P-521 + SHRINCS", "P-521 + SHRINCS", "P-521 + SHRINCS", "Schnorr + SHRINCS"]);
    for (const [index, input] of mixedTx.inputDetails.entries()) {
        const expectedSizes = index === 3 ? [5777, 64, 84, 1] : index === 1 ? [5777, 132, 118, 1] : [5777, 132, 118, 33];
        assert.deepEqual(input.witness.map(item => item.length / 2), expectedSizes);
    }
    const v6Change = await invoke({ op: "tree", branch: 1, index: 1, policy: "v6" });
    assert.equal(mixedTx.outputs[1].address, v6Change.address);

    assert.equal((await invoke({ op: "restore", words })).id, expectedId);
    console.log("Chromium WASM primitives, v1-v7 policies, mixed-policy signing, and multi-input SHRINCS and hybrid paths passed.");
} finally {
    clearTimeout(deadline);
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
}
