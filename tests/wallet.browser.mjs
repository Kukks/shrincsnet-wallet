import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, relative, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.WALLET_PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(resolve(modulePath)).href : 'playwright');
const root = resolve(process.argv[2] ?? 'dist');
const prefix = '/shrincsnet-wallet/';
const types = {'.wasm': 'application/wasm', '.js': 'application/javascript', '.mjs': 'application/javascript', '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html'};
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  const file = resolve(root, pathname === prefix ? 'index.html' : pathname.slice(prefix.length));
  if (!pathname.startsWith(prefix) || relative(root, file).startsWith('..')) {
    res.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(file);
    res.writeHead(200, {'content-type': types[extname(file)] ?? 'application/octet-stream'}).end(data);
  } catch {
    res.writeHead(404).end();
  }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = 'http://127.0.0.1:' + server.address().port + prefix;
const browser = await chromium.launch({executablePath: process.env.CANOPY_CHROMIUM});
const errors = [];
let funding;
let broadcast = 0;
const budget = 120_000;
const tip = 'f'.repeat(64);
const coldDiscoveryTimeout = 240_000;
const genesis = '0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a008f4d5fae77031e8ad22203';
const activation = '0000002083fd5fc455f8beda229b9aae1b9ef88c7630f82d0c3b996aa6ce84de8601000058315e0dec52fb339ad2bcba83066002d9a6baefe14f9be642885dc5d9fd05f83a8a1c6bae77031ed2113800';
const faucetUrl = address => 'https://faucet.shrincsnet.com/?address=' + address;
const legacyVector = JSON.parse(await readFile(new URL('./Signer/recovery-v1.json', import.meta.url), 'utf8'));
const v2Vector = JSON.parse(await readFile(new URL('./Signer/recovery-v2.json', import.meta.url), 'utf8'));
const v3Vector = JSON.parse(await readFile(new URL('./Signer/recovery-v3.json', import.meta.url), 'utf8'));
const v4Vector = JSON.parse(await readFile(new URL('./Signer/recovery-v4.json', import.meta.url), 'utf8'));
const originalAddress = legacyVector.outputs[0].address;
const profiles = {
  v1: {name: 'Canopy v1 · Original wallet', open: 'Open legacy v1 wallet'},
  v2: {name: 'Canopy v2 · Per-address SHRINCS', open: 'Open legacy v2 wallet'},
  v3: {name: 'Canopy v3 · Schnorr + SHRINCS', open: 'Open legacy v3 wallet'},
  v4: {name: 'Canopy v4 · Everyday', open: 'Open policy wallet (v4)'}
};
const policyNames = {
  v5: 'Canopy v5 · No-secp high assurance',
  v6: 'Canopy v6 · Dual-hybrid vault',
  v7: 'Canopy v7 · No-NIST high assurance'
};

function addressScript(address) {
  const alphabet = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
  const bits = [...address.slice(4, -6)].map(c => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('');
  const program = bits.slice(0, 256).match(/.{8}/g).map(b => parseInt(b, 2).toString(16).padStart(2, '0')).join('');
  return '5220' + program;
}

const sha = bytes => createHash('sha256').update(bytes).digest();
const scriptHash = address => sha(Buffer.from(addressScript(address), 'hex')).reverse().toString('hex');

function fundingOutput(address, value = budget) {
  const script = addressScript(address);
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64LE(BigInt(value));
  const raw = '0200000001' + '1'.repeat(64) + '0100000000ffffffff01' + amount.toString('hex') + '22' + script + '00000000';
  const txid = sha(sha(Buffer.from(raw, 'hex'))).reverse().toString('hex');
  return {address, script, raw, txid, value};
}

async function mockExplorer(page, originalFunding, explorer = {}) {
  await page.route('**/*', route => route.request().url().startsWith(url) ? route.continue() : route.abort());
  await page.routeWebSocket('wss://shrincsnet.com/electrum-websocket', ws => ws.close());
  await page.route('https://mempool.shrincsnet.com/api/**', async route => {
    const { pathname } = new URL(route.request().url());
    const addressMatch = pathname.match(/^\/api\/address\/([^/]+)(.*)$/);
    const headers = {'access-control-allow-origin': '*'};
    const json = async value => route.fulfill({ json: value, headers });
    const text = async body => route.fulfill({body, contentType: 'text/plain', headers});
    if (pathname === '/api/block-height/0') return text('00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6');
    if (pathname === '/api/block-height/1850') return text('0000017290092a4e4828d1831cbe749c56fb938e8c1fb87e784825f31a91bf3f');
    if (pathname === '/api/blocks/tip/hash') return text(tip);
    if (pathname === '/api/block/' + tip) return json({ id: tip, height: 2000 });
    if (pathname === '/api/v1/p2mr/tripwire') return json({supported: true, active: true, tripped: false});
    if (pathname === '/api/v1/fees/recommended') return json({fastestFee: 3, halfHourFee: 2, hourFee: 1, minimumFee: 1});
    if (addressMatch) {
      if ((await explorer.scanGate) === 'fail') return route.fulfill({status: 503, headers});
      const [, address, tail] = addressMatch;
      const source = originalFunding ?? (funding ??= fundingOutput(address));
      const outputs = (originalFunding || !broadcast ? [source, ...(explorer.additionalFunding ?? [])] : [])
        .filter(output => output.address === address);
      const stats = coins => ({ funded_txo_sum: coins.reduce((sum, coin) => sum + coin.value, 0), spent_txo_sum: 0, tx_count: coins.length });
      const status = { confirmed: true, block_time: Math.floor(Date.now() / 1000) };
      if (tail === '') return json({address, chain_stats: stats(outputs), mempool_stats: stats([])});
      if (tail === '/utxo') return json(outputs.map(({txid, value}) => ({txid, vout: 0, value, status})));
      if (tail === '/txs') return json(outputs.map(({txid, script, value}) => ({txid, vin: [], vout: [{scriptpubkey: script, value}], status})));
    }
    const source = [originalFunding ?? funding, ...(explorer.additionalFunding ?? [])]
      .find(output => output && pathname === '/api/tx/' + output.txid + '/hex');
    if (source) return text(source.raw);
    if (pathname === '/api/tx' && route.request().method() === 'POST') {
      const raw = route.request().postData();
      assert.match(raw, /^(?:[0-9a-f]{2})+$/);
      assert.ok(raw.length > 10_000, 'Broadcast must contain the SHRINCS witness');
      ++broadcast;
      return text(await page.locator('[aria-label="Signed transaction ID"]').textContent());
    }
    errors.push('Unexpected request ' + pathname);
    return route.fulfill({status: 404, headers});
  });
}

function walletRecord(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('shrincsnet-wallet', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const read = db.transaction('vault', 'readonly').objectStore('vault').get('wallet');
      read.onerror = () => reject(read.error);
      read.onsuccess = () => {
        const record = read.result;
        if (!record) resolve(null);
        else resolve({ mode: record.mode, extractable: record.key?.extractable ?? null,
          hasCiphertext: record.data instanceof ArrayBuffer || typeof record.value === 'string',
          fields: Object.keys(record).sort() });
      };
      db.close();
    };
  }));
}

