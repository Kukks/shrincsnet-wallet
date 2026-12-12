import * as wallet from './controller.js';
import { qrSvg } from './qr.js';
import { renderShowcase, clearShowcase } from './showcase.js';
import { openSignedWitness } from './showcase.js';

const byId = id => document.getElementById(id);
const dialog = byId('wallet-dialog');
const content = byId('dialog-content');
const close = dialog.querySelector('.close');
const sats = value => new Intl.NumberFormat().format(value);
let saved = false;
let unlocked = false;
let synced = false;
let state = null;
let busy = false;
let scanning = false;
let paymentOpen = false;
let generation = 0;
let stopWatching;
let updateReceive;

function el(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  return node;
}

function notice(message = '', error = false) {
  const node = byId('notice');
  node.textContent = message;
  node.hidden = !message;
  node.toggleAttribute('data-error', error);
}

function button(label, callback, style = 'secondary') {
  const node = el('button', label, style);
  node.type = 'button';
  node.addEventListener('click', callback);
  return node;
}

function field(label, input) {
  const node = el('label', label);
  node.append(input);
  return node;
}

function input(type, options = {}) {
  const node = document.createElement('input');
  node.type = type;
  Object.assign(node, options);
  return node;
}

function actions(...items) {
  const node = el('div', '', 'actions');
  node.append(...items);
  return node;
}

function modal(title, ...items) {
  byId('dialog-title').textContent = title;
  content.replaceChildren(...items);
  if (!dialog.open) dialog.showModal();
  else close.focus();
}

function lockedView() {
  ++generation;
  stopWatching?.();
  stopWatching = undefined;
  updateReceive = undefined;
  clearShowcase();
  scanning = false;
  paymentOpen = false;
  unlocked = false;
  synced = false;
  state = null;
  byId('welcome').hidden = false;
  byId('dashboard').hidden = true;
  byId('open-settings').hidden = !saved;
  byId('create').hidden = saved;
  byId('restore').hidden = saved;
  byId('unlock').hidden = !saved;
  byId('startup').textContent = saved ? 'This browser has an encrypted test wallet.' : '';
  byId('refresh').disabled = false;
  byId('balance').textContent = '—';
  byId('pending').hidden = true;
  byId('guide-faucet').hidden = false;
  byId('guide-spend').hidden = true;
  byId('activity-list').replaceChildren();
  byId('activity-empty').hidden = false;
  byId('activity-empty').textContent = 'Sync your wallet to see transactions here.';
}

function dashboard() {
  unlocked = true;
  byId('welcome').hidden = true;
  byId('dashboard').hidden = false;
  byId('session-reminder').hidden = saved;
  byId('open-settings').hidden = false;
  if (dialog.open) dialog.close();
  watchVisible();
  refresh();
}

function errorMessage(error) {
  return error instanceof Error ? error.message : 'The wallet could not complete this action.';
}

async function task(node, action, working = 'Working…') {
  if (busy) return;
  busy = true;
  notice();
  const previous = node.textContent;
  node.disabled = true;
  node.textContent = working;
  const dialogError = el('p', '', 'notice');
  dialogError.hidden = true;
  dialogError.setAttribute('role', 'alert');
  dialogError.dataset.error = '';
  try {
    await action();
  } catch (error) {
    if (dialog.open) {
      content.querySelector('[role=alert]')?.remove();
      dialogError.textContent = errorMessage(error);
      dialogError.hidden = false;
      content.prepend(dialogError);
    } else notice(errorMessage(error), true);
  } finally {
    busy = false;
    node.disabled = false;
    node.textContent = previous;
  }
}

function submit(form, label, action, waiting) {
  const node = button(label, () => {}, 'primary');
  node.type = 'submit';
  form.append(node);
  form.addEventListener('submit', event => {
    event.preventDefault();
    task(node, action, waiting);
  });
  return node;
}

function phraseDetails(words) {
  const details = el('details');
  const summary = el('summary', 'Reveal 12 recovery words');
  const list = el('ol', '', 'words');
  details.append(summary, list);
  details.addEventListener('toggle', () => {
    list.replaceChildren(...(details.open ? words.split(/\s+/).map(word => el('li', word)) : []));
    summary.textContent = details.open ? 'Hide recovery words' : 'Reveal 12 recovery words';
  });
  return details;
}

