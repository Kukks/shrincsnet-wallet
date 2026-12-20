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
const faucetUrl = address => "https://faucet.shrincsnet.com/?address=" + address;
const faucetLimits = { min_sats: 10_000, max_sats: 100_000_000, default_sats: 10_000_000,
  cooldown_secs: 900, daily_cap_sats: 500_000_000 };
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

async function assertOnScreen(locator, label) {
  assert.equal(await locator.evaluate(element => {
    const { top, right, bottom, left, width, height } = element.getBoundingClientRect();
    const { height: viewportHeight, width: viewportWidth, offsetTop, offsetLeft } = visualViewport;
    return height > 0 && width > 0 && top >= offsetTop && left >= offsetLeft &&
      bottom <= offsetTop + viewportHeight && right <= offsetLeft + viewportWidth &&
      [top + 2, top + height / 2, bottom - 2].every(y =>
        element.contains(document.elementFromPoint(left + width / 2, y)));
  }), true, label + " should be visible without scrolling");
}

async function simulateVisualViewport(page, geometry) {
  await page.evaluate(geometry => {
    for (const key of ["height", "offsetTop"]) {
      if (geometry) Object.defineProperty(visualViewport, key, { configurable: true, value: geometry[key] });
      else delete visualViewport[key];
    }
    visualViewport.dispatchEvent(new Event("resize"));
    visualViewport.dispatchEvent(new Event("scroll"));
  }, geometry);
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
  const faucetRequests = [];
  const claims = [];
  let faucetUnavailable = false;
  let releaseInfo;
  const firstFaucetInfo = new Promise(resolve => { releaseInfo = resolve; });
  let releaseClaim;
  const releaseFirstClaim = new Promise(resolve => { releaseClaim = resolve; });
  await page.context().route("https://faucet.shrincsnet.com/**", route => {
    faucetRequests.push(route.request().method());
    return route.abort();
  });
  await page.context().route("https://mcp.shrincsnet.com/**", async route => {
    const request = route.request();
    assert.equal(request.url(), "https://mcp.shrincsnet.com/mcp");
    const headers = { "access-control-allow-origin": "*", "access-control-allow-methods": "POST, OPTIONS",
      "access-control-allow-headers": "content-type, mcp-protocol-version" };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    assert.equal(request.method(), "POST");
    const { jsonrpc, id, method, params } = request.postDataJSON();
    assert.equal(jsonrpc, "2.0");
    assert.equal(method, "tools/call");
    const respond = payload => route.fulfill({
      headers, json: { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }
    });
    if (params.name === "faucet_info") {
      assert.deepEqual(params.arguments, {});
      await firstFaucetInfo;
      if (faucetUnavailable) return route.fulfill({ status: 503, headers });
      return respond({ limits: faucetLimits, balance_sats: 200_000_000 });
    }
    assert.equal(params.name, "faucet_claim");
    claims.push(params.arguments);
    if (claims.length === 2) return route.fulfill({ status: 429, headers });
    assert.equal(claims.length, 1);
    await releaseFirstClaim;
    return respond({ txid, ...params.arguments, explorer: "https://mempool.shrincsnet.com/tx/" + txid });
  });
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
    if (path === "/api/v1/p2mr/tripwire")
      return route.fulfill({ status: 404, body: "Cannot GET /api/v1/p2mr/tripwire", headers });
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
  await page.locator("#wallet-profile").getByText("Canopy v4 · Hashstone P-521 + SHRINCS", { exact: true }).waitFor();
  await page.getByText("Live · Block 2,040").waitFor({ timeout: 240_000 });
  assert.equal(evidence.subscriptions.size, 40);
  const subscriptionBatches = evidence.batches.filter(batch => batch.every(method => method === "blockchain.scripthash.subscribe"));
  assert.deepEqual(subscriptionBatches.map(batch => batch.length), [1, 39]);
  assert.equal(evidence.rows, 0);
  const toast = page.locator("#payment-toast");
  assert.equal(await toast.isVisible(), false);
  const { addresses: [initialAddress, nextAddress] } = await page.evaluate(async () => {
    const { invoke } = await import("./engine.js");
    return invoke({ op: "addresses", branch: 0, start: 0, count: 2 });
  });
  const openFaucet = page.getByRole("button", { name: "Faucet", exact: true });
  const faucetDialog = page.getByRole("dialog", { name: "Get test coins", exact: true });
  const faucetLink = faucetDialog.getByRole("link", { name: "Open SHRINCSnet faucet", exact: true });
  const faucetAddress = page.locator("#faucet-address");
  const claimAmount = faucetDialog.getByLabel("Amount in sats", { exact: true });
  const claimButton = faucetDialog.getByRole("button", { name: "Request test coins", exact: true });
  const closeDialog = page.getByRole("button", { name: "Close dialog", exact: true });
  const presets = faucetDialog.locator(".faucet-presets button");
  await page.setViewportSize({ width: 360, height: 464 });
  await openFaucet.click();
  await faucetLink.waitFor();
  try {
    assert.equal(await presets.count(), 4);
    assert.equal(await presets.first().isDisabled(), true);
    assert.equal(await claimAmount.isDisabled(), true);
    assert.equal(await claimButton.isDisabled(), true);
    await assertOnScreen(presets.first(), "Loading preset");
    const presetBox = await presets.first().boundingBox();
    await page.mouse.click(presetBox.x + presetBox.width / 2, presetBox.y + presetBox.height / 2);
    assert.equal(await claimAmount.inputValue(), "");
  } finally {
    releaseInfo();
  }
  assert.equal(await faucetAddress.textContent(), initialAddress);
  assert.equal(await faucetLink.getAttribute("href"), faucetUrl(initialAddress));
  assert.equal(await faucetLink.getAttribute("target"), "_blank");
  assert.equal(await faucetLink.getAttribute("rel"), "noopener noreferrer");
  await page.waitForFunction(value => document.querySelector("#wallet-dialog input[type=number]")?.value === value,
    String(faucetLimits.default_sats));
  for (const [width, height] of [[360, 464], [320, 400], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    for (const control of [closeDialog, claimAmount, ...await presets.all(), claimButton, faucetLink]) {
      await assertOnScreen(control, `Faucet control at ${width}×${height}`);
    }
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    if (shots) await page.screenshot({ path: join(shots, `canopy-faucet-${width}x${height}.png`) });
  }
  const addressDisclosure = faucetDialog.locator(".faucet-recipient > summary");
  await addressDisclosure.click();
  await assertOnScreen(faucetAddress, "Expanded receiving address");
  assert.equal(await faucetAddress.textContent(), initialAddress);
  await addressDisclosure.click();

  await page.setViewportSize({ width: 360, height: 780 });
  await claimAmount.focus();
  await simulateVisualViewport(page, { height: 236, offsetTop: 36 });
  await page.waitForFunction(() => {
    const { top, bottom } = document.querySelector("#wallet-dialog").getBoundingClientRect();
    return top >= 36 && bottom <= 272;
  }, null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => innerHeight), 780);
  assert.equal(await claimAmount.evaluate(input => input === document.activeElement), true);
  await assertOnScreen(closeDialog, "Close with keyboard");
  await assertOnScreen(claimAmount, "Amount with keyboard");
  await assertOnScreen(claimButton, "Request with keyboard");
  if (shots) await page.screenshot({ clip: { x: 0, y: 36, width: 360, height: 236 },
    path: join(shots, "canopy-faucet-keyboard-360x236.png") });
  await faucetLink.scrollIntoViewIfNeeded();
  await assertOnScreen(faucetLink, "Faucet link after scrolling with keyboard");
  await assertOnScreen(closeDialog, "Close after scrolling with keyboard");
  await simulateVisualViewport(page, null);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await assertOnScreen(claimAmount, "Amount after keyboard dismissal");
  await assertOnScreen(faucetLink, "Faucet link after keyboard dismissal");
  assert.equal(await claimAmount.inputValue(), String(faucetLimits.default_sats));
  await presets.nth(2).click();
  assert.equal(await presets.nth(2).getAttribute("aria-pressed"), "true");
  assert.equal(await claimAmount.inputValue(), String(amount));
  assert.deepEqual(claims, []);
  await page.setViewportSize({ width: 1440, height: 900 });
  await claimAmount.fill(String(amount));
  try {
    const [request] = await Promise.all([
      page.waitForRequest(request => request.url() === "https://mcp.shrincsnet.com/mcp" &&
        request.method() === "POST" && request.postDataJSON().params.name === "faucet_claim"),
      claimButton.click()
    ]);
    assert.deepEqual(request.postDataJSON().params.arguments, { address: initialAddress, sats: amount });
    const form = faucetDialog.locator("form");
    assert.equal(await form.locator("button[type=submit]").isDisabled(), true);
    await form.evaluate(element => element.requestSubmit());
  } finally {
    releaseClaim();
  }
  await faucetDialog.getByText("Test coins requested.", { exact: true }).waitFor();
  assert.equal(await faucetDialog.getByRole("link", { name: /View transaction/ }).getAttribute("href"),
    "https://mempool.shrincsnet.com/tx/" + txid);
  assert.equal(claims.length, 1);
  await closeDialog.click();

  await page.getByRole("button", { name: "Receive", exact: true }).click();
  receivingAddress = await page.locator("#wallet-dialog .address").textContent();
  assert.equal(receivingAddress, initialAddress);
  const receiveFaucet = page.getByRole("link", { name: /Open testnet faucet/ });
  const receiveQr = page.locator("#wallet-dialog .qr svg");
  const initialQr = await receiveQr.evaluate(element => element.outerHTML);
  assert.equal(await receiveFaucet.getAttribute("href"), faucetUrl(receivingAddress));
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
  assert.equal(await receiveQr.evaluate(element => element.outerHTML), initialQr);
  assert.equal(await receiveFaucet.getAttribute("href"), faucetUrl(receivingAddress));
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
  await closeDialog.click();
  await activity.getByRole("button", { name: /Received, \+50,000,000 sats, Confirmed, Inspect witness/ }).waitFor();
  assert.equal(await activity.locator("#activity-list li").count(), 1);
  assert.equal(await toast.isVisible(), true);
  await openFaucet.click();
  await faucetLink.waitFor();
  assert.equal(await faucetAddress.textContent(), nextAddress);
  assert.equal(await faucetLink.getAttribute("href"), faucetUrl(nextAddress));
  if (shots) await page.screenshot({ path: join(shots, "canopy-faucet-link-desktop.png") });
  await page.setViewportSize({ width: 360, height: 464 });
  await claimAmount.fill("250000");
  await claimButton.click();
  const rateLimit = faucetDialog.getByRole("alert").getByText(/rate-limited/i);
  await rateLimit.waitFor();
  await assertOnScreen(rateLimit, "Rate limit message");
  assert.deepEqual(claims[1], { address: nextAddress, sats: 250_000 });
  assert.equal(claims.length, 2);
  assert.equal(await faucetLink.getAttribute("href"), faucetUrl(nextAddress));
  await faucetLink.scrollIntoViewIfNeeded();
  await assertOnScreen(faucetLink, "Rate limit fallback");
  await assertOnScreen(closeDialog, "Close after scrolling to rate limit fallback");
  await page.setViewportSize({ width: 360, height: 780 });
  assert.equal(await faucetLink.isVisible(), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
  if (shots) await page.screenshot({ path: join(shots, "canopy-faucet-link-mobile.png") });
  await closeDialog.click();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await page.getByText("Live · Block 2,040", { exact: true }).waitFor({ timeout: 240_000 });
  await activity.getByRole("button", { name: /Received, \+50,000,000 sats, Confirmed, Inspect witness/ }).waitFor();
  assert.equal(await toast.isVisible(), false);
  await openFaucet.click();
  await faucetLink.waitFor();
  assert.equal(await faucetLink.getAttribute("href"), faucetUrl(nextAddress));
  assert.equal(claims.length, 2);
  await closeDialog.click();
  faucetUnavailable = true;
  await page.setViewportSize({ width: 320, height: 400 });
  await openFaucet.click();
  const unavailable = faucetDialog.getByRole("status");
  await unavailable.getByText(/couldn’t reach the faucet/).waitFor();
  await assertOnScreen(unavailable, "Unavailable faucet message");
  await assertOnScreen(faucetLink, "Unavailable faucet fallback");
  assert.equal(await faucetLink.getAttribute("href"), faucetUrl(nextAddress));
  assert.equal(await claimButton.isVisible(), false);
  assert.equal(claims.length, 2);
  await page.keyboard.press("Escape");
  assert.equal(await faucetDialog.isVisible(), false);
  assert.equal(await openFaucet.evaluate(button => button === document.activeElement), true);
  evidence.closed = false;
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Close wallet" }).click();
  await page.getByRole("button", { name: "Reopen test wallet" }).waitFor();
  assert.equal(evidence.closed, true);
  assert.equal(await openFaucet.isVisible(), false);
  assert.equal(await page.locator("#wallet-faucet[href]").count(), 0);
  assert.deepEqual(faucetRequests, []);
  assert.deepEqual(pageErrors, []);
  console.log("Batched Electrum discovery, mempool update, confirmation, mocked faucet claims, fallback, and lock verified in Chromium.");
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
