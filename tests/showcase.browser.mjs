import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const path = process.env.WALLET_PLAYWRIGHT_MODULE;
const { chromium } = await import(path ? pathToFileURL(resolve(path)).href : 'playwright');
const root = resolve(process.argv[2] ?? 'dist');
const prefix = '/shrincsnet-wallet/';
const types = {
  '.wasm': 'application/wasm', '.js': 'application/javascript', '.mjs': 'application/javascript',
  '.json': 'application/json', '.css': 'text/css', '.svg': 'image/svg+xml', '.html': 'text/html'
};

const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  const file = resolve(root, pathname === prefix ? 'index.html' : pathname.slice(prefix.length));
  if (!pathname.startsWith(prefix) || relative(root, file).startsWith('..')) {
    res.writeHead(404).end();
    return;
  }
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(data);
  } catch {
    res.writeHead(404).end();
  }
});

await new Promise(ready => server.listen(0, '127.0.0.1', ready));
const url = 'http://127.0.0.1:' + server.address().port + prefix;
const browser = await chromium.launch({ executablePath: process.env.CANOPY_CHROMIUM });
const failures = [];
const shots = process.env.CANOPY_SHOWCASE_SHOTS;
const smokeWords = 'abandon '.repeat(11) + 'about';

try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 } });
  page.on('pageerror', error => failures.push(error.message));
  page.setDefaultTimeout(45000);
  await page.addInitScript(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      value: async value => { window.copiedHex = value; }
    });
  });
  await page.route('**/*', route =>
    route.request().url().startsWith(url) ? route.continue() : route.abort());
  await page.goto(url);

  const first = await page.evaluate(async words => {
    const { invoke } = await import('./engine.js');
    const { renderShowcase } = await import('./showcase.js');
    const { renderDashboard } = await import('./dashboard.js');
    const { renderCoinControl } = await import('./coins.js');
    const { restore } = await import('./controller.js');
    const session = await restore(words);
    const watched = [];
    for (const branch of [0, 1]) {
      const result = await invoke({ op: 'addresses', branch, start: 0, count: 20 });
      for (const [index, address] of result.addresses.entries()) {
        watched.push({
          branch, index, address, phase: branch === 0 && index === 0 ? 'receive' : 'lookahead',
          current: branch === 0 && index === 0, confirmed: 0, pending: 0
        });
      }
    }
    const txid = '11'.repeat(32);
    const confirmedId = 'a4'.repeat(32);
    const snapshot = {
      id: session.id, address: watched[0].address, watched, pending: 100000,
      spendable: 180000, mempoolSpendable: 100000,
      coins: [
        { txid: confirmedId, vout: 0, value: 180000, confirmed: true, branch: 0, index: 1, address: watched[1].address },
        { txid, vout: 0, value: 100000, confirmed: false, branch: 0, index: 0, address: watched[0].address }
      ],
      activity: [
        { txid, delta: 100000, confirmed: false },
        { txid: '22'.repeat(32), delta: null, confirmed: false },
        { txid: confirmedId, delta: 180000, confirmed: true, time: 1800000000 }
      ]
    };
    document.querySelector('#welcome').hidden = true;
    document.querySelector('#dashboard').hidden = false;
    document.querySelector('#chain-status').textContent = 'SHRINCSnet test fixture';
    renderDashboard(snapshot);
    renderCoinControl(snapshot);
    renderShowcase(snapshot);
    window.fixtureSnapshot = snapshot;
    const tree = await invoke({ op: 'tree', branch: 0, index: 0 });
    return { tree, destination: watched[1].address };
  }, smokeWords);

  const tree = page.locator('#canopy-tree');
  const paths = tree.getByRole('tablist', { name: 'Spend paths' });
  const tabs = first.tree.leaves.map(({ name }) => paths.getByRole('tab', { name, exact: true }));
  const panel = tree.getByRole('tabpanel');
  const proof = panel.locator('.canopy-leaf-evidence');
  const proofToggle = proof.locator(':scope > summary');
  await tabs[0].waitFor();
  assert.equal(await tabs[0].getAttribute('aria-selected'), 'true');
  for (const opcode of ['OP_CHECKSIG', 'OP_CHECKSIGVERIFY', 'OP_PUSHBYTES_48']) {
    assert.ok(await tree.locator('.canopy-branch-opcodes').getByText(opcode, { exact: true }).first().isVisible());
  }
  await tabs[0].focus();
  await tabs[0].press('ArrowRight');
  assert.equal(await tabs[1].getAttribute('aria-selected'), 'true');
  assert.equal(await tabs[1].evaluate(button => button === document.activeElement), true);
  await tabs[1].press('Home');
  assert.equal(await tabs[0].getAttribute('aria-selected'), 'true');
  assert.equal(await tree.locator('.canopy-root > code').textContent(), first.tree.root);
  const derivation = tree.getByText('Key derivation · Canopy · Hashstone', { exact: true });
  await derivation.click();
  assert.ok(await tree.getByText("m/1212433201'/1'/0'/1858'/0/0", { exact: true }).isVisible());
  assert.ok(await tree.getByText("m/360'/1'/1858'/0'/0'", { exact: true }).isVisible());
  await derivation.click();
  await tabs[1].click();
  await proofToggle.click();
  for (const [label, hex] of [['Control block · 65 B', first.tree.leaves[1].control], ['Sibling leaf hash', first.tree.leaves[0].hash]]) {
    const row = proof.locator('.canopy-proof-value').filter({ has: page.getByText(label, { exact: true }) });
    await row.locator('summary').click();
    assert.ok(await row.getByText(hex, { exact: true }).isVisible());
  }
  assert.equal(await page.locator('.canopy-address-row').count(), 40);
  await page.getByLabel('Filter watched addresses').selectOption('change');
  assert.equal(await page.locator('.canopy-address-row').count(), 20);
  await page.getByLabel('Find a watched address').fill('Change / 19');
  assert.equal(await page.locator('.canopy-address-row').count(), 1);
  await page.locator('.canopy-address-row').click();
  await tree.getByText('Change / 19', { exact: true }).waitFor();
  await page.waitForFunction(previous => {
    const root = document.querySelector('#canopy-tree .canopy-root > code');
    return root && root.textContent !== previous;
  }, first.tree.root);
  assert.equal(await tabs[1].getAttribute('aria-selected'), 'true');
  assert.equal(await proof.getAttribute('open'), null);
  await derivation.click();
  assert.ok(await tree.getByText("m/1212433201'/1'/0'/1858'/1/19", { exact: true }).isVisible());
  assert.ok(await tree.getByText("m/360'/1'/1858'/1'/19'", { exact: true }).isVisible());
  await page.getByLabel('Filter watched addresses').selectOption('all');
  await page.getByLabel('Find a watched address').fill('');
  await page.getByRole('button', { name: 'Receive / 0 ' + first.tree.address }).click();
  await tree.getByText(first.tree.root, { exact: true }).waitFor();

  assert.ok(await page.getByText('Amount unavailable', { exact: true }).isVisible());
  assert.ok(await page.getByText('100,000 sats unconfirmed', { exact: true }).isVisible());
  assert.equal(await page.locator('#balance').textContent(), '280,000');
  await page.getByText('Balance breakdown', { exact: true }).click();
  assert.ok(await page.locator('#balance-confirmed').getByText('180,000 sats', { exact: true }).isVisible());
  assert.ok(await page.locator('#balance-unconfirmed').getByText('100,000 sats', { exact: true }).isVisible());
  if (shots) await page.screenshot({ path: join(shots, 'canopy-balance-breakdown.png') });
  await page.getByText('Balance breakdown', { exact: true }).click();
  if (shots) await page.screenshot({ path: join(shots, 'canopy-p2mr-desktop.png'), fullPage: true });

  for (const width of [320, 360, 390, 430, 768]) {
    await page.setViewportSize({ width, height: 844 });
    await page.evaluate(() => window.scrollTo(0, 0));
    const refresh = page.getByRole('button', { name: 'Refresh balance', exact: true });
    const refreshBox = await refresh.boundingBox();
    const titleBox = await page.locator('#dashboard-title').boundingBox();
    assert.ok(refreshBox.x >= titleBox.x + titleBox.width - 1
      && refreshBox.y < titleBox.y + titleBox.height, `Refresh must stay beside the heading at ${width}px`);
    const actions = await Promise.all(['#receive', '#send', '#open-faucet'].map(id => page.locator(id).boundingBox()));
    assert.ok(actions.every(box => Math.abs(box.y - actions[0].y) < 1 && box.width >= 44 && box.height >= 44),
      `Wallet actions must stay in one readable row at ${width}px`);
    const activityBox = await page.locator('#activity-list li').first().boundingBox();
    const showcaseBox = await page.locator('#canopy-showcase').boundingBox();
    assert.ok(activityBox.y < 844 && activityBox.y + activityBox.height < showcaseBox.y,
      `The first activity should be visible before the explorer at ${width}px`);
    if (shots && width === 360) await page.screenshot({ path: join(shots, 'after-360-dashboard.png') });

    for (const [index, leaf] of first.tree.leaves.entries()) {
      await tabs[index].click();
      assert.equal(await panel.count(), 1);
      assert.equal(await tabs[index].getAttribute('aria-selected'), 'true');
      if (width <= 760) {
        const names = await panel.locator('.canopy-opcodes code').allTextContents();
        assert.deepEqual(names, leaf.opcodes.map(op => op.name));
        assert.ok(await panel.locator('.canopy-opcodes').isVisible());
      }
      await proofToggle.click();
      const branchBox = await paths.boundingBox();
      const proofBox = await proof.boundingBox();
      assert.ok(proofBox.width >= branchBox.width - 40,
        `Expanded ${leaf.name} proof should use the tree width at ${width}px`);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      if (shots && width === 360) {
        await tree.screenshot({ path: join(shots, `after-360-${leaf.name.toLowerCase()}-proof.png`) });
        if (index === 1) await page.screenshot({ path: join(shots, 'after-360-expanded-full.png'), fullPage: true });
      }
      const values = [leaf.hash, leaf.script, leaf.control, leaf.control.slice(2, 66), leaf.control.slice(66),
        ...leaf.opcodes.filter(op => op.role).map(op => op.data)];
      const rows = values.map(hex => proof.locator('.canopy-proof-row').filter({ has: page.getByText(hex, { exact: true }) }));
      for (const [field, row] of rows.entries()) {
        const hex = values[field];
        const fullHex = row.locator('.canopy-full-hex');
        const reveal = row.locator('summary');
        assert.ok(!(await fullHex.isVisible()));
        assert.match(await reveal.locator('code').textContent(), /…/u);
        await reveal.click();
        assert.ok(await fullHex.isVisible());
        assert.equal(await fullHex.textContent(), hex);
        assert.equal(await fullHex.evaluate(code => {
          const row = code.closest('.canopy-proof-row').getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents(code);
          return [...text.getClientRects()].some(rect => rect.left < row.left || rect.right > row.right + 1);
        }), false, `Full ${leaf.name} proof data must wrap inside its row at ${width}px`);
        if (shots && width === 360 && hex === leaf.script && index === 2) {
          await tree.screenshot({ path: join(shots, 'after-360-shrincs-full-script.png') });
        }
        await reveal.click();
      }
      if (width === 360) {
        for (const [field, row] of rows.entries()) {
          await row.getByRole('button', { name: /^Copy / }).click();
          assert.equal(await page.evaluate(() => window.copiedHex), values[field]);
        }
      }
      await proofToggle.click();
    }
    if (shots && width === 360) {
      await page.screenshot({ path: join(shots, 'after-360-full.png'), fullPage: true });
    }
  }
  await page.setViewportSize({ width: 360, height: 844 });
  await tree.getByRole('button', { name: 'Browse watched addresses', exact: true }).click();
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'canopy-watch-title');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'canopy-address-query');
  await page.getByLabel('Find a watched address').fill('Change / 19');
  await page.locator('.canopy-address-row').click();
  await tree.getByRole('tab', { name: 'Schnorr', exact: true }).waitFor();
  assert.ok(await tree.getByText('Change / 19', { exact: true }).isVisible());
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'canopy-tree');
  await page.getByLabel('Find a watched address').fill('');
  await page.getByRole('button', { name: 'Receive / 0 ' + first.tree.address }).click();
  await tree.getByText(first.tree.root, { exact: true }).waitFor();
  await page.setViewportSize({ width: 1440, height: 980 });

  const value = Buffer.alloc(8);
  value.writeBigUInt64LE(100000n);
  const spendable = Buffer.from('0200000001' + 'ab'.repeat(32) + '0000000000ffffffff01', 'hex');
  const parent = Buffer.concat([spendable, value, Buffer.from('22' + first.tree.scriptPubKey, 'hex'), Buffer.alloc(4)]);
  const hash = data => createHash('sha256').update(data).digest();
  const txid = hash(hash(parent)).reverse().toString('hex');
  const coin = { txid, vout: 0, value: 100000, branch: 0, index: 0, raw: parent.toString('hex') };
  const signed = await page.evaluate(async ({ coin, address }) => {
    const { invoke } = await import('./engine.js');
    const { openSignedWitness } = await import('./showcase.js');
    const result = await invoke({ op: 'sign', address, amount: 50000, rate: 2, mode: 'shrincs', changeIndex: 1, coins: [coin] });
    await openSignedWitness(result);
    return { hex: result.hex, txid: result.txid };
  }, { coin, address: first.destination });
  const inspector = page.getByRole('dialog', { name: 'Transaction witness' });
  await inspector.getByText('P2MR script path', { exact: true }).waitFor();
  await inspector.getByText('5,777 B', { exact: true }).waitFor();
  await inspector.getByText('65 B', { exact: true }).waitFor();
  assert.ok(await inspector.locator('summary').getByText('Stateless SHRINCS signature', { exact: true }).isVisible());
  if (shots) await page.screenshot({ path: join(shots, 'canopy-witness-desktop.png') });
  await inspector.locator('summary').getByText('Leaf script', { exact: true }).click();
  assert.ok(await inspector.getByText('OP_CHECKSIG', { exact: true }).isVisible());
  await page.setViewportSize({ width: 390, height: 844 });
  if (shots) await page.screenshot({ path: join(shots, 'canopy-witness-mobile.png') });
  await page.getByRole('button', { name: 'Close witness inspector' }).click();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  if (shots) await page.screenshot({ path: join(shots, 'canopy-p2mr-mobile.png'), fullPage: true });
  await page.getByRole('button', { name: 'Inspect transaction', exact: true }).click();
  await page.getByLabel('Transaction ID or raw transaction hex').fill(signed.hex);
  await page.getByRole('button', { name: 'Show witness', exact: true }).click();
  await inspector.getByText(signed.txid, { exact: true }).waitFor();
  assert.ok(await inspector.locator('summary').getByText('Stack item 0', { exact: true }).isVisible());
  assert.equal(await inspector.getByText('P2MR script path', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Close witness inspector' }).click();

  const fundingTxid = '33'.repeat(32);
  const der = '300602010102010101';
  const publicKey = '0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798';
  const p2wpkh = '0014' + '99'.repeat(20);
  const raw = '02000000000101' + fundingTxid + '0000000000ffffffff01' +
    value.toString('hex') + '22' + first.tree.scriptPubKey + '0209' + der + '21' + publicKey + '00000000';
  const faucet = await page.evaluate(async hex => {
    const { invoke } = await import('./engine.js');
    return invoke({ op: 'inspect', hex });
  }, raw);
  const checkpoint = '000001b79fd622b52cdda534e19b38d95414b0aa1ed7fa408e02c6ea7606c6bb';
  const tip = 'ff'.repeat(32);
  const explorer = 'https://mempool.shrincsnet.com/';
  await page.route(explorer + 'api/**', route => {
    const url = new URL(route.request().url());
    const responses = {
      '/api/block-height/0': '00000008819873e925422c1ff0f99f7cc9bbb232af63a077a480a3633bee1ef6',
      '/api/block-height/1': checkpoint,
      '/api/blocks/tip/hash': tip,
      ['/api/block/' + tip]: { id: tip, height: 2000 },
      ['/api/tx/' + faucet.txid + '/hex']: raw,
      ['/api/tx/' + faucet.txid]: {
        txid: faucet.txid, weight: faucet.weight, fee: 100, status: { confirmed: true, block_time: 1800000000 },
        vin: [{ txid: fundingTxid, vout: 0, prevout: { scriptpubkey: p2wpkh, value: 100100 } }],
        vout: [{ scriptpubkey: first.tree.scriptPubKey, value: 100000, scriptpubkey_address: first.tree.address }]
      },
    };
    const result = responses[url.pathname];
    const headers = { 'access-control-allow-origin': '*' };
    if (typeof result === 'string') return route.fulfill({ body: result, contentType: 'text/plain', headers });
    if (result) return route.fulfill({ json: result, headers });
    return route.abort();
  });
  await page.evaluate(async txid => {
    const { renderDashboard } = await import('./dashboard.js');
    const { renderShowcase } = await import('./showcase.js');
    const snapshot = window.fixtureSnapshot;
    snapshot.activity.push({ txid, delta: 100000, confirmed: true, time: 1800000000 });
    renderDashboard(snapshot);
    renderShowcase(snapshot);
  }, faucet.txid);
  await page.getByRole('button', { name: 'Received, +100,000 sats, Confirmed, Inspect witness', exact: true }).click();
  await inspector.getByText('P2WPKH witness', { exact: true }).waitFor();
  await inspector.locator('summary').getByText('ECDSA signature', { exact: true }).waitFor();
  await inspector.locator('summary').getByText('Public key', { exact: true }).waitFor();
  await inspector.getByText('Output 0', { exact: true }).click();
  await inspector.getByRole('button', { name: 'View address TapTree', exact: true }).click();
  await tree.getByText(first.tree.root, { exact: true }).waitFor();

  function fundingCoin(script) {
    const amount = Buffer.alloc(8);
    amount.writeBigUInt64LE(180000n);
    const raw = '0200000001' + 'cd'.repeat(32) + '0000000000ffffffff01' + amount.toString('hex') + '22' + script + '00000000';
    return { txid: hash(hash(Buffer.from(raw, 'hex'))).reverse().toString('hex'), vout: 0, value: 180000, branch: 0, index: 0, raw };
  }
  const inspectSpend = (coin, mode) => page.evaluate(async ({ coin, mode, address }) => {
    const { invoke } = await import('./engine.js');
    const { openSignedWitness } = await import('./showcase.js');
    const result = await invoke({ op: 'sign', address, amount: 50000, rate: 2, mode, changeIndex: 1, coins: [coin] });
    await openSignedWitness(result);
  }, { coin, mode, address: first.destination });
  const hashstoneStack = inspector.locator('.canopy-stack-item > summary');
  await tree.getByText(first.tree.root, { exact: true }).waitFor();
  const allTabs = paths.getByRole('tab');
  assert.deepEqual(await allTabs.evaluateAll(tabs => tabs.map(tab => tab.getAttribute('aria-label'))),
    ['Schnorr', 'P-521', 'SHRINCS', 'Schnorr + P-521 + SHRINCS']);
  assert.deepEqual(await allTabs.locator('.canopy-branch-caption > span').allTextContents(),
    ['64 B signature', '132 B signature', '5,777 B signature', '64 B + 132 B + 5,777 B signatures']);
  await allTabs.first().focus();
  await allTabs.first().press('End');
  assert.equal(await allTabs.last().getAttribute('aria-selected'), 'true');

  const branchTag = createHash('sha256').update('TapBranch').digest();
  const parentOf = (...children) => createHash('sha256').update(branchTag).update(branchTag)
    .update(Buffer.concat(children.map(hex => Buffer.from(hex, 'hex')).sort(Buffer.compare))).digest('hex');
  const leafHashes = first.tree.leaves.map(leaf => leaf.hash);
  const branchHashes = [parentOf(...leafHashes.slice(0, 2)), parentOf(...leafHashes.slice(2))];
  assert.equal(parentOf(...branchHashes), first.tree.root);
  const headings = [
    ['BIP340 Schnorr', ['Public key · 32 B']],
    ['Hashstone · P-521', ['Public key · 66 B']],
    ['Hash-based signature', ['Public key · 48 B']],
    ['All three signatures required', ['Schnorr public key · 32 B', 'P-521 public key · 66 B', 'SHRINCS public key · 48 B']]
  ];
  for (const width of [320, 360, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const boxes = await allTabs.evaluateAll(tabs => tabs.map(tab => {
      const { x, y, right, bottom } = tab.getBoundingClientRect();
      return { x, y, right, bottom };
    }));
    assert.ok(boxes[0].x === boxes[1].x && boxes[2].x === boxes[3].x && boxes[0].right < boxes[2].x,
      `Leaves under one Merkle branch share a column at ${width}px`);
    assert.ok(boxes[0].bottom < boxes[1].y && boxes[2].bottom < boxes[3].y, `Sibling leaves stack at ${width}px`);
    assert.deepEqual(await page.locator('#canopy-tree, #canopy-tree [role=tab]').evaluateAll(nodes =>
      nodes.filter(node => node.scrollWidth > node.clientWidth).map(node => node.id)), [], `Nothing is cut off at ${width}px`);
    for (const [index, leaf] of first.tree.leaves.entries()) {
      const [heading, keys] = headings[index];
      await allTabs.nth(index).click();
      await panel.getByRole('heading', { name: heading, exact: true }).waitFor();
      await proofToggle.click();
      for (const key of keys) assert.ok(await proof.getByText(key, { exact: true }).isVisible());
      for (const [label, hex] of [
        ['Control block · 65 B', leaf.control],
        ['Sibling leaf hash', leafHashes[index ^ 1]],
        ['Sibling branch hash', branchHashes[index < 2 ? 1 : 0]]
      ]) {
        const row = proof.locator('.canopy-proof-value').filter({ has: page.getByText(label, { exact: true }) });
        await row.locator('summary').click();
        assert.ok(await row.getByText(hex, { exact: true }).isVisible(), `${leaf.name} ${label} at ${width}px`);
        await row.locator('summary').click();
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      if (shots && index === 3) await tree.screenshot({ path: join(shots, `canopy-hashstone-tree-${width}.png`) });
      await proofToggle.click();
    }
  }
  await tree.getByText('Key derivation · Canopy · Hashstone', { exact: true }).click();
  for (const [label, path] of [
    ['Schnorr only · BIP32', "m/1212433201'/1'/0'/1858'/0/0"],
    ['P-521 only · libp521/v4 HD', "m/1212433201'/1'/4'/1858'/0/0"],
    ['SHRINCS only · Hardened per address', "m/360'/1'/1858'/0'/0'"],
    ['Combined Schnorr · BIP32', "m/1212433201'/1'/0'/1859'/0/0"],
    ['Combined P-521 · libp521/v4 HD', "m/1212433201'/1'/4'/1859'/0/0"],
    ['Combined SHRINCS · Hardened per address', "m/360'/1'/1859'/0'/0'"]
  ]) {
    const row = tree.locator('.canopy-data-row').filter({ has: page.getByText(label, { exact: true }) });
    assert.ok(await row.getByText(path, { exact: true }).isVisible(), label);
  }

  for (const [mode, name, items] of [
    ['p521', 'P-521', [['P-521 signature', '132 B'], ['Tapscript', '68 B'], ['Control block', '65 B']]],
    ['schnorr-p521-shrincs', 'Schnorr + P-521 + SHRINCS', [['Stateless SHRINCS signature', '5,777 B'], ['P-521 signature', '132 B'],
      ['Schnorr signature', '64 B'], ['Tapscript', '152 B'], ['Control block', '65 B']]]
  ]) {
    await inspectSpend(fundingCoin(first.tree.scriptPubKey), mode);
    await inspector.getByText('P2MR · ' + name, { exact: true }).waitFor();
    assert.deepEqual(await hashstoneStack.evaluateAll(rows => rows.map(row =>
      [row.querySelector('strong').textContent, row.lastElementChild.textContent])), items);
    if (shots) await inspector.screenshot({ path: join(shots, `canopy-hashstone-${mode}-witness.png`) });
    await page.getByRole('button', { name: 'Close witness inspector' }).click();
  }

  assert.deepEqual(failures, []);
  console.log('Verified four Hashstone paths, 40 watched addresses, proofs and signed P2MR witnesses in Chromium.');
} finally {
  await browser.close();
  await new Promise(done => server.close(done));
}