function saveDialog() {
  const form = el('form');
  const password = input('password', { minLength: 10, required: true, autocomplete: 'new-password' });
  const confirm = input('password', { minLength: 10, required: true, autocomplete: 'new-password' });
  form.append(field('Wallet password (at least 10 characters)', password), field('Confirm password', confirm));
  const protect = submit(form, 'Save encrypted wallet', async () => {
    if (password.value !== confirm.value) throw new Error('The passwords do not match.');
    await wallet.save(password.value);
    password.value = confirm.value = '';
    saved = true;
    byId('session-reminder').hidden = true;
    dialog.close();
    notice('Encrypted test wallet saved in this browser.');
  }, 'Encrypting…');
  form.append(actions(protect));
  modal('Save an encrypted test wallet', el('p', 'Use this password to unlock your test wallet on this browser.'), form);
}

function restoreDialog() {
  const form = el('form');
  const words = document.createElement('textarea');
  Object.assign(words, {required: true, autocomplete: 'off', spellcheck: false, autocapitalize: 'none', rows: 4});
  form.append(field('Your 12 recovery words', words));
  submit(form, 'Restore wallet', async () => {
    await wallet.restore(words.value.trim().toLowerCase().replace(/\s+/g, ' '));
    words.value = '';
    dashboard();
  }, 'Restoring…');
  modal('Restore a test wallet', el('p', 'Enter your Canopy test phrase. Never enter a real wallet phrase.'), form);
}

function unlockDialog() {
  const form = el('form');
  const password = input('password', { required: true, autocomplete: 'current-password' });
  form.append(field('Wallet password', password));
  submit(form, 'Unlock', async () => {
    await wallet.unlock(password.value);
    password.value = '';
    dashboard();
  }, 'Decrypting…');
  modal('Unlock test wallet', form);
}

async function refresh() {
  if (!unlocked || scanning) return;
  scanning = true;
  const attempt = generation;
  const refreshButton = byId('refresh');
  refreshButton.disabled = true;
  byId('chain-status').textContent = 'Syncing…';
  notice();
  try {
    const snapshot = await wallet.sync({onProgress: ({scanned}) => {
      if (unlocked && attempt === generation) byId('chain-status').textContent = `Scanning ${scanned} addresses`;
    }});
    if (!unlocked || attempt !== generation) return;
    renderSnapshot(snapshot);
  } catch (error) {
    if (unlocked && attempt === generation) {
      if (!document.hidden) {
        byId('chain-status').textContent = state ? 'Waiting for updated balance' : 'Sync unavailable';
        notice(errorMessage(error), true);
      }
    }
  } finally {
    if (attempt === generation) {
      scanning = false;
      refreshButton.disabled = false;
    }
  }
}

function watchVisible(immediate = false) {
  if (!unlocked || document.hidden) {
    stopWatching?.();
    stopWatching = undefined;
  } else if (!stopWatching) {
    stopWatching = wallet.watchWallet({
      immediate,
      onSnapshot: renderSnapshot,
      onError: () => { byId('chain-status').textContent = state ? 'Waiting for updated balance' : 'Sync unavailable'; }
    });
  }
}

function renderSnapshot(snapshot) {
  state = snapshot;
  synced = true;
  const chainStatus = byId('chain-status');
  chainStatus.textContent = `${state.live ? 'Live' : 'Auto-refresh'} · Block ${sats(state.height)}`;
  chainStatus.title = state.live ? 'Updates from SHRINCSnet Electrum subscriptions' : 'Checks for new payments every 30 seconds';
  byId('balance').textContent = sats(state.spendable);
  const pending = byId('pending');
  const mempool = state.activity.some(tx => !tx.confirmed);
  pending.hidden = !mempool && !state.pending && !state.mempoolSpendable;
  pending.textContent = state.pending > 0 ? `${sats(state.pending)} sats incoming · In mempool`
    : state.pending < 0 ? `${sats(Math.abs(state.pending))} sats outgoing · In mempool`
    : state.mempoolSpendable ? `${sats(state.mempoolSpendable)} sats awaiting confirmation` : 'Transactions awaiting confirmation';
  const hasActivity = state.spendable > 0 || state.balance > 0 || state.activity.length > 0;
  byId('guide-faucet').hidden = hasActivity;
  byId('guide-spend').hidden = !hasActivity;
  renderHistory(state.activity);
  renderShowcase(snapshot);
  updateReceive?.();
}

