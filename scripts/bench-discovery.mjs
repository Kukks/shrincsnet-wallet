import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { availableParallelism, cpus } from "node:os";
import { extname, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const modulePath = process.env.WALLET_PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(resolve(modulePath)).href : "playwright");
const roots = (process.argv.length > 2 ? process.argv.slice(2) : ["dist"]).map(path => resolve(path));
const repeats = Number(process.env.CANOPY_BENCH_RUNS ?? 3);
const devices = (process.env.CANOPY_BENCH_DEVICES ?? "1/8,8/8,8/2").split(",").map(device => device.split("/").map(Number));
assert.ok(Number.isInteger(repeats) && repeats > 0);
assert.ok(devices.every(([cores, memory]) => Number.isInteger(cores) && cores > 0 && memory > 0));

const vector = JSON.parse(await readFile(new URL("../tests/Signer/recovery-v2.json", import.meta.url), "utf8"));
const firstAddress = vector.outputs.find(({ branch, index }) => branch === 0 && index === 0).address;
const genesis = "0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a008f4d5fae77031e8ad22203";
const activation = "0000002083fd5fc455f8beda229b9aae1b9ef88c7630f82d0c3b996aa6ce84de8601000058315e0dec52fb339ad2bcba83066002d9a6baefe14f9be642885dc5d9fd05f83a8a1c6bae77031ed2113800";
const hash = data => createHash("sha256").update(data).digest();
const headerHash = header => hash(hash(Buffer.from(header, "hex"))).reverse().toString("hex");
const genesisHash = headerHash(genesis);
const activationHash = headerHash(activation);
const scriptHash = address => {
    const alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
    const bits = [...address.slice(4, -6)].map(letter => alphabet.indexOf(letter).toString(2).padStart(5, "0")).join("");
    const program = bits.slice(0, 256).match(/.{8}/g).map(byte => parseInt(byte, 2).toString(16).padStart(2, "0")).join("");
    return hash(Buffer.from("5220" + program, "hex")).reverse().toString("hex");
};
const firstHash = scriptHash(firstAddress);
const types = { ".wasm": "application/wasm", ".js": "application/javascript", ".mjs": "application/javascript",
    ".json": "application/json", ".css": "text/css", ".svg": "image/svg+xml", ".html": "text/html" };
let nativeFetches = 0;
let nativeRequests = 0;
let runtimeBytes = 0;
const server = createServer(async (request, response) => {
    const [, build, ...rest] = new URL(request.url, "http://localhost").pathname.split("/");
    const root = roots[Number(build)];
    if (!root) return response.writeHead(404).end();
    const file = resolve(root, rest.join("/") || "index.html");
    if (relative(root, file).startsWith("..")) return response.writeHead(404).end();
    try {
        const runtimeAsset = rest[0] === "_framework";
        const native = runtimeAsset && rest[1] === "dotnet.native.wasm";
        const headers = {
            "content-type": types[extname(file)] ?? "application/octet-stream",
            "cache-control": runtimeAsset ? "public, max-age=3600" : "no-store"
        };
        if (native) nativeRequests++;
        if (runtimeAsset) {
            const { size, mtimeMs } = await stat(file);
            headers.etag = `"${size}-${mtimeMs}"`;
            if (request.headers["if-none-match"] === headers.etag) return response.writeHead(304, headers).end();
        }
        const body = rest.join("/") === "app.js"
            ? Buffer.from((await readFile(file, "utf8")).replace('wallet.create()', 'wallet.create("v2")'))
            : await readFile(file);
        if (runtimeAsset) runtimeBytes += body.length;
        if (native) nativeFetches++;
        response.writeHead(200, { ...headers, "content-length": body.length }).end(body);
    } catch {
        response.writeHead(404).end();
    }
});

function installMeasures({ cores, memory, words, genesisHash, activationHash }) {
    Object.defineProperty(navigator, "hardwareConcurrency", { value: cores });
    Object.defineProperty(navigator, "deviceMemory", { value: memory });
    const stamp = () => performance.timeOrigin + performance.now();
    const measures = window.discoveryBench = {
        start: stamp(), qr: null, keys40: null, ready: null, addresses: new Set(), workers: 0, peak: 0
    };
    const fetch = window.fetch;
    window.fetch = (input, options) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        if (url.origin === location.origin) return fetch(input, options);
        const reply = (value, json = false) => Promise.resolve(new Response(json ? JSON.stringify(value) : value, {
            headers: { "content-type": json ? "application/json" : "text/plain" }
        }));
        if (url.origin !== "https://mempool.shrincsnet.com") throw new Error("Unexpected request " + url);
        if (url.pathname === "/api/block-height/0") return reply(genesisHash);
        if (url.pathname === "/api/block-height/1850") return reply(activationHash);
        if (url.pathname === "/api/blocks/tip/hash") return reply(activationHash);
        if (url.pathname === "/api/block/" + activationHash) return reply({ id: activationHash, height: 2040 }, true);
        if (url.pathname === "/api/v1/p2mr/tripwire") return reply({ supported: true, active: true, tripped: false }, true);
        throw new Error("Unexpected explorer request " + url);
    };
    window.Worker = class extends Worker {
        #createId;
        constructor(...args) {
            super(...args);
            measures.peak = Math.max(measures.peak, ++measures.workers);
            this.addEventListener("message", ({ data }) => {
                if (this.#createId !== undefined && data.id === this.#createId && data.result?.ok) data.result.words = words;
                for (const address of data.result?.addresses ?? []) measures.addresses.add(address);
                if (measures.keys40 === null && measures.addresses.size === 40) measures.keys40 = stamp();
            });
        }
        postMessage(message, ...args) {
            if (message.request?.op === "create") {
                this.#createId = message.id;
                message = { ...message, request: { ...message.request, op: "restore", words } };
            }
            return super.postMessage(message, ...args);
        }
        terminate() {
            measures.workers--;
            return super.terminate();
        }
    };
    document.addEventListener("click", event => {
        if (event.target.id === "create") measures.start = stamp();
    }, { capture: true });

    let clicked = false;
    new MutationObserver(() => {
        const receive = document.getElementById("receive");
        if (!clicked && receive && !receive.disabled && !receive.closest("[hidden]")) {
            clicked = true;
            receive.click();
        }
        if (measures.qr === null && document.querySelector("#wallet-dialog .qr svg path")) {
            measures.qr = stamp();
        }
        const status = document.getElementById("chain-status");
        if (measures.ready === null && status?.dataset.sync === "ready" && status.textContent.startsWith("Live")) {
            measures.ready = stamp();
        }
    }).observe(document, { subtree: true, childList: true, attributes: true });
}