async function showTree(page, branch, index, leafName = 'SHRINCS', policyLabel) {
  const tree = page.locator('#canopy-tree');
  const name = (branch === 0 ? 'Receive' : 'Change') + ' / ' + index;
  const prefix = policyLabel ? policyLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' ' : '';
  await page.locator('#canopy-addresses').getByRole('button', {name: new RegExp(prefix + name + ' tb1z')}).click();
  await tree.getByText(name, {exact: true}).waitFor();
  await tree.getByRole('tab', {name: leafName, exact: true}).click();
  const leaf = tree.getByRole('tabpanel');
  await leaf.getByText('Script and control proof', {exact: true}).click();
  const keyName = leafName === 'SHRINCS' ? 'Public key · 48 B' : 'SHRINCS public key · 48 B';
  await leaf.getByText(keyName, {exact: true}).click();
  return leaf.locator('.canopy-proof-row').filter({hasText: keyName})
    .locator('.canopy-full-hex').textContent();
}

async function waitForActiveProfile(page, profile) {
  await page.locator('#wallet-profile').and(page.getByText(profiles[profile].name, {exact: true})).waitFor();
}
async function waitForActivePolicy(page, policy) {
  await page.locator('#wallet-profile').and(page.getByText(policyNames[policy], {exact: true})).waitFor();
}

async function openProfile(page, profile) {
  await page.getByRole('button', {name: 'Settings'}).click();
  await page.getByRole('button', {name: profiles[profile].open, exact: true}).click();
  await page.getByRole('button', {name: profile === 'v4' ? 'Open policy wallet (v4)' : 'Open Canopy ' + profile, exact: true}).click();
  await page.getByRole('dialog', {name: 'Switch recovery wallet'}).waitFor({state: 'hidden'});
  await waitForActiveProfile(page, profile);
}

async function downloadDescriptors(page, profile) {
  await page.getByRole('button', {name: 'Settings'}).click();
  await page.getByRole('button', {name: 'Export watch-only descriptors'}).click();
  const download = page.waitForEvent('download');
  await page.getByRole('button', {name: 'Download descriptors'}).click();
  const file = await download;
  const filename = profile === 'v4' ? 'canopy-policy-watch-only.txt'
    : profile === 'v3' ? 'canopy-v3-watch-only.txt' : 'canopy-watch-only.txt';
  assert.equal(file.suggestedFilename(), filename);
  const descriptors = (await readFile(await file.path(), 'utf8')).trim().split('\n');
  assert.equal(descriptors.length, await page.locator('#canopy-addresses .canopy-address-row').count());
  assert.ok(descriptors.length >= 40);
  assert.equal(new Set(descriptors).size, descriptors.length);
  await page.getByRole('button', {name: 'Close dialog'}).click();
  return descriptors;
}

function waitForLiveBalance(page, amount) {
  const timeout = coldDiscoveryTimeout;
  const balance = page.locator('#balance').and(page.getByText(amount, {exact: true}));
  return Promise.all([
    balance.waitFor({timeout}),
    page.getByText('Auto-refresh · Block 2,000', {exact: true}).waitFor({timeout})
  ]);
}

async function observeDerivations(page) {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'hardwareConcurrency', {value: 6});
    Object.defineProperty(navigator, 'deviceMemory', {value: 8});
    // Forced helpers and deliberately held messages need time on single-core CI runners.
    const schedule = window.setTimeout.bind(window);
    window.setTimeout = (callback, delay, ...args) => schedule(callback,
      new Error().stack?.includes('/derivation-pool.js:') ? Math.max(delay, 60_000) : delay, ...args);
    const addresses = {};
    const jobs = [];
    const held = [];
    let hold = true;
    let workerId = 0;
    window.derivations = {
      addresses, jobs,
      release() {
        hold = false;
        for (const [worker, data] of held.splice(0)) worker.dispatchEvent(new MessageEvent('message', {data}));
      }
    };
    window.Worker = class extends Worker {
      constructor(url, options) {
        super(url, options);
        const id = ++workerId;
        const pooled = options?.name === 'canopy-derivation';
        const pending = new Map();
        const post = this.postMessage.bind(this);
        this.postMessage = (message, ...args) => {
          if (message.request.op === 'addresses') {
            const {branch, start, count} = message.request;
            pending.set(message.id, {id, branch, start, count});
          }
          post(message, ...args);
        };
        this.addEventListener('message', event => {
          const task = pending.get(event.data.id);
          if (!task || !event.isTrusted) return;
          pending.delete(event.data.id);
          const result = event.data.result;
          if (!pooled) {
            result?.addresses?.forEach((address, offset) => {
              addresses[task.branch + '/' + (task.start + offset)] = address;
            });
          } else {
            jobs.push({...task, ok: result?.ok === true && !!result.cache});
            if (hold) {
              event.stopImmediatePropagation();
              held.push([this, event.data]);
            }
          }
        });
      }
    };
  });
}

