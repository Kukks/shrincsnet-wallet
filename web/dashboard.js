import { openTransaction } from './showcase.js';

const byId = id => document.getElementById(id);
const formatter = new Intl.NumberFormat();
const sats = value => formatter.format(value) + ' sats';
const toast = byId('payment-toast');
const openedDialogs = [];
let walletId;
let historySignature;
let historyCanInspect;
let firstScanAt;
let toastTimer;
let lastPayment;
const seen = new Map();

function node(tag, value = '', className = '') {
  const element = document.createElement(tag);
  element.textContent = value;
  element.className = className;
  return element;
}

function renderBalance({ confirmed, unconfirmed, pending, reserved = 0, hasCoins = false, firstAddress = false }) {
  byId('balance-label').textContent = firstAddress ? 'First address balance' : 'Wallet balance';
  const amount = byId('balance');
  amount.textContent = formatter.format(confirmed + unconfirmed);
  amount.classList.toggle('balance-pending-total', !confirmed && !!unconfirmed);
  const pendingLabel = byId('pending');
  pendingLabel.hidden = !unconfirmed;
  pendingLabel.textContent = unconfirmed ? sats(unconfirmed) + ' unconfirmed' : '';
  byId('balance-confirmed-label').textContent = firstAddress ? 'Confirmed outputs' : 'Confirmed and available';
  byId('balance-confirmed').textContent = sats(confirmed);
  byId('balance-unconfirmed').textContent = sats(unconfirmed);
  byId('balance-reserved-row').hidden = !reserved;
  byId('balance-reserved').textContent = sats(reserved);
  byId('balance-details').hidden = false;
  const outgoing = byId('balance-outgoing');
  outgoing.hidden = pending >= 0;
  outgoing.textContent = pending < 0 ? sats(-pending) + ' net outgoing in the mempool' : '';
  byId('guide-faucet').hidden = !!(confirmed || unconfirmed || reserved || hasCoins);
}

function transactionRow(tx, canInspect) {
  const row = node('li');
  const item = node('button', '', 'activity-row');
  item.type = 'button';
  item.disabled = !canInspect;
  item.dataset.txid = tx.txid;
  const direction = tx.delta == null ? 'Transaction' : tx.delta < 0 ? 'Sent' : tx.delta > 0 ? 'Received' : 'Wallet transfer';
  const icon = node('span', tx.delta > 0 ? '↓' : tx.delta < 0 ? '↑' : '↔', 'activity-icon');
  icon.setAttribute('aria-hidden', 'true');
  const label = node('span', '', 'activity-label');
  const metadata = node('small');
  const date = tx.confirmed && tx.time ? new Date(tx.time * 1000).toLocaleDateString() : '';
  metadata.textContent = date || tx.txid.slice(0, 8) + '…' + tx.txid.slice(-6);
  label.append(node('strong', direction), metadata);
  const value = node('span', '', 'activity-value');
  const amount = tx.delta == null ? 'Amount unavailable' : (tx.delta > 0 ? '+' : '') + sats(tx.delta);
  const status = tx.confirmed ? 'Confirmed' : 'In mempool';
  value.append(node('strong', amount), node('small', status, 'activity-status'));
  const witness = node('span', 'Witness', 'activity-witness');
  item.append(icon, label, value, witness);
  item.toggleAttribute('data-pending', !tx.confirmed);
  item.setAttribute('aria-label', [direction, amount, status, 'Inspect witness'].join(', '));
  item.addEventListener('click', () => openTransaction(tx.txid));
  row.append(item);
  return row;
}

function renderHistory(activity, canInspect, firstAddress = false) {
  const empty = byId('activity-empty');
  empty.textContent = firstAddress ? 'Syncing transactions…' : 'No transactions yet. Receive test coins to get started.';
  const key = JSON.stringify(activity);
  if (key === historySignature) {
    if (historyCanInspect !== canInspect) {
      for (const item of byId('activity-list').querySelectorAll('button')) item.disabled = !canInspect;
      historyCanInspect = canInspect;
    }
    return;
  }
  historySignature = key;
  historyCanInspect = canInspect;
  let pending = 0;
  const rows = document.createDocumentFragment();
  for (const tx of activity) {
    if (!tx.confirmed) pending++;
    rows.append(transactionRow(tx, canInspect));
  }
  const list = byId('activity-list');
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset.txid : undefined;
  list.replaceChildren(rows);
  if (focused) [...list.querySelectorAll('button')].find(item => item.dataset.txid === focused)?.focus({ preventScroll: true });
  const pendingCount = byId('activity-pending');
  pendingCount.hidden = pending === 0;
  pendingCount.textContent = pending + ' in mempool';
  empty.hidden = activity.length > 0;
}

function hideToast() {
  clearTimeout(toastTimer);
  lastPayment = undefined;
  toast.hidePopover?.();
  toast.hidden = true;
  byId('payment-toast-title').textContent = '';
  byId('payment-toast-amount').textContent = '';
}

function expireToast() {
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (toast.matches(':hover') || toast.contains(document.activeElement)) expireToast();
    else hideToast();
  }, 9000);
}