function renderHistory(activity) {
  const list = byId('activity-list');
  list.replaceChildren();
  const empty = byId('activity-empty');
  empty.hidden = activity.length > 0;
  empty.textContent = 'No transactions yet. Receive test coins to get started.';
  for (const tx of activity) {
    const row = el('li', '', 'activity-row');
    const left = el('div');
    const link = el('a', tx.delta === null ? 'Transaction' : tx.delta < 0 ? 'Sent' : tx.delta > 0 ? 'Received' : 'Wallet transfer');
    link.href = wallet.explorerTx(tx.txid);
    link.dataset.txid = tx.txid;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    left.append(link, el('span', tx.confirmed ? (tx.time ? new Date(tx.time * 1000).toLocaleDateString() : 'On-chain')
      : 'Awaiting confirmation'));
    const right = el('div');
    right.append(el('strong', tx.delta === null ? 'Amount unavailable' : `${tx.delta > 0 ? '+' : ''}${sats(tx.delta)} sats`),
      el('span', tx.confirmed ? 'Confirmed' : 'In mempool'));
    row.append(left, right);
    list.append(row);
  }
}

function needsSync() {
  if (!synced) throw new Error('Refresh your balance first to confirm the network and discover your address history.');
}

async function receiveDialog() {
  const box = el('div', '', 'fields');
  const qr = el('div', '', 'qr');
  qr.setAttribute('role', 'img');
  qr.setAttribute('aria-label', 'QR code for the SHRINCSnet test wallet address');
  const address = el('div', '', 'address');
  let current = synced ? state.address : await wallet.receiveAddress();
  if (!current) throw new Error('This wallet has reached the receive address limit. Recover it with a wallet that supports a wider address range.');
  const copy = button('Copy address', async () => task(copy, async () => {
    await navigator.clipboard.writeText(current);
    status.textContent = 'Address copied.';
  }, 'Copying…'));
  const next = button('New address', () => task(next, async () => {
    update(await wallet.nextAddress());
    if (state) state.address = current;
  }, 'Deriving…'));
  const faucet = el('a', 'Open testnet faucet ↗', 'external');
  faucet.target = '_blank';
  faucet.rel = 'noopener noreferrer';
  const status = el('p', '', 'fine');
  status.setAttribute('role', 'status');
  const payment = el('p', '', 'notice receive-payment');
  payment.setAttribute('role', 'status');
  function updatePayment() {
    if (!payment.isConnected) return;
    const row = state?.watched.find(item => item.address === current);
    const coin = row?.utxos.find(utxo => !utxo.confirmed && utxo.value > 0) ??
      row?.utxos.find(utxo => utxo.confirmed && utxo.value > 0);
    const funding = row?.history.find(tx => !tx.confirmed && tx.delta > 0) ??
      (coin && !coin.confirmed ? { ...coin, delta: coin.value } : undefined) ??
      row?.history.find(tx => tx.confirmed && tx.delta > 0) ??
      (coin ? { ...coin, delta: coin.value } : undefined);
    if (!funding) {
      payment.textContent = 'Watching this address for incoming test coins.';
      return;
    }
    const link = el('a', 'View transaction ↗');
    link.href = wallet.explorerTx(funding.txid);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    payment.replaceChildren(el('strong', `Received ${sats(funding.delta)} sats`),
      document.createTextNode(funding.confirmed ? ' · Confirmed. ' : ' · Awaiting confirmation. '), link);
  }
  function update(value) {
    current = value;
    address.textContent = value;
    qr.replaceChildren(qrSvg(value));
    faucet.href = wallet.faucetUrl(value);
    status.textContent = '';
    wallet.watchAddress(value);
    updatePayment();
  }
  box.append(qr, address, actions(copy, next), faucet, status, payment);
  update(current);
  modal('Receive test coins', box);
  updateReceive = updatePayment;
  updatePayment();
}