async function checkInitialSync() {
  const page = await browser.newPage({viewport: {width: 390, height: 844}, isMobile: true, deviceScaleFactor: 1});
  page.setDefaultTimeout(90_000);
  page.on('pageerror', error => errors.push(error.message));
  try {
    await observeDerivations(page);
    const subscribed = new Set();
    const received = new Map();
    const status = tx => sha(`${tx.txid}:2000:`).toString('hex');
    const putPayment = (address, value, age = 0) => {
      const tx = {...fundingOutput(address, value), time: Math.floor(Date.now() / 1000) - age};
      received.set(scriptHash(address), tx);
      return tx;
    };

    let socket;
    await page.routeWebSocket('**/*', ws => {
      assert.equal(ws.url(), 'wss://shrincsnet.com/electrum-websocket');
      socket = ws;
      ws.onMessage(async message => {
        const calls = JSON.parse(message);
        if (calls.some(call => call.method === 'blockchain.scripthash.subscribe')) {
          const later = await page.evaluate(() => derivations.addresses['0/10']);
          if (later && !received.has(scriptHash(later))) putPayment(later, 20_000, 600);
        }
        ws.send(JSON.stringify(calls.map(({id, method, params}) => {
          const [subject] = params;
          const tx = received.get(subject);
          let result;
          if (method === 'blockchain.block.header') result = subject === 0 ? genesis : activation;
          else if (method === 'blockchain.headers.subscribe') result = {height: 2000, hex: activation};
          else if (method === 'server.ping') result = null;
          else if (method === 'blockchain.scripthash.subscribe') {
            subscribed.add(subject);
            result = tx ? status(tx) : null;
          } else {
            assert.ok(tx, 'Received a funded-address request for an unknown script hash');
            if (method === 'blockchain.scripthash.get_balance') result = {confirmed: tx.value, unconfirmed: 0};
            else if (method === 'blockchain.scripthash.listunspent')
              result = [{tx_hash: tx.txid, tx_pos: 0, height: 2000, value: tx.value}];
            else if (method === 'blockchain.scripthash.get_history') result = [{tx_hash: tx.txid, height: 2000}];
            else assert.fail('Unexpected Electrum command ' + method);
          }
          return {jsonrpc: '2.0', id, result};
        })));
      });
    });
    await page.route('**/*', route => route.request().url().startsWith(url) ? route.continue() : route.abort());
    await page.route('https://mempool.shrincsnet.com/api/**', route => {
      const {pathname} = new URL(route.request().url());
      assert.equal(route.request().method(), 'GET');
      const headers = {'access-control-allow-origin': '*'};
      const json = body => route.fulfill({json: body, headers});
      const plain = body => route.fulfill({body, headers});
      if (pathname === '/api/block-height/0') return plain(sha(sha(Buffer.from(genesis, 'hex'))).reverse().toString('hex'));
      if (pathname === '/api/block-height/1850') return plain(sha(sha(Buffer.from(activation, 'hex'))).reverse().toString('hex'));
      if (pathname === '/api/blocks/tip/hash') return plain(tip);
      if (pathname === '/api/block/' + tip) return json({id: tip, height: 2000});
      if (pathname === '/api/v1/p2mr/tripwire') return json({supported: true, active: true, tripped: false});
      if (pathname === '/api/v1/fees/recommended') return json({fastestFee: 3, halfHourFee: 2, hourFee: 1, minimumFee: 1});
      const tx = [...received.values()].find(tx => pathname === '/api/address/' + tx.address + '/txs');
      assert.ok(tx, 'Unexpected HTTP path ' + pathname);
      return json([{txid: tx.txid, vin: [], vout: [{scriptpubkey: tx.script, value: tx.value}],
        status: {confirmed: true, block_time: tx.time}}]);
    });

    await page.goto(url);
    await page.getByRole('button', {name: 'Create test wallet'}).click();
    await waitForActiveProfile(page, 'v4');
    await page.getByRole('button', {name: 'Receive', exact: true}).click();
    const receive = page.getByRole('dialog', {name: 'Receive test coins'});
    await receive.getByText('Watching this address for incoming test coins.', {exact: true}).waitFor();
    const first = await receive.locator('.address').textContent();
    const subject = scriptHash(first);
    assert.deepEqual([...subscribed], [subject]);
    assert.equal(await receive.getByRole('button', {name: 'New address'}).isDisabled(), true);

    await page.waitForFunction(() => derivations.jobs.length >= 2);
    const jobs = await page.evaluate(() => derivations.jobs);
    assert.ok(new Set(jobs.map(job => job.id)).size >= 2, 'At least two workers must complete real derivations');
    assert.equal(new Set(jobs.map(job => `${job.branch}/${job.start}`)).size, jobs.length);
    assert.ok(jobs.every(job => job.ok && (job.branch !== 0 || job.start !== 0)));
    assert.deepEqual([...subscribed], [subject]);

    const tx = putPayment(first, 120_000);
    socket.send(JSON.stringify({jsonrpc: '2.0', method: 'blockchain.scripthash.subscribe', params: [subject, status(tx)]}));
    const toast = page.locator('#payment-toast');
    await receive.getByText('Received 120,000 sats', {exact: true}).waitFor();
    assert.match(await receive.locator('.receive-payment').textContent(), /· Confirmed\./);
    await receive.locator('#payment-toast').getByText('+120,000 sats', {exact: true}).waitFor();
    if (process.env.CANOPY_SHOTS) {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
      await page.screenshot({path: join(process.env.CANOPY_SHOTS, 'canopy-mobile-first-payment.png'), animations: 'disabled'});
    }
    await toast.getByRole('button', {name: 'Dismiss payment notification'}).click();
    const closeDialog = page.getByRole('button', {name: 'Close dialog'});
    await closeDialog.click();
    const activity = page.locator('#activity-list');
    const firstActivity = activity.getByRole('button', {name: /Received, \+120,000 sats, Confirmed/});
    await firstActivity.waitFor();
    assert.equal(await firstActivity.isDisabled(), true);
    assert.equal(await page.locator('#balance').textContent(), '120,000');
    await page.getByRole('button', {name: 'Send test coins'}).click();
    const send = page.getByRole('dialog', {name: 'Send test coins'});
    await send.getByLabel('Recipient address').fill(originalAddress);
    const amount = send.getByLabel('Amount in sats');
    await amount.fill('10000');
    const review = send.getByRole('button', {name: 'Review transaction'});
    assert.equal(await review.isDisabled(), true);
    await amount.press('Enter');
    assert.equal(await page.getByRole('heading', {name: 'Review transaction'}).isVisible(), false);
    assert.deepEqual([...subscribed], [subject]);

    await page.evaluate(() => derivations.release());
    await page.getByText('Live · Block 2,000', {exact: true}).waitFor({timeout: coldDiscoveryTimeout});
    await review.and(page.locator(':enabled')).waitFor();
    assert.equal(await amount.inputValue(), '10000');
    assert.equal(await toast.isVisible(), false);
    await closeDialog.click();
    assert.equal(await page.locator('#balance').textContent(), '140,000');
    assert.equal(await activity.getByRole('button', {name: /Received,/}).count(), 2);
    assert.equal(await firstActivity.isEnabled(), true);
    await activity.getByRole('button', {name: /Received, \+20,000 sats, Confirmed/}).waitFor();
    assert.equal(await page.locator('#coin-control').getByText('2 unspent', {exact: true}).isVisible(), true);
    const rows = page.locator('#canopy-addresses .canopy-address-row');
    assert.equal(await rows.count(), 51);
    const watched = await rows.evaluateAll(buttons => buttons.map(button => button.dataset.address));
    assert.deepEqual(subscribed, new Set(watched.map(scriptHash)));
    await rows.and(page.getByRole('button', {name: /Receive \/ 30 tb1z/})).waitFor();
    await rows.and(page.getByRole('button', {name: /Change \/ 19 tb1z/})).waitFor();
    const current = rows.and(page.getByRole('button', {name: /Receive \/ 11 tb1z/}));
    assert.equal(await current.getByText('Current', {exact: true}).isVisible(), true);
    assert.deepEqual(await page.evaluate(() => Object.entries(localStorage)
      .filter(([name]) => name.startsWith('shrincsnet-wallet/registry/v1/')).map(([, value]) => JSON.parse(value))),
      [{policy: 'v4', cursors: {v4: [11, 0]}, known: ['v4']}]);
    await page.getByRole('button', {name: 'Receive', exact: true}).click();
    assert.equal(await receive.locator('.address').textContent(), await current.getAttribute('data-address'));
    assert.equal(await toast.isVisible(), false);
  } finally {
    await page.close();
  }
  console.log('Initial sync verified in Chromium. Real parallel derivations, early Electrum payment, and complete discovery.');
}

