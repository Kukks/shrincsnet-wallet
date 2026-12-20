import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const modulePath = process.env.WALLET_PLAYWRIGHT_MODULE;
const { chromium } = await import(modulePath ? pathToFileURL(resolve(modulePath)).href : 'playwright');
const root = resolve(process.argv[2] ?? 'dist');
const prefix = '/shrincsnet-wallet/';
const types = {'.wasm': 'application/wasm', '.js': 'application/javascript', '.mjs': 'application/javascript',
  '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html'};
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

const fixtureWords = 'abandon '.repeat(11) + 'about';
const address = 'tb1zfq503eduzpnuzw3d4sqj8wagfaxq22hju9gxlssp6za4ej7z7q7qupy0yc';
const genesis = '0100000000000000000000000000000000000000000000000000000000000000000000003ba3edfd7a7b12b27ac72c3e67768f617fc81bc3888a51323a9fb8aa4b1e5e4a008f4d5fae77031e8ad22203';
const activation = '0000002083fd5fc455f8beda229b9aae1b9ef88c7630f82d0c3b996aa6ce84de8601000058315e0dec52fb339ad2bcba83066002d9a6baefe14f9be642885dc5d9fd05f83a8a1c6bae77031ed2113800';
const tip = 'f'.repeat(64);
const sha = bytes => createHash('sha256').update(bytes).digest();
const txidFor = hex => sha(sha(Buffer.from(hex, 'hex'))).reverse().toString('hex');
const script = '52204828f8e5bc1067c13a2dac0123bba84f4c052af2e1506fc201d0bb5ccbc2f03c';
const subject = sha(Buffer.from(script, 'hex')).reverse().toString('hex');
const funding = [100_000, 40_000, 25_000].map((value, i) => {
  const amount = Buffer.alloc(8);
  amount.writeBigUInt64LE(BigInt(value));
  const raw = '0200000001' + String(i + 1).repeat(64) + '0100000000ffffffff01' +
    amount.toString('hex') + '22' + script + '00000000';
  return {value, raw, txid: txidFor(raw), height: i < 2 ? 2000 : 0};
});
const status = sha(funding.map(row => row.txid + ':' + row.height + ':').join('')).toString('hex');

function reply(method, params) {
  if (method === 'blockchain.block.header') return params[0] === 0 ? genesis : activation;
  if (method === 'blockchain.headers.subscribe') return {height: 2000, hex: activation};
  if (method === 'server.ping') return null;
  if (method === 'blockchain.scripthash.subscribe') return params[0] === subject ? status : null;
  assert.equal(params[0], subject);
  if (method === 'blockchain.scripthash.get_balance') return {confirmed: 140_000, unconfirmed: 25_000};
  if (method === 'blockchain.scripthash.listunspent')
    return funding.map(row => ({tx_hash: row.txid, tx_pos: 0, value: row.value, height: row.height}));
  if (method === 'blockchain.scripthash.get_history')
    return funding.map(row => ({tx_hash: row.txid, height: row.height}));
  assert.fail('Unexpected Electrum command ' + method);
}