export function placeToast() {
  if (!lastPayment) return;
  const activeDialog = openedDialogs.at(-1);
  if (activeDialog?.querySelector('.faucet-body form:not([hidden])')) return;
  const target = activeDialog ?? document.body;
  if (toast.parentElement !== target) {
    toast.hidePopover?.();
    target.append(toast);
  }
  toast.hidden = false;
  if (toast.showPopover && !toast.matches(':popover-open')) toast.showPopover();
  expireToast();
}

for (const dialog of document.querySelectorAll('dialog')) {
  new MutationObserver(() => {
    const index = openedDialogs.indexOf(dialog);
    if (index >= 0) openedDialogs.splice(index, 1);
    if (dialog.open) {
      openedDialogs.push(dialog);
      if (!toast.hidden) hideToast();
    }
    placeToast();
  }).observe(dialog, { attributes: true, attributeFilter: ['open'] });
}

function showPayments(payments) {
  const [first] = payments;
  const confirmed = payments.every(tx => tx.confirmed);
  const title = payments.length === 1 ? (confirmed ? 'Payment confirmed' : 'Payment received')
    : confirmed ? 'Payments confirmed' : 'Payments received';
  const amount = payments.reduce((sum, tx) => sum + tx.delta, 0);
  lastPayment = first.txid;
  toast.toggleAttribute('data-confirmed', confirmed);
  byId('payment-toast-title').textContent = title;
  byId('payment-toast-amount').textContent = '+' + sats(amount) + (confirmed ? '' : ' · Awaiting confirmation');
  placeToast();
}

function checkPayments(snapshot) {
  const initial = walletId !== snapshot.id;
  if (initial) {
    resetDashboardState();
    walletId = snapshot.id;
    firstScanAt = (snapshot.cachedAt ?? Date.now()) / 1000;
  }
  const receive = new Set();
  for (const row of snapshot.watched) {
    if (row.branch !== 0) continue;
    for (const tx of row.history ?? []) if (tx.delta > 0) receive.add(tx.txid);
    for (const coin of row.utxos ?? []) if (coin.value > 0) receive.add(coin.txid);
  }
  const receipts = [];
  for (const tx of snapshot.activity) {
    const previous = seen.get(tx.txid);
    const incoming = tx.delta > 0 && !tx.outgoing && receive.has(tx.txid);
    if (!snapshot.cached && (!initial || snapshot.freshWallet) && incoming) {
      if (!tx.confirmed && !previous?.pending && !previous?.confirmed) receipts.push(tx);
      if (tx.confirmed && !previous?.confirmed &&
          (previous?.pending || (!previous && (!tx.time || tx.time >= firstScanAt - 300)))) receipts.push(tx);
    }
    seen.set(tx.txid, {
      pending: !!(previous?.pending || incoming && !tx.confirmed),
      confirmed: !!(previous?.confirmed || tx.confirmed)
    });
  }
  if (receipts.length) showPayments(receipts);
  else if (lastPayment && !snapshot.activity.some(tx => tx.txid === lastPayment && !tx.outgoing)) hideToast();
}

byId('payment-toast-dismiss').addEventListener('click', hideToast);

function resetDashboardState() {
  seen.clear();
  hideToast();
  walletId = undefined;
}

export function resetDashboard() {
  resetDashboardState();
  clearFirstPayment();
}

export function clearFirstPayment() {
  hideToast();
  historySignature = undefined;
  byId('balance-label').textContent = 'Wallet balance';
  const amount = byId('balance');
  amount.textContent = '—';
  amount.classList.remove('balance-pending-total');
  byId('balance-details').hidden = true;
  byId('balance-details').open = false;
  byId('guide-faucet').hidden = false;
  byId('activity-pending').hidden = true;
  byId('activity-list').replaceChildren();
  byId('activity-empty').hidden = false;
  byId('activity-empty').textContent = 'Syncing transactions…';
}

export function renderDashboard(snapshot, canInspect = !snapshot.cached) {
  renderBalance({
    confirmed: snapshot.spendable,
    unconfirmed: snapshot.mempoolSpendable,
    pending: snapshot.pending,
    reserved: (snapshot.reservedConfirmed ?? 0) + (snapshot.reservedUnconfirmed ?? 0),
    hasCoins: !!snapshot.coins?.length
  });
  renderHistory(snapshot.activity, canInspect);
  checkPayments(snapshot);
}

export function renderFirstPayment(row) {
  const outputs = new Map();
  let confirmed = 0;
  let unconfirmed = 0;
  for (const coin of row.utxos) {
    if (coin.value <= 0) continue;
    if (coin.confirmed) confirmed += coin.value;
    else unconfirmed += coin.value;
    const tx = outputs.get(coin.txid);
    outputs.set(coin.txid, { txid: coin.txid, confirmed: coin.confirmed, delta: coin.value + (tx?.delta ?? 0) });
  }
  for (const tx of row.history) {
    const output = outputs.get(tx.txid);
    outputs.set(tx.txid, tx.delta == null && output ? { ...tx, delta: output.delta } : tx);
  }
  const activity = [...outputs.values()].sort((a, b) => Number(a.confirmed) - Number(b.confirmed) || (b.time ?? 0) - (a.time ?? 0));
  renderBalance({ confirmed, unconfirmed, pending: row.pending, firstAddress: true });
  renderHistory(activity, false, true);
  checkPayments({ id: row.id, freshWallet: true, activity, watched: [row] });
  return activity;
}