async function checkCachedSync(page, explorer) {
  const receive = page.getByRole('dialog', {name: 'Receive test coins'});
  const activity = page.locator('#activity-list');
  const coinControl = page.locator('#coin-control');
  const refresh = page.getByRole('button', {name: 'Refresh balance'});
  const toast = page.locator('#payment-toast');
  const closeDialog = page.getByRole('button', {name: 'Close dialog'});
  await page.getByRole('button', {name: 'Receive', exact: true}).click();
  const receiveAddress = await receive.locator('.address').textContent();
  assert.notEqual(receiveAddress, funding.address);
  await closeDialog.click();

  const held = Promise.withResolvers();
  const retry = Promise.withResolvers();
  const signer = Promise.withResolvers();
  explorer.scanGate = held.promise;
  const workerRoute = '**/wallet-worker.js';
  await page.route(workerRoute, async route => {
    await signer.promise;
    await route.continue();
  });
  const addressRequest = /mempool\.shrincsnet\.com\/api\/address\//;
  const scanTimeout = 30_000;
  try {
    await page.setViewportSize({width: 360, height: 780});
    await Promise.all([
      page.waitForRequest(request => request.url().endsWith('/wallet-worker.js'), {timeout: scanTimeout}),
      page.reload({waitUntil: 'domcontentloaded'})
    ]);
    await page.locator('#balance').and(page.getByText('120,000', {exact: true})).waitFor({timeout: 8_000});
    await page.getByText('Saved · Block 2,000', {exact: true}).waitFor();
    await activity.getByRole('button', {name: /Received, \+120,000 sats, Confirmed/}).waitFor();
    await coinControl.getByText('1 unspent', {exact: true}).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
    assert.equal(await toast.isVisible(), false);
    if (process.env.CANOPY_SHOTS) {
      await page.screenshot({path: join(process.env.CANOPY_SHOTS, 'canopy-mobile-cached-sync.png'), fullPage: true});
    }
    await coinControl.getByRole('button', {name: 'Select outputs'}).click();
    const picker = page.getByRole('dialog', {name: 'Select outputs'});
    await picker.getByText('120,000 sats', {exact: true}).waitFor();
    await picker.getByRole('button', {name: 'Close coin selector'}).click();
    await page.getByRole('button', {name: 'Receive', exact: true}).click();
    assert.equal(await receive.locator('.address').textContent(), receiveAddress);
    assert.equal(await receive.getByRole('button', {name: 'New address'}).isDisabled(), true);
    await closeDialog.click();

    await page.getByRole('button', {name: 'Send test coins'}).click();
    const send = page.getByRole('dialog', {name: 'Send test coins'});
    const recipient = send.getByLabel('Recipient address');
    const amount = send.getByLabel('Amount in sats');
    const mode = send.getByLabel('Signing method');
    const review = send.getByRole('button', {name: 'Review transaction'});
    await recipient.fill(originalAddress);
    await amount.fill('50000');
    await mode.selectOption('hybrid');
    assert.equal(await review.isDisabled(), true);
    await amount.press('Enter');
    assert.equal(await page.getByRole('heading', {name: 'Review transaction'}).isVisible(), false);
    assert.equal(await toast.isVisible(), false);
    assert.equal(broadcast, 0);

    const scanStarted = page.waitForRequest(addressRequest, {timeout: scanTimeout});
    signer.resolve();
    await scanStarted;
    assert.equal(await amount.inputValue(), '50000');
    assert.equal(await review.isDisabled(), true);
    if (process.env.CANOPY_SHOTS) {
      await page.screenshot({path: join(process.env.CANOPY_SHOTS, 'canopy-mobile-draft-during-sync.png')});
    }

    held.resolve('fail');
    const retryButton = send.getByRole('button', {name: 'Retry sync'});
    await retryButton.waitFor();
    assert.equal(await page.locator('#sync-detail').getAttribute('title'), 'SHRINCSnet explorer returned HTTP 503.');
    assert.equal(await page.locator('#balance').textContent(), '120,000');
    assert.equal(await activity.getByText('+120,000 sats', {exact: true}).isVisible(), true);
    assert.equal(await coinControl.isVisible(), true);
    assert.equal(await amount.inputValue(), '50000');
    assert.equal(await toast.isVisible(), false);

    explorer.scanGate = retry.promise;
    explorer.additionalFunding = [fundingOutput(receiveAddress, 20_000)];
    await Promise.all([page.waitForRequest(addressRequest, {timeout: scanTimeout}), retryButton.click()]);
    assert.equal(await review.isDisabled(), true);
    retry.resolve();
    await review.and(page.locator(':enabled')).waitFor({timeout: coldDiscoveryTimeout});
    assert.equal(await recipient.inputValue(), originalAddress);
    assert.equal(await amount.inputValue(), '50000');
    assert.equal(await mode.inputValue(), 'hybrid');
    await toast.getByText('+20,000 sats', {exact: true}).waitFor();
    await toast.getByRole('button', {name: 'Dismiss payment notification'}).click();
    await closeDialog.click();
    await waitForLiveBalance(page, '140,000');
    await activity.getByRole('button', {name: /Received, \+20,000 sats, Confirmed/}).waitFor();
    await coinControl.getByText('2 unspent', {exact: true}).waitFor();
  } finally {
    signer.resolve();
    held.resolve();
    retry.resolve();
    await page.unroute(workerRoute);
    explorer.scanGate = undefined;
    explorer.additionalFunding = [];
    await page.setViewportSize({width: 1440, height: 960});
  }
  await refresh.click();
  await waitForLiveBalance(page, '120,000');
}