function sendDialog(initial = {}) {
  needsSync();
  const form = el('form');
  const destination = input('text', {required: true, value: initial.address ?? '', placeholder: 'tb1…', autocomplete: 'off', spellcheck: false, autocapitalize: 'none'});
  const amount = input('number', {required: true, min: 1, step: 1, value: initial.amount || '', inputMode: 'numeric'});
  const max = input('checkbox', { checked: initial.amount === 0 });
  const maxField = field('Send maximum available', max);
  maxField.replaceChildren(max, document.createTextNode('Send maximum available'));
  maxField.className = 'check';
  const rate = input('number', {required: true, min: 1, max: 1000, step: 1, value: initial.rate ?? 2, inputMode: 'numeric'});
  const pending = input('checkbox', { checked: initial.includeUnconfirmed ?? false });
  const pendingField = field('Allow unconfirmed inputs', pending);
  pendingField.replaceChildren(pending, document.createTextNode('Allow unconfirmed inputs'));
  pendingField.className = 'check';
  pendingField.hidden = !state?.mempoolSpendable;
  const mode = document.createElement('select');
  mode.add(new Option('Schnorr', 'schnorr'));
  mode.add(new Option('SHRINCS (larger signature)', 'shrincs'));
  mode.value = initial.mode ?? 'schnorr';
  max.addEventListener('change', () => { amount.disabled = max.checked; });
  amount.disabled = max.checked;
  form.append(field('Recipient address', destination), field('Amount in sats', amount), maxField,
    pendingField, field('Fee rate in sat/vB', rate), field('Signing method', mode));
  submit(form, 'Review transaction', async () => {
    const entered = destination.value.trim();
    const address = entered === entered.toUpperCase() ? entered.toLowerCase() : entered;
    const values = { address, amount: max.checked ? 0 : amount.valueAsNumber, rate: rate.valueAsNumber,
      mode: mode.value, includeUnconfirmed: !pendingField.hidden && pending.checked };
    reviewDialog(values, await wallet.quote(values));
  }, 'Estimating fees…');
  modal('Send test coins', el('p', 'Either signature can spend this input. SHRINCS signatures take more space and cost more in fees.', 'fine'), form);
}

function reviewDialog(values, quote) {
  const details = el('dl', '', 'review');
  for (const [label, value] of [
    ['Payment', `${sats(quote.amount)} sats`], ['Fee', `${sats(quote.fee)} sats`],
    ['Inputs value', `${sats(quote.total)} sats`], ['Change', `${sats(quote.change)} sats`],
    ['Transaction size', `${sats(quote.vsize)} vB`], ['Inputs', sats(quote.inputs)],
    ['Signature', values.mode === 'shrincs' ? 'SHRINCS' : 'Schnorr']
  ]) {
    const row = el('div');
    row.append(el('dt', label), el('dd', value));
    details.append(row);
  }
  const debit = el('div');
  debit.append(el('dt', 'Total debit'), el('dd', sats(quote.amount + quote.fee) + ' sats'));
  details.append(debit);
  const sign = button('Sign transaction', () => task(sign, async () => {
    signedDialog(await wallet.sign(), values, quote);
  }, 'Signing locally…'), 'primary');
  const body = el('div', '', 'fields');
  if (quote.pendingInputs) {
    body.append(el('p', `This payment uses ${quote.pendingInputs} unconfirmed input${quote.pendingInputs === 1 ? '' : 's'}.`, 'notice'));
  }
  const psbtTools = el('details');
  const exportDraft = button('Download unsigned PSBT', () => task(exportDraft, async () => {
    downloadText(await wallet.exportPsbt(), 'canopy-unsigned.psbt.txt');
  }, 'Checking funding…'));
  const loadSigned = button('Import signed PSBT', () => importPsbtDialog(values, quote));
  psbtTools.append(el('summary', 'Partially signed transaction (PSBT)'),
    el('p', 'Only a signed PSBT that matches this reviewed payment and spending path can be imported. Exported files contain transaction and address information.', 'fine'),
    actions(exportDraft, loadSigned));
  body.append(el('div', values.address, 'address'), details, actions(button('Edit payment', () => sendDialog(values)), sign), psbtTools);
  paymentOpen = true;
  modal('Review transaction', body);
}

function importPsbtDialog(values, quote) {
  const form = el('form');
  const psbt = document.createElement('textarea');
  Object.assign(psbt, {required: true, rows: 4, maxLength: 1_000_000, autocomplete: 'off', spellcheck: false, autocapitalize: 'none'});
  form.append(field('Base64 PSBT', psbt));
  const accept = submit(form, 'Verify signed PSBT', async () => {
    const signed = await wallet.importPsbt(psbt.value.trim());
    psbt.value = '';
    signedDialog(signed, values, quote);
  }, 'Verifying locally…');
  form.append(actions(button('Back to review', () => reviewDialog(values, quote)), accept));
  modal('Import signed PSBT', form);
}