const browser = await chromium.launch({executablePath: process.env.CANOPY_CHROMIUM});
try {
  const url = 'http://127.0.0.1:' + server.address().port + prefix;
  const page = await browser.newPage({viewport: {width: 1440, height: 900}});
  page.setDefaultTimeout(90_000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.routeWebSocket('**/*', ws => {
    assert.equal(ws.url(), 'wss://shrincsnet.com/electrum-websocket');
    ws.onMessage(message => {
      ws.send(JSON.stringify(JSON.parse(message).map(call => ({
        jsonrpc: '2.0', id: call.id, result: reply(call.method, call.params)
      }))));
    });
  });
  await page.route('**/*', route => {
    const request = route.request();
    assert.equal(request.method(), 'GET');
    if (request.url().startsWith(url)) return route.continue();
    const endpoint = new URL(request.url());
    assert.equal(endpoint.origin, 'https://mempool.shrincsnet.com');
    const path = endpoint.pathname;
    const headers = {'access-control-allow-origin': '*'};
    const plain = body => route.fulfill({body, headers});
    const json = body => route.fulfill({json: body, headers});
    if (path === '/api/block-height/0') return plain(txidFor(genesis));
    if (path === '/api/block-height/1850') return plain(txidFor(activation));
    if (path === '/api/blocks/tip/hash') return plain(tip);
    if (path === '/api/block/' + tip) return json({id: tip, height: 2000});
    if (path === '/api/v1/p2mr/tripwire') return json({active: true, supported: true, tripped: false});
    if (path === '/api/v1/fees/recommended') return json({fastestFee: 3, halfHourFee: 2, hourFee: 1, minimumFee: 1});
    if (path === '/api/address/' + address + '/txs') return json(funding.map(row => ({
      txid: row.txid, status: {confirmed: Boolean(row.height), block_time: 1_798_000_000},
      vin: [], vout: [{scriptpubkey: script, value: row.value}]
    })));
    const prevout = funding.find(row => path === '/api/tx/' + row.txid + '/hex');
    if (prevout) return plain(prevout.raw);
    assert.fail('Unexpected HTTP path ' + path);
  });

  const shots = process.env.CANOPY_SHOTS;
  await page.goto(url);
  await page.getByRole('button', {name: 'Restore a test wallet'}).click();
  await page.getByLabel('Your 12 recovery words').fill(fixtureWords);
  await page.getByLabel('Wallet profile').selectOption('v1');
  await page.getByRole('button', {name: 'Restore wallet', exact: true}).click();
  const card = page.getByRole('complementary', {name: 'Coin control'});
  await card.getByText('3 unspent', {exact: true}).waitFor();
  if (shots) await page.screenshot({path: join(shots, 'canopy-coin-dashboard.png'), fullPage: true});
  await card.getByRole('button', {name: 'Select outputs'}).click();
  const picker = page.getByRole('dialog', {name: 'Select outputs'});
  const large = picker.getByRole('checkbox', {name: /100,000 sats/});
  const small = picker.getByRole('checkbox', {name: /40,000 sats/});
  const pending = picker.getByRole('checkbox', {name: /25,000 sats/});
  assert.equal(await pending.isDisabled(), true);
  await large.check();
  await small.check();
  await picker.getByRole('status').getByText('140,000 sats', {exact: true}).waitFor();
  if (shots) await page.screenshot({path: join(shots, 'canopy-coin-picker-desktop.png')});
  await page.setViewportSize({width: 390, height: 844});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  if (shots) await page.screenshot({path: join(shots, 'canopy-coin-picker-mobile.png')});
  await page.setViewportSize({width: 1440, height: 900});
  await picker.getByRole('button', {name: 'Use 2 outputs'}).click();
  await card.getByRole('button', {name: 'Send selected'}).click();
  await page.getByLabel('Recipient address').fill(address);
  await page.getByLabel('Amount in sats').fill('10000');
  await page.getByRole('button', {name: 'Review transaction'}).click();
  const w = page.locator('#wallet-dialog');
  await w.getByText('Manually selected inputs (2)').click();
  for (const row of funding.slice(0, 2)) await w.getByText(row.txid + ':0', {exact: true}).waitFor();
  assert.equal(await w.getByText(funding[2].txid + ':0', {exact: true}).count(), 0);
  await w.getByRole('button', {name: 'Sign transaction'}).click();
  await w.getByRole('button', {name: 'Inspect witness', exact: true}).click();
  const inspector = page.getByRole('dialog', {name: 'Transaction witness'});
  await inspector.getByText('P2MR script path', {exact: true}).nth(1).waitFor();
  await inspector.getByText('P2MR script path', {exact: true}).nth(1).click();
  for (const row of funding.slice(0, 2)) await inspector.getByText(row.txid + ':0', {exact: true}).waitFor();
  await inspector.getByRole('button', {name: 'Close witness inspector'}).click();
  await w.getByRole('button', {name: 'Close dialog'}).click();

  await page.getByRole('button', {name: 'Send test coins', exact: true}).click();
  await w.getByRole('button', {name: 'Choose outputs'}).click();
  await picker.getByRole('button', {name: 'Clear selection'}).click();
  await picker.getByRole('checkbox', {name: 'Allow unconfirmed inputs'}).check();
  await pending.check();
  await picker.getByRole('button', {name: 'Use 1 output'}).click();
  await page.getByLabel('Recipient address').fill(address);
  await page.getByLabel('Amount in sats').fill('35000');
  await w.getByRole('button', {name: 'Review transaction'}).click();
  await w.getByRole('alert').filter({hasText: 'The selected coins cannot cover the amount and fee.'}).waitFor();
  await page.getByRole('checkbox', {name: 'Send maximum from selected outputs'}).check();
  await w.getByRole('button', {name: 'Review transaction'}).click();
  await w.getByText('This payment uses 1 unconfirmed input.', {exact: true}).waitFor();
  await w.getByText('Manually selected inputs (1)').click();
  await w.getByText(funding[2].txid + ':0', {exact: true}).waitFor();
  assert.equal(await w.getByText(funding[0].txid + ':0', {exact: true}).count(), 0);
  const [payment, fee] = (await w.locator('.review dd').allTextContents()).slice(0, 2)
    .map(value => Number(value.replace(/[^0-9]/g, '')));
  assert.ok(payment > 0 && fee > 0);
  assert.equal(payment + fee, 25_000);
  await w.getByRole('button', {name: 'Edit payment'}).click();
  assert.equal(await w.getByRole('checkbox', {name: 'Send maximum from selected outputs'}).isChecked(), true);
  await w.getByRole('button', {name: 'Choose outputs'}).click();
  await picker.getByRole('button', {name: 'Use automatic selection'}).click();
  await w.getByText('Automatic input selection', {exact: true}).waitFor();
  assert.deepEqual(errors, []);
  console.log('Coin control verified in Chromium. Exact selected inputs, witness, unconfirmed opt-in, send max, and automatic selection.');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