try {
  await checkInitialSync();
  const page = await browser.newPage({viewport: {width: 1440, height: 960} });
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(90_000);
  let releaseScan;
  const firstScan = new Promise(resolve => { releaseScan = resolve; });
  const explorer = { scanGate: firstScan };
  await mockExplorer(page, undefined, explorer);
  await page.goto(url);
  const create = page.getByRole('button', {name: 'Create test wallet'});
  await create.waitFor();
  if (process.env.CANOPY_SHOTS) {
    await page.screenshot({path: join(process.env.CANOPY_SHOTS, 'canopy-desktop.png'), fullPage: true});
    const mobile = await browser.newPage({viewport: {width: 360, height: 780}, isMobile: true, deviceScaleFactor: 1});
    await mobile.goto(url);
    await mobile.getByRole('button', {name: 'Restore a test wallet'}).waitFor();
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth), 360);
    await mobile.screenshot({path: join(process.env.CANOPY_SHOTS, 'canopy-mobile.png'), fullPage: true});
    await mobile.close();
  }
  await create.click();
  await page.getByRole('heading', {name: 'Wallet overview'}).waitFor();
  await waitForActiveProfile(page, 'v4');
  if (process.env.CANOPY_SHOTS) {
    await page.screenshot({path: join(process.env.CANOPY_SHOTS, 'canopy-one-click.png'), fullPage: true});
  }
  assert.equal(await page.getByRole('dialog').isVisible(), false);
  assert.equal(await page.evaluate(() => localStorage.getItem('shrincsnet-wallet:v1')), null);
  assert.deepEqual(await walletRecord(page), {
    mode: 'demo', extractable: false, hasCiphertext: true,
    fields: ['data', 'id', 'iv', 'key', 'mode', 'version']
  });
  try {
    await page.getByRole('button', {name: 'Receive', exact: true}).click();
    const earlyReceive = page.getByRole('dialog', {name: 'Receive test coins'});
    await earlyReceive.getByText('Your address is ready. Canopy is still scanning for payments.').waitFor();
    assert.equal(await earlyReceive.getByRole('button', {name: 'New address'}).isDisabled(), true);
    const earlyAddress = await earlyReceive.locator('.address').textContent();
    assert.match(earlyAddress, /^tb1z/);
    funding = fundingOutput(earlyAddress);
    await page.getByRole('button', {name: 'Close dialog'}).click();
    await page.getByRole('button', {name: 'Send test coins'}).click();
    const earlySend = page.getByRole('dialog', {name: 'Send test coins'});
    assert.equal(await earlySend.getByRole('button', {name: 'Review transaction'}).isDisabled(), true);
    await page.getByRole('button', {name: 'Close dialog'}).click();
    await page.getByRole('button', {name: 'Faucet', exact: true}).click();
    assert.equal(await page.locator('#wallet-faucet').getAttribute('href'), faucetUrl(earlyAddress));
    await page.getByRole('button', {name: 'Close dialog'}).click();
  } finally {
    releaseScan();
  }
  await page.getByText('120,000', {exact: true}).waitFor({timeout: coldDiscoveryTimeout});
  const toast = page.locator('#payment-toast');
  await toast.getByText('Payment confirmed', {exact: true}).waitFor();
  await toast.getByText('+120,000 sats', {exact: true}).waitFor();
  await toast.getByRole('button', {name: 'Dismiss payment notification'}).click();
  await waitForLiveBalance(page, '120,000');
  await page.getByRole('button', {name: 'Settings'}).click();
  await page.getByRole('button', {name: 'Show recovery phrase'}).click();
  await page.getByText('Reveal 12 recovery words', {exact: true}).click();
  await page.locator('.words li').first().waitFor();
  const words = await page.locator('.words li').allTextContents();
  assert.equal(words.length, 12);
  await page.getByRole('button', {name: 'Close dialog'}).click();
  await checkCachedSync(page, explorer);
  await waitForActiveProfile(page, 'v4');
  assert.equal(await toast.isVisible(), false);
  assert.equal(await page.getByRole('button', {name: 'Unlock wallet'}).isVisible(), false);
  await page.getByRole('button', {name: 'Settings'}).click();
  await page.getByRole('button', {name: 'Show recovery phrase'}).click();
  await page.getByText('Reveal 12 recovery words', {exact: true}).click();
  await page.locator('.words li').first().waitFor();
  assert.deepEqual(await page.locator('.words li').allTextContents(), words);
  await page.getByRole('button', {name: 'Close dialog'}).click();
  await page.getByRole('button', {name: 'Settings'}).click();
  await page.getByRole('button', {name: 'Set wallet password'}).click();

  const password = 'Canopy integration test only';
  await page.getByLabel(/Wallet password/).fill(password);
  await page.getByLabel('Confirm password').fill(password);
  await page.getByRole('button', {name: 'Set wallet password'}).click();
  await page.getByText('Password protection enabled.').waitFor();
  await page.getByRole('heading', {name: 'Wallet overview'}).waitFor();
  const stored = await page.evaluate(() => JSON.stringify(localStorage));
  assert.ok(!stored.includes(words.join(' ')));
  assert.ok(!stored.includes(password));
  assert.deepEqual(await walletRecord(page), {
    mode: 'password', extractable: null, hasCiphertext: true,
    fields: ['id', 'mode', 'value', 'version']
  });
  await waitForLiveBalance(page, '120,000');
  await page.reload();
  await page.getByRole('button', {name: 'Unlock wallet'}).click();
  assert.equal(await page.getByRole('button', {name: 'Faucet', exact: true}).isVisible(), false);
  await page.getByLabel('Wallet password').fill('incorrect password');
  await page.getByRole('button', {name: 'Unlock', exact: true}).click();
  await page.getByRole('alert').filter({hasText: 'Wrong passphrase or damaged saved wallet.'}).waitFor();
  assert.equal(await page.getByRole('heading', {name: 'Wallet overview'}).isVisible(), false);
  await page.getByLabel('Wallet password').fill(password);
  await page.getByRole('button', {name: 'Unlock', exact: true}).click();
  await waitForLiveBalance(page, '120,000');
  await waitForActiveProfile(page, 'v4');
  const keys = [];
  for (const [branch, index] of [[0, 0], [0, 1], [1, 0]])
    keys.push(await showTree(page, branch, index, 'P-521 + SHRINCS'));
  assert.equal(new Set(keys).size, 3);
  assert.ok(keys.every(key => /^[0-9a-f]{96}$/.test(key)));
  const tree = page.locator('#canopy-tree');
  const hybridLeaf = tree.getByRole('tabpanel');
  await hybridLeaf.getByText('Hashstone · P-521 + SHRINCS', {exact: true}).waitFor();
  await hybridLeaf.getByText('Script · 118 B', {exact: true}).waitFor();
  await hybridLeaf.getByText('P-521 public key · 66 B', {exact: true}).waitFor();
  await hybridLeaf.getByText('SHRINCS public key · 48 B', {exact: true}).waitFor();
  await tree.getByText('OP_CHECKSIGVERIFY', {exact: true}).first().waitFor();
  assert.equal(await tree.getByText('OP_DROP', {exact: true}).count(), 0);
  const p521Proof = tree.locator('.canopy-proof-row').filter({hasText: 'P-521 public key · 66 B'});
  await p521Proof.locator('summary').click();
  const p521Key = await p521Proof.locator('.canopy-full-hex').textContent();
  assert.match(p521Key, /^[0-9a-f]{132}$/);
  assert.equal(Number.parseInt(p521Key.slice(0, 2), 16) & 0x7e, 0);
  await tree.getByText('Key derivation · Canopy v4', {exact: true}).click();
  for (const label of ['Schnorr only · BIP32', 'P-521 · libp521/v4 HD', 'SHRINCS · Hardened per address']) {
    await tree.getByText(label, {exact: true}).waitFor();
  }
  await tree.getByText("m/1212433201'/1'/4'/1852'/1/0", {exact: true}).waitFor();
  await page.getByRole('button', {name: 'Receive', exact: true}).click();
  await page.getByRole('img', {name: /QR code/}).locator('svg').waitFor();
  if (process.env.CANOPY_SHOTS) {
    await page.screenshot({path: join(process.env.CANOPY_SHOTS, 'canopy-receive-test.png'), fullPage: true});
    await page.setViewportSize({width: 360, height: 780});
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
    await page.screenshot({path: join(process.env.CANOPY_SHOTS, 'canopy-mobile-receive-test.png'), fullPage: true});
    await page.setViewportSize({width: 1440, height: 960});
  }
  const callerAddress = await page.locator('#wallet-dialog .address').textContent();
  assert.match(callerAddress, /^tb1z/);
  assert.notEqual(callerAddress, funding.address);
  const receiveFaucet = page.getByRole('link', {name: /Open testnet faucet/});
  assert.equal(await receiveFaucet.getAttribute('href'), faucetUrl(callerAddress));
  await page.getByRole('button', {name: 'New address'}).click();
  await page.waitForFunction(old => document.querySelector('#wallet-dialog .address')?.textContent !== old, callerAddress);
  const destination = await page.locator('#wallet-dialog .address').textContent();
  assert.equal(await receiveFaucet.getAttribute('href'), faucetUrl(destination));
  await page.getByRole('button', {name: 'Close dialog'}).click();
  await page.getByRole('button', {name: 'Faucet', exact: true}).click();
  const fallback = page.getByRole('link', {name: 'Open SHRINCSnet faucet', exact: true});
  assert.equal(await fallback.getAttribute('href'), faucetUrl(destination));
  await page.getByText('Canopy couldn’t reach the faucet. Try opening the faucet page.', {exact: true}).waitFor();
  assert.equal(await page.getByRole('button', {name: 'Request test coins', exact: true}).isVisible(), false);
  await page.getByRole('button', {name: 'Close dialog'}).click();
  if (process.env.CANOPY_SHOTS) {
    await page.screenshot({path: join(process.env.CANOPY_SHOTS, 'canopy-wallet-test.png'), fullPage: true});
    await page.setViewportSize({width: 360, height: 780});
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
    await page.screenshot({path: join(process.env.CANOPY_SHOTS, 'canopy-mobile-wallet-test.png'), fullPage: true});
    await page.setViewportSize({width: 1440, height: 960});
  }

  const descriptors = await downloadDescriptors(page, 'v4');
  for (const descriptor of descriptors) {
    const parsed = descriptor.match(/^mr\(\{pk\(([0-9a-f]{64})\),raw\(42([0-9a-f]{132})ad30([0-9a-f]{96})d2\)\}\)#[a-z0-9]{8}$/);
    assert.ok(parsed, 'A v4 watch descriptor must commit to both signing paths');
    assert.notEqual(parsed[1], parsed[2]);
    assert.notEqual(parsed[2], parsed[3]);
  }
  assert.ok(descriptors[0].includes(keys[0]));
  assert.ok(descriptors[1].includes(keys[1]));
  assert.ok(descriptors.some(descriptor => descriptor.includes(keys[2])));
  assert.ok(descriptors.some(descriptor => descriptor.includes(p521Key)));
  for (const mode of ['schnorr', 'hybrid']) {
    await page.getByRole('button', {name: 'Send test coins'}).click();
    await page.getByLabel('Recipient address').fill(mode === 'hybrid' ? destination.toUpperCase() : destination);
    await page.getByLabel('Amount in sats').fill('50000');
    const signing = page.getByLabel('Signing method');
    assert.equal(await signing.inputValue(), 'hybrid');
    assert.deepEqual(await signing.locator('option').evaluateAll(options => options.map(option => option.value).sort()),
      ['hybrid', 'p521-shrincs', 'schnorr', 'schnorr-shrincs']);
    if (mode === 'schnorr') await signing.selectOption(mode);
    await page.getByRole('button', {name: 'Review transaction'}).click();
    await page.getByRole('heading', {name: 'Review transaction'}).waitFor();
    await page.locator('.review').getByText(mode === 'hybrid' ? 'P-521 + SHRINCS' : 'Schnorr only', {exact: true}).waitFor();
    assert.equal(broadcast, 0);
    if (mode === 'schnorr') {
      await page.getByText('Partially signed transaction (PSBT)', {exact: true}).click();
      const unsignedDownload = page.waitForEvent('download');
      await page.getByRole('button', {name: 'Download unsigned PSBT'}).click();
      const unsigned = (await readFile(await (await unsignedDownload).path(), 'utf8')).trim();
      assert.match(unsigned, /^cHNidP/);
      await page.getByRole('button', {name: 'Import signed PSBT'}).click();
      await page.getByLabel('Base64 PSBT').fill(unsigned);
      await page.getByRole('button', {name: 'Verify signed PSBT'}).click();
      await page.getByRole('alert').filter({ hasText: /needs a signature/ }).waitFor();
      const signed = await page.evaluate(async ({destination, funding, budget}) => {
        const { invoke } = await import('./engine.js');
        return invoke({
          op: 'sign', address: destination, amount: 50_000, rate: 2, mode: 'schnorr', changeIndex: 0,
          coins: [{ txid: funding.txid, raw: funding.raw, value: budget, branch: 0, index: 0, vout: 0 }]
        });
      }, { destination, funding, budget });
      await page.getByLabel('Base64 PSBT').fill(signed.psbt);
      await page.getByRole('button', {name: 'Verify signed PSBT'}).click();
    } else {
      await page.getByRole('button', {name: 'Sign transaction'}).click();
    }
    await page.getByRole('heading', {name: 'Transaction signed'}).waitFor();
    if (mode === 'hybrid') {
      await page.locator('#wallet-dialog').getByText('Signed via the P-521 + SHRINCS path.', {exact: true}).waitFor();
      await page.locator('#wallet-dialog')
        .getByText('Broadcasting a Hashstone spend requires a node that supports the Hashstone P-521 draft.', {exact: false})
        .waitFor();
    }
    await page.locator('#wallet-dialog').getByRole('button', {name: 'Inspect witness', exact: true}).click();
    const witness = page.locator('#canopy-inspector');
    const pathLabel = mode === 'hybrid' ? 'P2MR · P-521 + SHRINCS' : 'P2MR script path';
    await witness.getByText(pathLabel, {exact: true}).first().waitFor();
    if (mode === 'hybrid') {
      const stack = witness.locator('.canopy-stack-item > summary');
      assert.deepEqual(await stack.locator('strong').allTextContents(), ['SHRINCS signature', 'P-521 signature', 'Tapscript', 'Control block']);
      for (const [index, bytes] of ['5,777 B', '132 B', '118 B', '33 B'].entries()) {
        await stack.nth(index).getByText(bytes, {exact: true}).waitFor();
      }
      await page.setViewportSize({width: 360, height: 780});
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
      if (process.env.CANOPY_SHOTS) {
        await witness.getByRole('heading', {name: 'Witness stack', exact: true}).scrollIntoViewIfNeeded();
        await page.screenshot({path: join(process.env.CANOPY_SHOTS, 'canopy-v4-hybrid-witness-mobile.png'), animations: 'disabled'});
      }
      await page.setViewportSize({width: 1440, height: 960});
    }
    await page.getByRole('button', {name: 'Close witness inspector'}).click();
    assert.equal(broadcast, 0);
    if (mode === 'schnorr') {
      const signedDownload = page.waitForEvent('download');
      await page.getByRole('button', {name: 'Download signed PSBT'}).click();
      const signedPsbt = (await readFile(await (await signedDownload).path(), 'utf8')).trim();
      assert.match(signedPsbt, /^cHNidP/);
      await page.getByRole('button', {name: 'Close dialog'}).click();
      await page.getByRole('dialog').waitFor({state: 'hidden'});
    } else {
      await page.getByRole('button', {name: 'Broadcast test transaction'}).click();
      await page.getByRole('heading', {name: 'Transaction submitted'}).waitFor();
      assert.equal(broadcast, 1);
    }
  }
  const recovered = await browser.newPage();
  recovered.setDefaultTimeout(90_000);
  recovered.on('pageerror', error => errors.push(error.message));
  const originalFunding = fundingOutput(originalAddress);
  const v2Funding = fundingOutput(v2Vector.outputs[0].address, 80_000);
  const v3Funding = fundingOutput(v3Vector.outputs[0].address, 90_000);
  const v4Funding = fundingOutput(v4Vector.outputs[0].address, 95_000);
  const recoveredExplorer = {additionalFunding: [v2Funding, v3Funding, v4Funding]};
  await mockExplorer(recovered, originalFunding, recoveredExplorer);
  await recovered.goto(url);
  await recovered.getByRole('button', {name: 'Restore a test wallet'}).click();
  await recovered.getByLabel('Your 12 recovery words').fill(words.join(' '));
  assert.equal(await recovered.getByLabel('Wallet profile').inputValue(), 'v4');
  await recovered.getByRole('button', {name: 'Restore wallet', exact: true}).click();
  await recovered.getByRole('heading', {name: 'Wallet overview'}).waitFor();
  const restoredAddress = await recovered.evaluate(async () => {
    const { invoke } = await import('./engine.js');
    return (await invoke({op: 'addresses', branch: 0, start: 0, count: 1})).addresses[0];
  });
  assert.equal(restoredAddress, funding.address);
  const recoveredStorage = await recovered.evaluate(() => JSON.stringify(localStorage));
  assert.ok(!recoveredStorage.includes(words.join(' ')));
  await recovered.reload();
  await recovered.getByRole('heading', {name: 'Wallet overview'}).waitFor();
  assert.equal((await walletRecord(recovered)).mode, 'demo');
  await recovered.getByRole('button', {name: 'Settings'}).click();
  await recovered.getByRole('button', {name: 'Close wallet'}).click();
  await recovered.getByRole('button', {name: 'Reopen test wallet'}).click();
  await recovered.getByRole('heading', {name: 'Wallet overview'}).waitFor();
  await recovered.getByRole('button', {name: 'Settings'}).click();
  await recovered.getByRole('button', {name: 'Remove wallet from browser'}).click();
  await recovered.getByRole('button', {name: 'Remove wallet', exact: true}).click();
  await recovered.getByRole('button', {name: 'Create test wallet'}).waitFor();
  assert.equal(await walletRecord(recovered), null);
  await recovered.reload();
  await recovered.getByRole('button', {name: 'Create test wallet'}).waitFor();
  const initialSave = await recovered.evaluate(async phrase => {
    const vault = await import('./demo-vault.js');
    const attempts = await Promise.allSettled([vault.save(phrase), vault.save(phrase)]);
    return attempts.map(attempt => attempt.status).sort();
  }, legacyVector.mnemonic);
  assert.deepEqual(initialSave, ['fulfilled', 'rejected']);
  await recovered.reload();
  await waitForActiveProfile(recovered, 'v1');
  await waitForLiveBalance(recovered, '120,000');
  await recovered.locator('#canopy-addresses').getByRole('button', {name: new RegExp('Receive / 0 ' + originalAddress)}).waitFor();
  assert.equal(await showTree(recovered, 0, 0), legacyVector.outputs[0].shrincsScript.slice(-98, -2));
  const originalTree = recovered.locator('#canopy-tree');
  await originalTree.getByRole('tabpanel').getByText('Address tag · 32 B', {exact: true}).waitFor();
  const switchScan = Promise.withResolvers();
  recoveredExplorer.scanGate = switchScan.promise;
  try {
    await openProfile(recovered, 'v2');
    assert.equal(await recovered.locator('#balance').textContent(), '—');
    assert.equal(await recovered.locator('#activity-list .activity-row').count(), 0);
    assert.equal(await recovered.locator('#coin-control').isVisible(), false);
  } finally {
    recoveredExplorer.scanGate = undefined;
    switchScan.resolve();
  }
  await recovered.reload();
  await waitForActiveProfile(recovered, 'v2');
  await waitForLiveBalance(recovered, '80,000');
  assert.equal(await recovered.locator('#canopy-addresses').getByRole('button', {name: new RegExp('Receive / 0 ' + originalAddress)}).count(), 0);
  const v2Key = await showTree(recovered, 0, 0);
  assert.equal(v2Key, v2Vector.outputs[0].shrincsScript.slice(2, -2));
  await recovered.locator('#canopy-tree').getByText('Script · 50 B', {exact: true}).waitFor();
  const v2Descriptors = await downloadDescriptors(recovered, 'v2');
  assert.ok(v2Descriptors.every(descriptor => /^mr\(\{pk\([0-9a-f]{64}\),shrincs\([0-9a-f]{96}\)\}\)#[a-z0-9]{8}$/.test(descriptor)));
  assert.ok(v2Descriptors[0].includes(v2Key));
  await recovered.getByRole('button', {name: 'Send test coins'}).click();
  const v2Signing = recovered.getByLabel('Signing method');
  assert.deepEqual(await v2Signing.locator('option').evaluateAll(options => options.map(option => option.value).sort()), ['schnorr', 'shrincs']);
  await v2Signing.selectOption('shrincs');
  await recovered.getByLabel('Recipient address').fill(originalAddress);
  await recovered.getByLabel('Amount in sats').fill('10000');
  await recovered.getByRole('button', {name: 'Review transaction'}).click();
  await recovered.getByRole('button', {name: 'Sign transaction'}).click();
  await recovered.getByRole('heading', {name: 'Transaction signed'}).waitFor();
  await recovered.locator('#wallet-dialog').getByRole('button', {name: 'Inspect witness', exact: true}).click();
  await recovered.locator('#canopy-inspector summary').getByText('Stateless SHRINCS signature', {exact: true}).waitFor();
  await recovered.getByRole('button', {name: 'Close witness inspector'}).click();
  await recovered.getByRole('button', {name: 'Close dialog'}).click();
  await openProfile(recovered, 'v3');
  await waitForLiveBalance(recovered, '90,000');
  assert.equal(await showTree(recovered, 0, 0, 'Schnorr + SHRINCS'), v3Vector.outputs[0].shrincsScript.slice(70, -2));
  const v3Tree = recovered.locator('#canopy-tree');
  const schnorrProof = v3Tree.locator('.canopy-proof-row').filter({hasText: 'Schnorr public key · 32 B'});
  await schnorrProof.getByText('Schnorr public key · 32 B', {exact: true}).click();
  assert.equal(await schnorrProof.locator('.canopy-full-hex').textContent(), v3Vector.outputs[0].shrincsScript.slice(2, 66));
  await v3Tree.getByText('Key derivation · Canopy v3', {exact: true}).click();
  await v3Tree.getByText(v3Vector.outputs[0].hybridSchnorrPath, {exact: true}).waitFor();
  await openProfile(recovered, 'v4');
  await waitForLiveBalance(recovered, '95,000');
  assert.equal(await showTree(recovered, 0, 0, 'P-521 + SHRINCS', 'Canopy v4 · Everyday'),
    v4Vector.outputs[0].shrincsScript.slice(138, -2));
  const v4Tree = recovered.locator('#canopy-tree');
  const v4Leaf = v4Tree.getByRole('tabpanel');
  await v4Leaf.getByText('Hashstone · P-521 + SHRINCS', {exact: true}).waitFor();
  await v4Leaf.getByText('Script · 118 B', {exact: true}).waitFor();
  const v4P521 = v4Tree.locator('.canopy-proof-row').filter({hasText: 'P-521 public key · 66 B'});
  await v4P521.locator('summary').click();
  assert.equal(await v4P521.locator('.canopy-full-hex').textContent(), v4Vector.outputs[0].shrincsScript.slice(2, 134));
  await v4Tree.getByText('Key derivation · Canopy v4', {exact: true}).click();
  for (const path of [v4Vector.outputs[0].schnorrPath, v4Vector.outputs[0].p521Path, v4Vector.outputs[0].shrincsPath]) {
    await v4Tree.getByText(path, {exact: true}).waitFor();
  }
  const v4Descriptors = await downloadDescriptors(recovered, 'v4');
  assert.ok(v4Descriptors.some(descriptor =>
    /^mr\(\{pk\([0-9a-f]{64}\),raw\(42[0-9a-f]{132}ad30[0-9a-f]{96}d2\)\}\)#[a-z0-9]{8}$/.test(descriptor)));
  assert.ok(v4Descriptors.some(descriptor =>
    descriptor.includes(v4Vector.outputs[0].shrincsScript.slice(138, -2)) &&
    descriptor.includes(v4Vector.outputs[0].shrincsScript.slice(2, 134))));
  assert.ok(v4Descriptors.some(descriptor => /^mr\(raw\(42[0-9a-f]{132}ad30[0-9a-f]{96}d2\)\)#[a-z0-9]{8}$/.test(descriptor)));
  assert.ok(v4Descriptors.some(descriptor =>
    /^mr\(\{raw\(20[0-9a-f]{64}ad30[0-9a-f]{96}d2\),raw\(42[0-9a-f]{132}ad30[0-9a-f]{96}d2\)\}\)#[a-z0-9]{8}$/.test(descriptor)));
  assert.ok(v4Descriptors.some(descriptor => /^mr\(raw\(20[0-9a-f]{64}ad30[0-9a-f]{96}d2\)\)#[a-z0-9]{8}$/.test(descriptor)));
  if (process.env.CANOPY_SHOTS) {
    await v4Tree.screenshot({path: join(process.env.CANOPY_SHOTS, 'canopy-v4-hashstone-proof.png')});
  }

  await recovered.getByRole('button', {name: 'Policy', exact: true}).click();
  const policyDialog = recovered.getByRole('dialog', {name: 'Wallet policy'});
  const v5Card = policyDialog.locator('.policy-card').filter({hasText: policyNames.v5});
  await v5Card.getByRole('button', {name: 'Use for next receive & change', exact: true}).click();
  await policyDialog.waitFor({state: 'hidden'});
  await waitForActivePolicy(recovered, 'v5');
  const v5Address = await recovered.evaluate(async () => {
    const { invoke } = await import('./engine.js');
    return (await invoke({op: 'addresses', policy: 'v5', branch: 0, start: 0, count: 1})).addresses[0];
  });
  await waitForLiveBalance(recovered, '95,000');
  await recovered.locator('#canopy-addresses').getByRole('button', {name: new RegExp('Receive / 0 ' + v5Address)}).click();
  const v5Tree = recovered.locator('#canopy-tree');
  const v5Paths = v5Tree.getByRole('tablist', {name: 'Spend paths'});
  await v5Paths.waitFor();
  const v5Tabs = v5Paths.getByRole('tab');
  assert.equal(await v5Tabs.count(), 1);
  assert.equal(await v5Tabs.first().getAttribute('aria-label'), 'P-521 + SHRINCS');
  await v5Tabs.first().click();
  await v5Tree.getByRole('tabpanel').getByText('Hashstone · P-521 + SHRINCS', {exact: true}).waitFor();
  await v5Tree.getByText('Key derivation · Canopy v5', {exact: true}).click();
  await v5Tree.getByText("m/1212433201'/1'/4'/1853'/0/0", {exact: true}).waitFor();
  await recovered.getByRole('button', {name: 'Receive', exact: true}).click();
  const v5Receive = recovered.getByRole('dialog', {name: 'Receive test coins'});
  assert.equal(await v5Receive.locator('.address').textContent(), v5Address);
  await v5Receive.getByText('Receiving policy · Canopy v5 · No-secp high assurance', {exact: true}).waitFor();
  await recovered.getByRole('button', {name: 'Close dialog'}).click();
  await recovered.reload();
  await waitForActivePolicy(recovered, 'v5');
  await waitForLiveBalance(recovered, '95,000');

  await openProfile(recovered, 'v1');
  await waitForLiveBalance(recovered, '120,000');
  await recovered.locator('#canopy-addresses').getByRole('button', {name: new RegExp('Receive / 0 ' + originalAddress)}).waitFor();
  await recovered.evaluate(() => new Promise((resolve, reject) => {
    const request = indexedDB.open('shrincsnet-wallet', 1);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction('vault', 'readwrite');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); reject(tx.error); };
      tx.objectStore('vault').put({ version: 42 }, 'wallet');
    };
  }));
  await recovered.reload();
  await recovered.getByText('The saved test wallet is damaged.', {exact: true}).waitFor();
  assert.equal(await recovered.getByRole('button', {name: 'Create test wallet'}).isVisible(), false);
  await recovered.getByRole('button', {name: 'Settings'}).click();
  await recovered.getByRole('button', {name: 'Remove wallet from browser'}).click();
  await recovered.getByRole('button', {name: 'Remove wallet', exact: true}).click();
  await recovered.getByRole('button', {name: 'Create test wallet'}).waitFor();
  await recovered.close();
  const legacy = await browser.newPage();
  await mockExplorer(legacy, originalFunding);
  await legacy.goto(url);
  await legacy.evaluate(async ({ words, password }) => {
    const vault = await import('./vault.js');
    await vault.save(words.join(' '), password);
  }, {words: legacyVector.mnemonic.split(' '), password});
  await legacy.reload();
  await legacy.getByRole('button', {name: 'Unlock wallet'}).click();
  await legacy.getByLabel('Wallet password').fill(password);
  await legacy.getByRole('button', {name: 'Unlock', exact: true}).click();
  await legacy.getByRole('heading', {name: 'Wallet overview'}).waitFor();
  await waitForActiveProfile(legacy, 'v1');
  await waitForLiveBalance(legacy, '120,000');
  await legacy.locator('#canopy-addresses').getByRole('button', {name: new RegExp('Receive / 0 ' + originalAddress)}).waitFor();
  await legacy.getByRole('button', {name: 'Settings'}).click();
  await legacy.getByRole('button', {name: 'Lock wallet'}).click();
  await legacy.getByRole('button', {name: 'Unlock wallet'}).waitFor();
  assert.equal(await legacy.locator('#balance').textContent(), '—');
  assert.equal(await legacy.locator('#activity-list .activity-row').count(), 0);
  assert.equal(await legacy.locator('#coin-control').isVisible(), false);
  await legacy.getByRole('button', {name: 'Settings'}).click();
  await legacy.getByRole('button', {name: 'Remove wallet from browser'}).click();
  await legacy.getByRole('button', {name: 'Remove wallet', exact: true}).click();
  await legacy.getByRole('button', {name: 'Create test wallet'}).waitFor();
  await legacy.reload();
  await legacy.getByRole('button', {name: 'Create test wallet'}).waitFor();
  assert.equal(await legacy.getByRole('heading', {name: 'Wallet overview'}).isVisible(), false);
  await legacy.close();
  const temporary = await browser.newPage();
  await temporary.addInitScript(() => {
    IDBFactory.prototype.open = () => { throw new DOMException('Storage blocked', 'SecurityError'); };
  });
  await mockExplorer(temporary);
  await temporary.goto(url);
  await temporary.getByText('Browser storage is unavailable.', {exact: false}).waitFor();
  await temporary.getByRole('button', {name: 'Restore a test wallet'}).click();
  await temporary.getByLabel('Your 12 recovery words').fill(legacyVector.mnemonic);
  await temporary.getByLabel('Wallet profile').selectOption('v1');
  await temporary.getByRole('button', {name: 'Restore wallet', exact: true}).click();
  await temporary.getByText('Session only', {exact: false}).waitFor();
  await temporary.reload();
  await temporary.getByRole('button', {name: 'Create test wallet'}).waitFor();
  await temporary.close();
  assert.deepEqual(errors, []);
  console.log('Canopy Chromium integration passed with v1-v7 recovery, policy rotation, watch exports, v4-v7 leaves, manual coin control, and one mocked broadcast.');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