function downloadText(text, name) {
  const url = URL.createObjectURL(new Blob([text + '\n'], {type: 'text/plain'}));
  const a = el('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function signedDialog(signed, values, quote) {
  const upload = button('Broadcast test transaction', () => task(upload, async () => {
    let txid;
    try {
      txid = await wallet.publish();
    } catch (error) {
      throw new Error(errorMessage(error) + ' Check transaction ' + signed.txid + ' in the explorer.');
    }
    paymentOpen = false;
    const link = el('a', 'View transaction in explorer ↗');
    link.href = wallet.explorerTx(txid);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    modal('Transaction submitted', el('p', 'Track confirmation in the network explorer.'), link);
    refresh();
  }, 'Broadcasting…'), 'primary');
  const exportHex = button('Download signed hex', () => downloadText(signed.hex, signed.txid + '.hex'));
  const exportPsbt = button('Download signed PSBT', () => downloadText(signed.psbt, signed.txid + '.psbt.txt'));
  const inspect = button('Inspect witness', () => task(inspect, () => openSignedWitness(signed), 'Loading witness…'));
  const body = el('div', '', 'fields');
  const id = el('div', signed.txid, 'address');
  id.setAttribute('aria-label', 'Signed transaction ID');
  body.append(
    el('p', 'Broadcast to SHRINCSnet or download the signed transaction hex.'),
    el('p', 'Payment ' + sats(quote.amount) + ' sats. Total debit ' + sats(quote.amount + quote.fee) + ' sats.'),
    el('div', values.address, 'address'),
    id,
    actions(upload, exportHex, exportPsbt, inspect)
  );
  modal('Transaction signed', body);
}

function settingsDialog() {
  const rows = [];
  if (unlocked) {
    const backup = button('Show recovery phrase', () => task(backup, async () => {
      modal('Recovery phrase', el('p', 'Keep these words private. They control this test wallet.'), phraseDetails(await wallet.backup()));
    }));
    const lock = button('Lock wallet', () => task(lock, async () => {
      await wallet.lock();
      dialog.close();
      lockedView();
    }));
    const watch = button('Export watch-only descriptors', () => task(watch, async () => {
      const descriptors = await wallet.watchDescriptors();
      const save = button('Download descriptors', () => {
        downloadText(descriptors.receiveDescriptor + '\n' + descriptors.changeDescriptor, 'canopy-watch-only.txt');
      }, 'primary');
      modal('Watch-only descriptors', el('p', 'The file contains the public receive descriptor on the first line and the public change descriptor on the second. Compatible software can derive your addresses from them. Share them only with wallets you trust.'), save);
    }));
    rows.push(backup, watch);
    if (!saved) rows.push(button('Save encrypted wallet', saveDialog));
    rows.push(lock);
  }
  const reset = button('Remove wallet from browser', () => {
    const remove = button('Remove wallet', () => task(remove, async () => {
      await wallet.reset();
      saved = false;
      dialog.close();
      lockedView();
    }), 'danger');
    modal('Remove local wallet?', el('p', 'You’ll need your recovery phrase to open this wallet again.'), actions(button('Cancel', settingsDialog), remove));
  }, 'danger');
  rows.push(reset);
  modal('Wallet settings', actions(...rows));
}

close.addEventListener('click', () => {
  if (busy) return;
  if (paymentOpen) task(close, async () => {
    await wallet.cancelPayment();
    paymentOpen = false;
    dialog.close();
  });
  else dialog.close();
});
dialog.addEventListener('cancel', event => {
  event.preventDefault();
  close.click();
});
dialog.addEventListener('close', () => {
  updateReceive = undefined;
  content.replaceChildren();
});
document.addEventListener('visibilitychange', () => watchVisible(true));

const create = byId('create');
create.addEventListener('click', () => task(create, async () => {
  await wallet.create();
  dashboard();
}, 'Creating test wallet…'));
byId('restore').addEventListener('click', restoreDialog);
byId('unlock').addEventListener('click', unlockDialog);
byId('refresh').addEventListener('click', refresh);
byId('open-settings').addEventListener('click', settingsDialog);
for (const id of ['receive', 'guide-receive', 'send', 'guide-send']) {
  byId(id).addEventListener('click', async () => {
    try {
      if (id === 'send' || id === 'guide-send') sendDialog();
      else await task(byId(id), receiveDialog, 'Loading address…');
    } catch (error) {
      notice(errorMessage(error), true);
    }
  });
}

const setupButtons = ['create', 'restore', 'unlock'].map(byId);
for (const node of setupButtons) node.disabled = true;
try {
  ({ saved } = await wallet.init());
  lockedView();
  for (const node of setupButtons) node.disabled = false;
} catch (error) {
  byId('startup').textContent = 'Reload the page to try starting the wallet again.';
  notice(errorMessage(error), true);
}