async function run(browser, url, cores, memory) {
    const context = await browser.newContext();
    try {
        const page = await context.newPage();
        const errors = [];
        page.on("pageerror", error => errors.push(error.stack ?? error.message));
        if (process.env.CANOPY_BENCH_TRACE) {
            context.on("requestfailed", request => console.error(request.failure()?.errorText, request.url()));
            context.on("console", message => {
                if (message.type() === "error") console.error(message.text());
            });
        }
        await page.addInitScript(installMeasures, { cores, memory, words: vector.mnemonic, genesisHash, activationHash });
        let subscriptions, firstListen, lastListen;
        await page.routeWebSocket("**/*", socket => {
            assert.equal(socket.url(), "wss://shrincsnet.com/electrum-websocket");
            socket.onMessage(message => {
                const calls = JSON.parse(message);
                const replies = calls.map(({ id, method, params }) => {
                    if (method === "blockchain.block.header") return { id, result: params[0] === 0 ? genesis : activation };
                    if (method === "blockchain.headers.subscribe") return { id, result: { height: 2040, hex: activation } };
                    if (method === "server.ping") return { id, result: null };
                    assert.equal(method, "blockchain.scripthash.subscribe");
                    if (params[0] === firstHash) firstListen ??= Date.now();
                    subscriptions.add(params[0]);
                    if (subscriptions.size === 40) lastListen ??= Date.now();
                    return { id, result: null };
                });
                socket.send(JSON.stringify(replies));
            });
        });

        async function measure(reload = false) {
            nativeFetches = 0;
            nativeRequests = 0;
            runtimeBytes = 0;
            subscriptions = new Set();
            firstListen = undefined;
            lastListen = undefined;
            if (reload) await page.reload();
            else {
                await page.goto(url);
                await page.locator("#create").click();
            }
            await page.waitForFunction(() => window.discoveryBench.ready !== null, undefined, { timeout: 120_000 });
            const data = await page.evaluate(() => {
                const { start, qr, keys40, ready, addresses, peak } = window.discoveryBench;
                return { start, qr, keys40, ready, addresses: [...addresses], peak };
            });
            assert.deepEqual(errors, []);
            assert.equal(await page.locator("#wallet-dialog .address").textContent(), firstAddress);
            assert.equal(subscriptions.size, 40);
            assert.ok(firstListen, "Expected subscription for the first receive address");
            assert.ok(data.qr, "Expected a receive QR");
            if (!reload) {
                assert.equal(data.addresses.length, 40);
                assert.deepEqual(new Set(data.addresses.map(scriptHash)), subscriptions);
            }
            const elapsed = timestamp => timestamp === null ? null : Math.round(timestamp - data.start);
            return {
                qrMs: elapsed(data.qr),
                listenMs: elapsed(firstListen),
                keys40Ms: elapsed(data.keys40),
                listen40Ms: elapsed(lastListen),
                readyMs: elapsed(data.ready),
                workers: data.peak,
                nativeRequests,
                nativeFetches,
                runtimeMiB: Math.round(runtimeBytes / (1024 * 1024) * 10) / 10,
                addressDigest: hash([...subscriptions].sort().join(" ")).toString("hex")
            };
        }

        const cold = await measure();
        await page.waitForFunction(() => Object.keys(localStorage).some(key => key.startsWith("shrincsnet-wallet/snapshot-cache/")),
            undefined, { timeout: 5_000 });
        const warm = await measure(true);
        assert.equal(cold.addressDigest, warm.addressDigest, "Reload should monitor the same addresses");
        return { cold, warm };
    } finally {
        await context.close();
    }
}

await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
    browser = await chromium.launch({
        executablePath: process.env.CANOPY_CHROMIUM ?? process.env.WALLET_CHROMIUM_PATH,
        args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]
    });
    console.log(JSON.stringify({ chromium: browser.version(), host: cpus()[0]?.model, logicalCores: availableParallelism() }));
    let digest;
    for (const [cores, memory] of devices) {
        for (let runIndex = 0; runIndex < repeats; runIndex++) {
            for (const [build, root] of roots.entries()) {
                const result = await run(browser, `http://127.0.0.1:${server.address().port}/${build}/`, cores, memory);
                digest ??= result.cold.addressDigest;
                assert.equal(result.cold.addressDigest, digest, "Builds derived different addresses");
                console.log(JSON.stringify({ root, cores, memory, run: runIndex + 1, ...result }));
            }
        }
    }
} finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
}
