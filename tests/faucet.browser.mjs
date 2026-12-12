import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const modulePath = process.env.WALLET_PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(resolve(modulePath)).href : "playwright");
const root = resolve(process.argv[2] ?? "dist");
const prefix = "/shrincsnet-wallet/";
const types = { ".wasm": "application/wasm", ".js": "application/javascript", ".mjs": "application/javascript",
  ".json": "application/json", ".css": "text/css", ".svg": "image/svg+xml", ".html": "text/html" };
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, "http://localhost");
  const file = resolve(root, pathname === prefix ? "index.html" : pathname.slice(prefix.length));
  if (!pathname.startsWith(prefix) || relative(root, file).startsWith("..")) {
    res.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(file);
    res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(data);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const url = "http://127.0.0.1:" + server.address().port + prefix;

const genesis = "0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a008f4d5fae77031e8ad22203";
const activation = "0000002083fd5fc455f8beda229b9aae1b9ef88c7630f82d0c3b996aa6ce84de8601000058315e0dec52fb339ad2bcba83066002d9a6baefe14f9be642885dc5d9fd05f83a8a1c6bae77031ed2113800";
const tip = "1".repeat(64);
const txid = "f1".repeat(32);
const amount = 50_000_000;
const sha = bytes => createHash("sha256").update(bytes).digest();
const headerHash = header => sha(sha(Buffer.from(header, "hex"))).reverse().toString("hex");
const txStatus = height => sha(Buffer.from(txid + ":" + height + ":")).toString("hex");
const evidence = { batches: [], subscriptions: new Set(), rows: 0, closed: false };
let socket, receivingAddress, fundedHash, fundedScript, height;

function scriptFor(address) {
  const alphabet = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
  const bits = [...address.slice(4, -6)].map(c => alphabet.indexOf(c).toString(2).padStart(5, "0")).join("");
  return "5220" + bits.slice(0, 256).match(/.{8}/g).map(b => parseInt(b, 2).toString(16).padStart(2, "0")).join("");
}

function reply(method, params) {
  const [subject] = params;
  const funded = subject === fundedHash;
  if (method === "blockchain.block.header") return subject === 0 ? genesis : activation;
  if (method === "blockchain.headers.subscribe") return { height: 2040, hex: activation };
  if (method === "blockchain.scripthash.subscribe") {
    evidence.subscriptions.add(subject);
    return funded ? txStatus(height) : null;
  }
  if (method === "blockchain.scripthash.get_balance") {
    assert.ok(funded);
    return { confirmed: height ? amount : 0, unconfirmed: height ? 0 : amount };
  }
  if (method === "blockchain.scripthash.listunspent") {
    assert.ok(funded);
    return [{ tx_hash: txid, tx_pos: 0, value: amount, height }];
  }
  if (method === "blockchain.scripthash.get_history") {
    assert.ok(funded);
    return [{ tx_hash: txid, height }];
  }
  if (method === "server.ping") return null;
  assert.fail("Unexpected Electrum command " + method);
}

const browser = await chromium.launch({ executablePath: process.env.CANOPY_CHROMIUM });
try {
  const shots = process.env.CANOPY_SHOWCASE_SHOTS;
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.routeWebSocket("wss://shrincsnet.com/electrum-websocket", ws => {
    socket = ws;
    ws.onClose(() => { evidence.closed = true; });
    ws.onMessage(message => {
      const batch = JSON.parse(message);
      assert.ok(Array.isArray(batch));
      evidence.batches.push(batch.map(call => call.method));
      ws.send(JSON.stringify(batch.map(call => ({ jsonrpc: "2.0", id: call.id, result: reply(call.method, call.params) }))));
    });
  });
  await page.route("https://mempool.shrincsnet.com/api/**", async route => {
    assert.equal(route.request().method(), "GET");
    const path = new URL(route.request().url()).pathname;
    const headers = { "access-control-allow-origin": "*" };
    const text = body => route.fulfill({ body, headers });
    const json = body => route.fulfill({ json: body, headers });
    if (path === "/api/block-height/0") return text(headerHash(genesis));
    if (path === "/api/block-height/1850") return text(headerHash(activation));
    if (path === "/api/blocks/tip/hash") return text(tip);
    if (path === "/api/block/" + tip) return json({ id: tip, height: 2040 });
    if (path === "/api/v1/p2mr/tripwire") return json({ active: true, supported: true, tripped: false });
    if (path === "/api/address/" + receivingAddress + "/txs") {
      evidence.rows++;
      return json([{ txid, status: { confirmed: !!height, block_time: 1_798_000_000 },
        vin: [], vout: [{ scriptpubkey: fundedScript, value: amount }] }]);
    }
    return route.abort();
  });

  await page.goto(url);
  await page.getByRole("button", { name: "Create test wallet" }).click();
  await page.getByRole("heading", { name: "Wallet overview" }).waitFor();
  await page.getByText("Live · Block 2,040").waitFor();
  assert.equal(evidence.subscriptions.size, 40);
  assert.ok(evidence.batches.some(batch => batch.length === 40 && batch.every(method => method === "blockchain.scripthash.subscribe")));
  assert.equal(evidence.rows, 0);
  const toast = page.locator("#payment-toast");
  assert.equal(await toast.isVisible(), false);

  await page.getByRole("button", { name: "Receive", exact: true }).click();
  receivingAddress = await page.locator("#wallet-dialog .address").textContent();
  fundedScript = scriptFor(receivingAddress);
  fundedHash = sha(Buffer.from(fundedScript, "hex")).reverse().toString("hex");
  assert.ok(evidence.subscriptions.has(fundedHash));

  height = 0;
  socket.send(JSON.stringify({ jsonrpc: "2.0", method: "blockchain.scripthash.subscribe", params: [fundedHash, txStatus(height)] }));
  await page.locator(".receive-payment").getByText("Received 50,000,000 sats").waitFor();
  await page.locator(".receive-payment").getByText(/Awaiting confirmation/).waitFor();
  await page.locator("#pending").getByText("50,000,000 sats unconfirmed").waitFor();
  assert.equal(await page.locator("#balance").textContent(), "50,000,000");
  await toast.getByText("Payment received").waitFor();
  await toast.getByText("+50,000,000 sats · Awaiting confirmation", { exact: true }).waitFor();
  assert.equal(await toast.evaluate(node => node.matches(":popover-open")), true);
  if (shots) await page.screenshot({ path: join(shots, "canopy-payment-notification.png") });
  await page.getByRole("button", { name: "Dismiss payment notification" }).click();
  await toast.waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("dialog", { name: "Receive test coins" }).isVisible(), true);
  assert.equal(await page.locator("#wallet-dialog .address").textContent(), receivingAddress);
  const activity = page.locator("#activity");
  const row = activity.locator("button[data-pending]");
  await row.waitFor();
  assert.equal(await row.getAttribute("aria-label"), "Received, +50,000,000 sats, In mempool, Inspect witness");
  const aboveFold = await row.evaluate(node => node.getBoundingClientRect().bottom <= innerHeight);
  assert.equal(aboveFold, true);
  assert.equal(await page.getByRole("heading", { name: "Mempool", exact: true }).count(), 0);
  assert.equal(await page.locator("#balance-confirmed").textContent(), "0 sats");
  assert.equal(await page.locator("#balance-unconfirmed").textContent(), "50,000,000 sats");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await row.evaluate(node => node.getBoundingClientRect().bottom <= innerHeight), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.setViewportSize({ width: 1440, height: 900 });

  height = 2040;
  socket.send(JSON.stringify({ jsonrpc: "2.0", method: "blockchain.scripthash.subscribe", params: [fundedHash, txStatus(height)] }));
  await toast.getByText("Payment confirmed", { exact: true }).waitFor();
  await page.locator(".receive-payment").getByText(/Confirmed/).waitFor();
  await page.locator("#balance").getByText("50,000,000").waitFor();
  await page.locator("#pending").waitFor({ state: "hidden" });
  assert.equal(await page.locator("#wallet-dialog .address").textContent(), receivingAddress);
  await page.getByRole("button", { name: "Close dialog" }).click();
  await activity.getByRole("button", { name: /Received, \+50,000,000 sats, Confirmed, Inspect witness/ }).waitFor();
  assert.equal(await activity.locator("#activity-list li").count(), 1);
  await page.reload();
  await activity.getByRole("button", { name: /Received, \+50,000,000 sats, Confirmed, Inspect witness/ }).waitFor();
  assert.equal(await toast.isVisible(), false);
  evidence.closed = false;
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Close wallet" }).click();
  await page.getByRole("button", { name: "Reopen test wallet" }).waitFor();
  assert.equal(evidence.closed, true);
  assert.deepEqual(pageErrors, []);
  console.log("Batched Electrum discovery, mempool update, confirmation, and lock verified in Chromium.");
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
