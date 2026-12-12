import * as wallet from './controller.js';
import { qrSvg } from './qr.js';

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
let setup = false;
let paymentOpen = false;
let generation = 0;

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
  scanning = false;
  paymentOpen = false;
  unlocked = false;
  synced = false;
  setup = false;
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
  setup = false;
  unlocked = true;
  byId('welcome').hidden = true;
  byId('dashboard').hidden = false;
  byId('open-settings').hidden = false;
  if (dialog.open) dialog.close();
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

function backupSetup(words) {
  setup = true;
  const form = el('form');
  const details = phraseDetails(words);
  const position = 3 + crypto.getRandomValues(new Uint8Array(1))[0] % 7;
  const answer = input('text', { required: true, autocomplete: 'off', spellcheck: false, autocapitalize: 'none' });
  form.append(details, field(`Confirm recovery word ${position + 1}`, answer));
  submit(form, 'Confirm backup', async () => {
    const correct = words.split(/\s+/)[position];
    if (answer.value.trim().toLowerCase() !== correct) throw new Error('That word does not match your recovery phrase.');
    answer.value = '';
    rememberSetup();
  });
  modal('Back up your test wallet', el('p', 'Write down the words in order. You’ll need them if this browser loses its wallet data.'), form);
}

function rememberSetup() {
  setup = true;
  const form = el('form');
  const password = input('password', { minLength: 10, required: true, autocomplete: 'new-password' });
  const confirm = input('password', { minLength: 10, required: true, autocomplete: 'new-password' });
  const optional = button('Use for this session', () => task(optional, async () => {
    await wallet.save(null);
    saved = false;
    dashboard();
  }));
  form.append(field('Wallet password (at least 10 characters)', password), field('Confirm password', confirm));
  const protect = submit(form, 'Save encrypted wallet', async () => {
    if (password.value !== confirm.value) throw new Error('The passwords do not match.');
    await wallet.save(password.value);
    password.value = confirm.value = '';
    saved = true;
    dashboard();
  }, 'Encrypting…');
  form.append(actions(protect, optional));
  modal('Remember this wallet?', el('p', 'Encrypt the recovery phrase to unlock on this browser later, or keep it in memory for this session.'), form);
}

function restoreDialog() {
  const form = el('form');
  const words = document.createElement('textarea');
  Object.assign(words, {required: true, autocomplete: 'off', spellcheck: false, autocapitalize: 'none', rows: 4});
  form.append(field('Your 12 recovery words', words));
  submit(form, 'Restore wallet', async () => {
    await wallet.restore(words.value.trim().toLowerCase().replace(/\s+/g, ' '));
    words.value = '';
    rememberSetup();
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

async function cancelSetup() {
  const cancel = button('Discard setup', () => task(cancel, async () => {
    await wallet.lock();
    setup = false;
    dialog.close();
    lockedView();
  }), 'danger');
  const back = button('Keep setting up', () => dashboardFromSetup());
  function dashboardFromSetup() {
    task(back, async () => {
      const phrase = await wallet.backup();
      backupSetup(phrase);
    });
  }
  modal('Discard this setup?', el('p', 'Your wallet will close. A recovery phrase is required to reopen it.'), actions(back, cancel));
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
    state = snapshot;
    synced = true;
    byId('chain-status').textContent = `Synced at block ${sats(state.height)}`;
    byId('balance').textContent = sats(state.spendable);
    const pending = byId('pending');
    pending.hidden = !state.pending;
    pending.textContent = state.pending ? `${sats(state.pending)} sats pending` : '';
    const hasActivity = state.spendable > 0 || state.balance > 0 || state.activity?.length > 0;
    byId('guide-faucet').hidden = hasActivity;
    byId('guide-spend').hidden = !hasActivity;
    renderHistory(state.activity ?? []);
  } catch (error) {
    if (unlocked && attempt === generation) {
      synced = false;
      byId('chain-status').textContent = 'Sync unavailable';
      notice(errorMessage(error), true);
    }
  } finally {
    if (attempt === generation) {
      scanning = false;
      refreshButton.disabled = false;
    }
  }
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
    const link = el('a', tx.delta < 0 ? 'Sent' : tx.delta > 0 ? 'Received' : 'Wallet transfer');
    link.href = wallet.explorerTx(tx.txid);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    left.append(link, el('span', tx.confirmed && tx.time ? new Date(tx.time * 1000).toLocaleDateString() : 'Awaiting confirmation'));
    const right = el('div');
    right.append(el('strong', `${tx.delta > 0 ? '+' : ''}${sats(tx.delta)} sats`), el('span', tx.confirmed ? 'Confirmed' : 'Pending'));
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
  function update(value) {
    current = value;
    address.textContent = value;
    qr.replaceChildren(qrSvg(value));
    faucet.href = wallet.faucetUrl(value);
    status.textContent = '';
  }
  box.append(qr, address, actions(copy, next), faucet, status);
  update(current);
  modal('Receive test coins', box);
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
  const mode = document.createElement('select');
  mode.add(new Option('Schnorr', 'schnorr'));
  mode.add(new Option('SHRINCS (larger signature)', 'shrincs'));
  mode.value = initial.mode ?? 'schnorr';
  max.addEventListener('change', () => { amount.disabled = max.checked; });
  amount.disabled = max.checked;
  form.append(field('Recipient address', destination), field('Amount in sats', amount), maxField, field('Fee rate in sat/vB', rate), field('Signing method', mode));
  submit(form, 'Review transaction', async () => {
    const entered = destination.value.trim();
    const address = entered === entered.toUpperCase() ? entered.toLowerCase() : entered;
    const values = { address, amount: max.checked ? 0 : amount.valueAsNumber, rate: rate.valueAsNumber, mode: mode.value };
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
  body.append(el('div', values.address, 'address'), details, actions(button('Edit payment', () => sendDialog(values)), sign));
  paymentOpen = true;
  modal('Review transaction', body);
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
  const exportHex = button('Download signed hex', () => {
    const url = URL.createObjectURL(new Blob([signed.hex + '\n'], {type: 'text/plain'}));
    const a = el('a');
    a.href = url;
    a.download = `${signed.txid}.hex`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  const body = el('div', '', 'fields');
  const id = el('div', signed.txid, 'address');
  id.setAttribute('aria-label', 'Signed transaction ID');
  body.append(
    el('p', 'Broadcast to SHRINCSnet or download the signed transaction hex.'),
    el('p', 'Payment ' + sats(quote.amount) + ' sats. Total debit ' + sats(quote.amount + quote.fee) + ' sats.'),
    el('div', values.address, 'address'),
    id,
    actions(upload, exportHex)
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
    rows.push(backup, lock);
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
  if (setup) cancelSetup();
  else if (paymentOpen) task(close, async () => {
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
dialog.addEventListener('close', () => content.replaceChildren());

const create = byId('create');
create.addEventListener('click', () => task(create, async () => backupSetup((await wallet.create()).words), 'Creating test wallet…'));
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
