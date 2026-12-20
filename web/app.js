import * as wallet from './controller.js';
import { qrSvg } from './qr.js';
import { renderShowcase, clearShowcase } from './showcase.js';
import { openSignedWitness } from './showcase.js';
import { renderDashboard, renderFirstPayment, resetDashboard, clearFirstPayment, placeToast } from './dashboard.js';
import { renderCoinControl, resetCoinControl, setCoinSource, coinSelection, coinPicker, clearCoinSelection } from './coins.js';
import { getFaucetInfo, claimTestCoins } from './faucet.js';
import './dialog-viewport.js';

const byId = id => document.getElementById(id);
const dialog = byId('wallet-dialog');
const content = byId('dialog-content');
const close = dialog.querySelector('.close');
const sats = value => new Intl.NumberFormat().format(value);
const recoveryProfileActions = {
  v4: 'Open policy wallet (v4)',
  v3: 'Open legacy v3 wallet',
  v2: 'Open legacy v2 wallet',
  v1: 'Open legacy v1 wallet'
};
let saved = null;
let unlocked = false;
let profile;
let state = null;
let firstReceiveAddress;
let firstWatch;
let firstPayment;
let syncProgress;
let busy;
let scanning = false;
let watching = false;
let watchDelay;
let syncError;
let lastSyncAt;
let paymentOpen = false;
let generation = 0;
let stopWatching;
let updateReceive;
let updateFaucet;
let updatePaymentControls;
const registryProfile = () => wallet.isRegistry() || ["v4", "v5", "v6", "v7"].includes(profile);
const activePolicyLabel = () => wallet.policyLabel(wallet.activePolicy() ?? profile);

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
  updateReceive = updateFaucet = updatePaymentControls = undefined;
  byId('dialog-title').textContent = title;
  content.replaceChildren(...items);
  content.scrollTop = 0;
  if (!dialog.open) dialog.showModal();
  else close.focus();
}

function lockedView() {
  ++generation;
  stopWatching?.();
  stopWatching = undefined;
  finishWatch();
  updateReceive = updateFaucet = updatePaymentControls = undefined;
  clearShowcase();
  resetDashboard();
  resetCoinControl();
  scanning = false;
  syncError = undefined;
  lastSyncAt = undefined;
  paymentOpen = false;
  unlocked = false;
  profile = undefined;
  state = null;
  firstReceiveAddress = undefined;
  firstWatch = firstPayment = syncProgress = undefined;
  byId('open-faucet').disabled = true;
  byId('welcome').hidden = false;
  byId('dashboard').hidden = true;
  byId('open-settings').hidden = !saved;
  byId('open-policy').hidden = true;
  byId('create').hidden = saved;
  byId('restore').hidden = saved;
  byId('unlock').hidden = saved !== 'demo' && saved !== 'password';
  byId('unlock').textContent = saved === 'demo' ? 'Reopen test wallet' : 'Unlock wallet';
  byId('startup').textContent = {
    demo: 'Your test wallet is saved on this browser.',
    password: 'This browser has a password-protected test wallet.',
    damaged: 'Open Settings to remove the damaged wallet, then restore using your recovery words.'
  }[saved] ?? '';
  byId('refresh').disabled = false;
}

function showDashboard(active) {
  profile = active;
  const policy = wallet.policyRegistry().find(item => item.id === active);
  byId('welcome').hidden = true;
  byId('dashboard').hidden = false;
  byId('wallet-profile').textContent = wallet.policyLabel(profile);
  byId('canopy-tree-description').textContent = policy?.summary
    ? `${policy.title} · ${policy.summary}`
    : 'Hashcover · Either leaf can spend this output.';
  byId('session-reminder').hidden = saved;
  byId('open-settings').hidden = false;
  byId('open-policy').hidden = !wallet.isRegistry();
}

function showPreview(snapshot, release) {
  saved = snapshot.saved;
  showDashboard(snapshot.policy ?? snapshot.profile);
  renderSnapshot(snapshot);
  if (dialog.open) dialog.close();
  release?.();
}

function dashboard() {
  const active = wallet.activePolicy();
  const snapshot = wallet.cachedSnapshot();
  if (profile !== active || state?.cached && state.id !== snapshot?.id) {
    if (profile) lockedView();
    if (dialog.open) dialog.close();
  }
  unlocked = true;
  showDashboard(active);
  if (dialog.open && byId('dialog-title').textContent === 'Wallet settings') settingsDialog();
  if (snapshot) renderSnapshot(snapshot);
  refresh();
  watchVisible();
}

function showOpenedWallet(result) {
  saved = result.saved;
  dashboard();
  if (result.profileWarning) notice(result.profileWarning, true);
}

function activeReceiveAddress() {
  return state ? state.address : firstReceiveAddress;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : 'The wallet could not complete this action.';
}

async function task(node, action, working = 'Working…') {
  if (busy) return;
  const token = { node };
  busy = token;
  const release = () => {
    if (busy === token) busy = undefined;
  };
  notice();
  const previous = node.textContent;
  node.disabled = true;
  node.textContent = working;
  const dialogError = el('p', '', 'notice');
  dialogError.hidden = true;
  dialogError.setAttribute('role', 'alert');
  dialogError.dataset.error = '';
  try {
    await action(release);
  } catch (error) {
    if (dialog.open) {
      content.querySelector('[role=alert]')?.remove();
      dialogError.textContent = errorMessage(error);
      dialogError.hidden = false;
      content.prepend(dialogError);
      content.scrollTop = 0;
    } else notice(errorMessage(error), true);
  } finally {
    release();
    node.disabled = false;
    node.textContent = previous;
    updateReceive?.();
    updatePaymentControls?.();
  }
}

function submit(form, label, action, waiting) {
  const node = button(label, () => {}, 'primary');
  node.type = 'submit';
  form.append(node);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (node.disabled) return;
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
  const protect = submit(form, 'Set wallet password', async () => {
    if (password.value !== confirm.value) throw new Error('The passwords do not match.');
    ({ saved } = await wallet.save(password.value));
    password.value = confirm.value = '';
    byId('session-reminder').hidden = true;
    dialog.close();
    notice('Password protection enabled.');
  }, 'Encrypting…');
  form.append(actions(protect));
  modal('Set wallet password', el('p', 'Canopy will ask for this password when you open your test wallet on this browser.'), form);
}

function restoreDialog() {
  const form = el('form');
  const words = document.createElement('textarea');
  Object.assign(words, {required: true, autocomplete: 'off', spellcheck: false, autocapitalize: 'none', rows: 4});
  const profile = document.createElement('select');
  for (const version of ['v4', 'v3', 'v2', 'v1']) profile.add(new Option(wallet.walletProfiles[version], version));
  const hint = el('p', 'Choose the recovery profile from your backup. The v4 policy wallet scans v4–v7 branches from the same seed, so old coins stay discoverable after policy rotation. Backups before Canopy v2 use v1.', 'fine');
  hint.id = 'restore-profile-hint';
  profile.setAttribute('aria-describedby', hint.id);
  form.append(field('Wallet profile', profile), hint, field('Your 12 recovery words', words));
  submit(form, 'Restore wallet', async () => {
    const result = await wallet.restore(words.value.toLowerCase(), profile.value);
    words.value = '';
    showOpenedWallet(result);
  }, 'Restoring…');
  modal('Restore a test wallet', el('p', 'Enter your Canopy test phrase. Never enter a real wallet phrase.'), form);
}

function unlockDialog() {
  const form = el('form');
  const password = input('password', { required: true, autocomplete: 'current-password' });
  form.append(field('Wallet password', password));
  submit(form, 'Unlock', async release => {
    const secret = password.value;
    password.value = '';
    await reopenWallet(preview => wallet.unlock(secret, preview), release);
  }, 'Decrypting…');
  modal('Unlock test wallet', form);
}

async function reopenWallet(open, release) {
  const attempt = generation;
  try {
    const result = await open(snapshot => {
      if (attempt === generation) showPreview(snapshot, release);
    });
    if (attempt === generation) showOpenedWallet(result);
  } catch (error) {
    if (attempt === generation && profile && !unlocked) {
      if (dialog.open) dialog.close();
      lockedView();
    }
    throw error;
  }
}

async function prepareReceive() {
  const attempt = generation;
  const address = await wallet.prepareFreshReceive().catch(() => undefined);
  if (!unlocked || attempt !== generation || state || firstReceiveAddress || !address) return;
  firstReceiveAddress = address;
  renderSync();
  updateFaucet?.();
}

function renderSync() {
  const updating = !unlocked || scanning || watching && !watchDelay || !syncError && (!state || state.cached);
  const stale = state && (state.cached || updating || syncError);
  const label = byId('chain-status');
  const detail = byId('sync-detail');
  const time = lastSyncAt ? new Date(lastSyncAt) : undefined;
  const phase = updating ? 'updating' : syncError ? 'failed' : 'ready';
  setCoinSource(state ? state.cached || syncError ? 'Saved outputs' : '' : 'Waiting for balance');
  label.dataset.sync = phase;
  label.toggleAttribute('data-updating', updating);
  label.textContent = state ? `${stale ? 'Saved' : state.live ? 'Live' : 'Auto-refresh'} · Block ${sats(state.height)}`
    : firstWatch ? firstWatch.live ? 'Watching first address' : 'Checking first address'
    : updating ? 'Checking connection' : 'Sync unavailable';
  label.title = time ? `Last synced ${time.toLocaleString()}` : '';
  const savedTime = !time ? '' : time.toDateString() === new Date().toDateString()
    ? time.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : time.toLocaleDateString([], { month: 'short', day: 'numeric' });
  const detailText = updating ? syncProgress ?? (savedTime ? `Updating · ${savedTime}` : 'Updating…')
    : syncError ? savedTime ? `Update failed · ${savedTime}` : 'Update failed'
    : '';
  if (detail.textContent !== detailText) detail.textContent = detailText;
  detail.title = syncError || label.title;
  byId('refresh').disabled = !unlocked || scanning || watching;
  const receive = !!activeReceiveAddress();
  for (const id of ['receive', 'guide-receive', 'open-faucet']) byId(id).disabled = !receive;
  updateReceive?.();
  updatePaymentControls?.();
}

function clearDiscovery() {
  if (firstPayment) clearFirstPayment();
  firstWatch = firstPayment = syncProgress = undefined;
}

function discoveryCallbacks(attempt) {
  const current = () => unlocked && !state && attempt === generation;
  return {
    onProgress: ({ scanned, deriving, derived, checking }) => {
      if (!current()) return;
      syncProgress = deriving ? `Deriving ${derived}/${deriving} keys…`
        : `Scanning ${scanned + (checking ?? 0)} addresses…`;
      const detail = byId('sync-detail');
      if (detail.textContent !== syncProgress) detail.textContent = syncProgress;
    },
    onFirstAddress: (address, { live }) => {
      if (!current()) return;
      firstReceiveAddress = address;
      firstWatch = { address, live };
      renderSync();
      updateFaucet?.();
    },
    onFirstPayment: row => {
      if (!current()) return;
      firstPayment = { ...row, history: renderFirstPayment(row) };
      updateReceive?.();
    }
  };
}

async function refresh() {
  if (!unlocked || scanning || watching) return;
  scanning = true;
  const attempt = generation;
  clearDiscovery();
  renderSync();
  if (!state && !firstReceiveAddress) prepareReceive();
  try {
    const snapshot = await wallet.sync(discoveryCallbacks(attempt));
    if (!unlocked || attempt !== generation) return;
    renderSnapshot(snapshot);
  } catch (error) {
    if (unlocked && attempt === generation) {
      clearDiscovery();
      syncError = errorMessage(error);
    }
  } finally {
    if (attempt === generation) {
      scanning = false;
      renderSync();
    }
  }
}

function finishWatch() {
  watching = false;
  clearTimeout(watchDelay);
  watchDelay = undefined;
}

function watchVisible(immediate = false) {
  if (!unlocked || document.hidden) {
    stopWatching?.();
    stopWatching = undefined;
    finishWatch();
    firstWatch = undefined;
    if (unlocked) renderSync();
  } else if (!stopWatching) {
    const attempt = generation;
    stopWatching = wallet.watchWallet({
      immediate,
      ...discoveryCallbacks(attempt),
      onStart: () => {
        if (attempt !== generation) return;
        clearDiscovery();
        watching = true;
        if (verified()) watchDelay = setTimeout(() => {
          watchDelay = undefined;
          renderSync();
        }, 400);
        renderSync();
      },
      onSnapshot: snapshot => {
        if (attempt !== generation) return;
        finishWatch();
        renderSnapshot(snapshot);
      },
      onError: error => {
        if (attempt !== generation) return;
        finishWatch();
        clearDiscovery();
        syncError = errorMessage(error);
        renderSync();
      }
    });
  }
}

function renderSnapshot(snapshot) {
  if (!snapshot.cached) {
    syncError = undefined;
    lastSyncAt = Date.now();
  } else lastSyncAt = snapshot.cachedAt;
  state = snapshot;
  firstReceiveAddress = undefined;
  firstWatch = firstPayment = syncProgress = undefined;
  renderDashboard(snapshot, unlocked);
  renderCoinControl(snapshot);
  if (unlocked) renderShowcase(snapshot);
  renderSync();
  updateFaucet?.();
}

function verified() {
  return unlocked && state && !state.cached && !syncError;
}

function paymentReady() {
  return verified() && !scanning && !watching;
}

function watchReceiveAddress(address) {
  if (!unlocked || !(address === firstReceiveAddress || !state?.cached && state?.watched.some(row => row.address === address))) return false;
  wallet.watchAddress(address);
  return true;
}

function showPaymentReadiness(body, ...controls) {
  const row = el('div', '', 'payment-sync');
  const message = el('p', '', 'fine');
  message.setAttribute('role', 'status');
  const retry = button('Retry sync', refresh, 'secondary');
  row.append(message, retry);
  updatePaymentControls = () => {
    if (!body.isConnected) return;
    const ready = paymentReady();
    const failed = syncError && !scanning && !watching;
    for (const control of controls) control.disabled = !ready || busy?.node === control;
    message.textContent = verified() ? '' : failed ? 'Balance update failed.' : 'Waiting for the balance to update.';
    retry.hidden = !failed;
    row.hidden = verified();
  };
  body.prepend(row);
  updatePaymentControls();
}

function faucetDialog() {
  const form = el('form');
  const address = el('div', '', 'address');
  address.id = 'faucet-address';
  const recipient = el('details', '', 'faucet-recipient');
  const recipientToggle = el('summary');
  const addressPreview = el('code', '', 'faucet-address-preview');
  addressPreview.setAttribute('aria-hidden', 'true');
  recipientToggle.append(el('span', 'Receiving address'), addressPreview);
  recipient.append(recipientToggle, address);
  const fallback = el('a', 'Open SHRINCSnet faucet', 'external');
  fallback.id = 'wallet-faucet';
  fallback.target = '_blank';
  fallback.rel = 'noopener noreferrer';
  const status = el('p', 'Checking faucet availability…', 'fine faucet-status');
  status.id = 'faucet-status';
  status.setAttribute('role', 'status');
  const claimError = el('p', '', 'notice faucet-error');
  claimError.hidden = true;
  claimError.setAttribute('role', 'alert');
  claimError.dataset.error = '';
  const options = el('fieldset', '', 'faucet-options');
  options.disabled = true;
  const amount = input('number', { required: true, inputMode: 'numeric', step: 1 });
  amount.setAttribute('aria-describedby', status.id);
  const amountField = field('Amount in sats', amount);
  amountField.className = 'faucet-amount';
  const presetRow = el('div', '', 'faucet-presets');
  const presets = [1, 10, 50, 100].map(millions => {
    const value = millions * 1_000_000;
    const pick = button(millions + 'M', () => {
      amount.value = String(value);
      selectPreset();
    });
    pick.setAttribute('aria-label', sats(value) + ' sats');
    presetRow.append(pick);
    return { value, pick };
  });
  amount.addEventListener('input', selectPreset);
  options.append(amountField, presetRow);
  form.append(options);
  let current;
  let claiming = false;
  let limits;

  function selectPreset() {
    for (const { value, pick } of presets) pick.setAttribute('aria-pressed', String(amount.valueAsNumber === value));
  }

  function showAddress() {
    if (!form.isConnected || claiming) return;
    current = activeReceiveAddress();
    address.textContent = current ?? 'No receive address available.';
    addressPreview.textContent = current ? current.slice(0, 9) + '…' + current.slice(-6) : '';
    fallback.hidden = !current;
    if (current) fallback.href = wallet.faucetUrl(current);
    else fallback.removeAttribute('href');
    options.disabled = request.disabled = !current || !limits || !unlocked;
  }

  const request = el('button', 'Request test coins', 'primary');
  request.type = 'submit';
  request.disabled = true;
  form.append(request);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (request.disabled) return;
    claimError.hidden = true;
    task(request, async () => {
      try {
        const requestedAddress = current;
        if (!requestedAddress || requestedAddress !== activeReceiveAddress())
          throw new Error('Review your current receiving address before requesting test coins.');
        const value = amount.valueAsNumber;
        if (!Number.isSafeInteger(value) || value < limits.min || value > limits.max)
          throw new Error('Enter an amount within the faucet limits.');
        claiming = true;
        options.disabled = true;
        fallback.removeAttribute('href');
        await wallet.verifyFaucetAddress(requestedAddress);
        if (requestedAddress !== activeReceiveAddress())
          throw new Error('Review your current receiving address before requesting test coins.');
        const txid = await claimTestCoins(requestedAddress, value);
        const explorer = el('a', 'View transaction');
        explorer.href = wallet.explorerTx(txid);
        explorer.target = '_blank';
        explorer.rel = 'noopener noreferrer';
        status.replaceChildren(el('strong', 'Test coins requested.'), document.createTextNode(' '), explorer);
        status.className = 'notice faucet-result';
        fallback.hidden = true;
        form.remove();
        placeToast();
        watchReceiveAddress(requestedAddress);
      } catch (error) {
        claimError.textContent = errorMessage(error);
        claimError.hidden = false;
        claimError.scrollIntoView({ block: 'nearest' });
      } finally {
        claiming = false;
      }
    }, 'Requesting…').finally(showAddress);
  });
  const body = el('div', '', 'faucet-body');
  body.append(form, claimError, status, recipient, fallback);
  modal('Get test coins', body);
  updateFaucet = showAddress;
  showAddress();
  getFaucetInfo().then(info => {
    if (!form.isConnected) return;
    limits = info;
    amount.min = String(info.min);
    amount.max = String(info.max);
    amount.value = String(info.defaultSats);
    for (const { value, pick } of presets) pick.disabled = value < info.min || value > info.max;
    selectPreset();
    status.textContent = `${sats(info.min)}–${sats(info.max)} sats per request. ${Math.ceil(info.cooldownSeconds / 60)} min cooldown.`;
    showAddress();
  }).catch(() => {
    if (!form.isConnected) return;
    form.hidden = true;
    status.textContent = 'Canopy couldn’t reach the faucet. Try opening the faucet page.';
    placeToast();
  });
}

function receiveDialog() {
  const box = el('div', '', 'fields');
  const qr = el('div', '', 'qr');
  qr.setAttribute('role', 'img');
  qr.setAttribute('aria-label', 'QR code for the SHRINCSnet test wallet address');
  const address = el('div', '', 'address');
  let current = activeReceiveAddress();
  if (!current) throw new Error('This wallet has reached the receive address limit. Recover it with a wallet that supports a wider address range.');
  let fromPreview = Boolean(state?.cached);
  let watched;
  let paymentSignature;
  const attempt = generation;
  const copy = button('Copy address', async () => task(copy, async () => {
    await navigator.clipboard.writeText(current);
    status.textContent = 'Address copied.';
  }, 'Copying…'));
  const next = button('New address', () => task(next, async () => {
    const issued = await wallet.nextAddress();
    if (attempt !== generation) return;
    state = { ...state, address: issued };
    watched = issued;
    if (box.isConnected) update(issued);
    updateFaucet?.();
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
    if (fromPreview && (state?.cached || !current) && current !== state?.address) update(state?.address);
    if (!state?.cached) fromPreview = false;
    copy.disabled = !current || busy?.node === copy;
    next.disabled = !paymentReady() || busy?.node === next;
    if (current && watched !== current && watchReceiveAddress(current)) watched = current;
    const row = firstPayment?.address === current ? firstPayment : state?.watched.find(item => item.address === current);
    const coin = row?.utxos.find(utxo => !utxo.confirmed && utxo.value > 0) ??
      row?.utxos.find(utxo => utxo.confirmed && utxo.value > 0);
    const funding = row?.history.find(tx => !tx.confirmed && tx.delta > 0) ??
      (coin && !coin.confirmed ? { ...coin, delta: coin.value } : undefined) ??
      row?.history.find(tx => tx.confirmed && tx.delta > 0) ??
      (coin ? { ...coin, delta: coin.value } : undefined);
    const watch = firstWatch?.address === current ? firstWatch : undefined;
    const stale = Boolean(state?.cached || syncError && !watch);
    const signature = JSON.stringify([funding, stale, verified(), watch?.live]);
    if (signature === paymentSignature) return;
    paymentSignature = signature;
    payment.toggleAttribute('data-funded', !!funding);
    payment.toggleAttribute('data-confirmed', !!funding?.confirmed);
    if (!funding) {
      payment.textContent = !current ? 'Canopy is checking your current receive address.'
        : stale ? 'This address is ready. Payment status has yet to update.'
        : verified() || watch?.live ? 'Watching this address for incoming test coins.'
        : watch ? 'Checking this address for incoming test coins.'
        : 'Your address is ready. Canopy is still scanning for payments.';
      return;
    }
    const link = el('a', 'View transaction ↗');
    link.href = wallet.explorerTx(funding.txid);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    payment.replaceChildren(el('strong', `${stale ? 'Saved · ' : ''}Received ${sats(funding.delta)} sats`),
      document.createTextNode(funding.confirmed ? ' · Confirmed. ' : ' · Awaiting confirmation. '), link);
  }
  function update(value) {
    current = value;
    address.textContent = value ?? 'No receive address available.';
    qr.hidden = faucet.hidden = !value;
    qr.replaceChildren(...(value ? [qrSvg(value)] : []));
    if (value) faucet.href = wallet.faucetUrl(value);
    else faucet.removeAttribute('href');
    status.textContent = '';
  }
  box.append(qr, el('p', 'Receiving policy · ' + activePolicyLabel(), 'fine'), address,
    actions(copy, next), faucet, status, payment);
  update(current);
  modal('Receive test coins', box);
  updateReceive = updatePayment;
  updatePayment();
}

function sendDialog(initial = {}) {
  const form = el('form');
  const registry = registryProfile();
  const legacyProfile = wallet.activeProfile();
  const defaultSelection = coinSelection();
  let selectedOutpoints = Object.hasOwn(initial, 'selectedOutpoints') ? initial.selectedOutpoints : defaultSelection.selectedOutpoints;
  const destination = input('text', {required: true, value: initial.address ?? '', placeholder: 'tb1…', autocomplete: 'off', spellcheck: false, autocapitalize: 'none'});
  const amount = input('number', {required: true, min: 1, step: 1, value: initial.amount || '', inputMode: 'numeric'});
  const max = input('checkbox', { checked: initial.amount === 0 });
  const maxField = field('Send maximum available', max);
  maxField.replaceChildren(max, document.createTextNode('Send maximum available'));
  maxField.className = 'check';
  const rate = input('number', {required: true, min: 1, max: 1000, step: 1, value: initial.rate ?? 2, inputMode: 'numeric'});
  const pending = input('checkbox', { checked: initial.includeUnconfirmed ?? defaultSelection.includeUnconfirmed });
  const pendingField = field('Allow unconfirmed inputs', pending);
  pendingField.replaceChildren(pending, document.createTextNode('Allow unconfirmed inputs'));
  pendingField.className = 'check';
  pendingField.hidden = !state?.mempoolSpendable;
  const mode = document.createElement('select');
  if (registry) {
    mode.add(new Option('High assurance · best hybrid per coin', 'hybrid'));
    mode.add(new Option('Schnorr only (v4 inputs)', 'schnorr'));
    mode.add(new Option('P-521 + SHRINCS', 'p521-shrincs'));
    mode.add(new Option('Schnorr + SHRINCS', 'schnorr-shrincs'));
    mode.value = initial.mode ?? 'hybrid';
  } else if (legacyProfile === 'v3') {
    mode.add(new Option('Schnorr only', 'schnorr'));
    mode.add(new Option('Schnorr + SHRINCS', 'hybrid'));
    mode.value = initial.mode ?? 'hybrid';
  } else {
    mode.add(new Option('Schnorr', 'schnorr'));
    mode.add(new Option('SHRINCS (larger signature)', 'shrincs'));
    mode.value = initial.mode ?? 'schnorr';
  }
  const selectionField = el('div', '', 'coin-send-field');
  const selectionLabel = el('span');
  const choose = button('Choose outputs', () => coinPicker({
    selectedOutpoints, includeUnconfirmed: pending.checked
  }, selection => {
    selectedOutpoints = selection.selectedOutpoints;
    pending.checked = selection.includeUnconfirmed;
    updateSelection();
  }));
  selectionField.append(selectionLabel, choose);
  function updateSelection() {
    const outputs = new Set(selectedOutpoints);
    const found = (state?.coins ?? []).filter(coin => outputs.has(coin.txid + ':' + coin.vout));
    const available = found.reduce((sum, coin) => sum + coin.value, 0);
    selectionLabel.textContent = !selectedOutpoints ? 'Automatic input selection'
      : found.length !== outputs.size ? 'Some selected outputs are unavailable'
      : outputs.size + (outputs.size === 1 ? ' output' : ' outputs') + ' selected · ' + sats(available) + ' sats';
    pendingField.hidden = !state?.mempoolSpendable && !found.some(coin => !coin.confirmed);
    maxField.lastChild.textContent = selectedOutpoints ? 'Send maximum from selected outputs' : 'Send maximum available';
  }
  updateSelection();
  max.addEventListener('change', () => { amount.disabled = max.checked; });
  amount.disabled = max.checked;
  form.append(field('Recipient address', destination), field('Amount in sats', amount), maxField,
    selectionField, pendingField, field('Fee rate in sat/vB', rate), field('Signing method', mode));
  const review = submit(form, 'Review transaction', async () => {
    const entered = destination.value.trim();
    const address = entered === entered.toUpperCase() ? entered.toLowerCase() : entered;
    const values = { address, amount: max.checked ? 0 : amount.valueAsNumber, rate: rate.valueAsNumber,
      mode: mode.value, includeUnconfirmed: pending.checked, selectedOutpoints };
    reviewDialog(values, await wallet.quote(values));
  }, 'Estimating fees…');
  const signingHint = registry
    ? `High assurance picks each input's policy-specific hybrid path, so old coins and newer high-assurance coins can be spent together. Change returns to ${activePolicyLabel()}. P-521 paths need a Hashstone-enabled node to broadcast.`
    : legacyProfile === 'v3'
      ? 'The Schnorr path uses one signature. The hybrid path requires a separate Schnorr signature plus SHRINCS, so it costs more in fees.'
      : 'Either signature can spend this input. SHRINCS signatures take more space and cost more in fees.';
  modal('Send test coins', el('p', signingHint, 'fine'), form);
  showPaymentReadiness(form, review);
  const updateReadiness = updatePaymentControls;
  updatePaymentControls = () => {
    if (!form.isConnected) return;
    updateSelection();
    updateReadiness();
  };
}

function spendingPathSummary(quote) {
  const items = quote.inputSpending ?? [];
  if (!items.length) return;
  const counts = new Map();
  for (const item of items) {
    const label = item.pathName === 'Schnorr' ? 'Schnorr only' : item.pathName;
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  if (counts.size === 1) return counts.keys().next().value;
  return [...counts].map(([label, count]) => count + '× ' + label).join(' · ');
}

function reviewDialog(values, quote) {
  const details = el('dl', '', 'review');
  const legacyProfile = wallet.activeProfile();
  const summary = spendingPathSummary(quote);
  const signing = summary
    ? ['Signing path', summary]
    : legacyProfile === 'v3'
      ? ['Signing path', values.mode === 'hybrid' ? 'Schnorr + SHRINCS' : 'Schnorr only']
      : ['Signature', values.mode === 'shrincs' ? 'SHRINCS' : 'Schnorr'];
  for (const [label, value] of [
    ['Payment', `${sats(quote.amount)} sats`], ['Fee', `${sats(quote.fee)} sats`],
    ['Inputs value', `${sats(quote.total)} sats`], ['Change', `${sats(quote.change)} sats`],
    ['Transaction size', `${sats(quote.vsize)} vB`], ['Inputs', sats(quote.inputs)], signing
  ]) {
    const row = el('div');
    row.append(el('dt', label), el('dd', value));
    details.append(row);
  }
  if (registryProfile() && quote.changePolicy) {
    const row = el('div');
    row.append(el('dt', 'Change policy'), el('dd', wallet.policyLabel(quote.changePolicy)));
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
    body.append(el('p', `This payment uses ${quote.pendingInputs} unconfirmed input${quote.pendingInputs === 1 ? '' : 's'}.`, 'coin-selection-warning'));
  }
  const psbtTools = el('details');
  const exportDraft = button('Download unsigned PSBT', () => task(exportDraft, async () => {
    downloadText(await wallet.exportPsbt(), 'canopy-unsigned.psbt.txt');
  }, 'Checking funding…'));
  const loadSigned = button('Import signed PSBT', () => importPsbtDialog(values, quote));
  psbtTools.append(el('summary', 'Partially signed transaction (PSBT)'),
    el('p', 'Only a signed PSBT that matches this reviewed payment and spending path can be imported. Exported files contain transaction and address information.', 'fine'));
  if ((quote.inputSpending ?? []).some(item => item.signatureSizes?.length > 1))
    psbtTools.append(el('p', 'Each input requires both signatures for its reviewed hybrid path. Change returns to the active policy.', 'fine'));
  psbtTools.append(actions(exportDraft, loadSigned));
  const policyDetails = el('details', '', 'coin-review-ids');
  if (quote.inputSpending?.length) {
    policyDetails.append(el('summary', 'Input policies and paths (' + quote.inputSpending.length + ')'));
    for (const item of quote.inputSpending)
      policyDetails.append(el('code', `${item.policyName} · ${item.pathName}`));
  }
  const inputs = el('details', '', 'coin-review-ids');
  inputs.append(el('summary', (values.selectedOutpoints ? 'Manually selected' : 'Automatically selected') +
    ' inputs (' + quote.selected.length + ')'));
  for (const {txid, vout} of quote.selected) inputs.append(el('code', txid + ':' + vout));
  body.append(el('div', values.address, 'address'), details,
    ...(quote.inputSpending?.length ? [policyDetails] : []), inputs,
    actions(button('Edit payment', () => sendDialog(values)), sign), psbtTools);
  paymentOpen = true;
  modal('Review transaction', body);
  showPaymentReadiness(body, sign, exportDraft);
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
  showPaymentReadiness(form, accept);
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
    clearCoinSelection();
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
    el('p', 'Payment ' + sats(quote.amount) + ' sats. Total debit ' + sats(quote.amount + quote.fee) + ' sats.')
  );
  const spending = quote.inputSpending ?? [];
  const pathNames = [...new Set(spending.map(item => item.pathName))];
  const hashstone = spending.some(item => item.pathName?.includes('P-521'));
  if (spending.length) {
    const message = pathNames.length > 1
      ? 'Signed using mixed policy paths: ' + spendingPathSummary(quote) + '.'
      : pathNames[0] === 'Schnorr' ? 'Signed via the Schnorr-only path.' : `Signed via the ${pathNames[0]} path.`;
    body.append(el('p', message, 'fine'));
    if (hashstone)
      body.append(el('p', 'Broadcasting a Hashstone spend requires a node that supports the Hashstone P-521 draft.', 'fine'));
  }
  body.append(
    el('div', values.address, 'address'),
    id,
    actions(upload, exportHex, exportPsbt, inspect)
  );
  modal('Transaction signed', body);
  showPaymentReadiness(body, upload);
}

function policyDialog() {
  if (!unlocked || !wallet.isRegistry()) return;
  const current = wallet.activePolicy();
  const list = el('div', '', 'policy-grid');
  for (const policy of wallet.policyRegistry()) {
    const card = el('article', '', 'policy-card');
    if (policy.id === current) card.setAttribute('data-active', '');
    const head = el('div', '', 'policy-card-head');
    head.append(el('h3', wallet.policyLabel(policy.id)));
    if (policy.id === current) head.append(el('span', 'Active', 'profile-label'));
    card.append(head);
    if (policy.summary) card.append(el('p', policy.summary, 'policy-summary'));
    if (policy.description) card.append(el('p', policy.description, 'fine'));
    if (policy.leaves?.length) {
      const leaves = el('ul', '', 'policy-leaves');
      for (const leaf of policy.leaves) leaves.append(el('li', leaf.name));
      card.append(leaves);
    }
    if (policy.id !== current) {
      const apply = button('Use for next receive & change', () => task(apply, async () => {
        stopWatching?.();
        stopWatching = undefined;
        scanning = false;
        finishWatch();
        clearDiscovery();
        syncError = undefined;
        await wallet.rotatePolicy(policy.id);
        profile = wallet.activePolicy();
        const nextAddress = await wallet.receiveAddress().catch(() => undefined);
        if (nextAddress) {
          firstReceiveAddress = nextAddress;
          if (state) state = { ...state, address: nextAddress, policy: profile };
        }
        showDashboard(profile);
        dialog.close();
        renderSync();
        await refresh();
        watchVisible();
        notice('Next receive and change use ' + wallet.policyLabel(profile) + '. Existing coins keep their policies.');
      }, 'Rotating…'), 'primary');
      card.append(actions(apply));
    }
    list.append(card);
  }
  modal('Wallet policy', el('p', 'Rotation changes future receive and change addresses. Existing coins stay in the policy that created them, and recovery scans every policy branch from the same seed.'), list);
}

function settingsDialog() {
  const rows = [];
  if (profile && !unlocked) {
    const status = el('p', 'Opening wallet settings…', 'fine');
    status.setAttribute('role', 'status');
    modal('Wallet settings', status);
    return;
  }
  if (unlocked) {
    const backup = button('Show recovery phrase', () => task(backup, async () => {
      const registry = registryProfile();
      modal('Recovery phrase',
        el('p', registry
          ? 'Keep these words private. Restore with the Canopy policy wallet (v4); Canopy scans the policy branches from the same seed and discovers old coins.'
          : 'Keep these words private and save the recovery profile with them. Both are needed to recover these addresses.'),
        el('p', wallet.policyLabel(wallet.activePolicy()), 'profile-label'), phraseDetails(await wallet.backup()));
    }));
    const lock = button(saved === 'password' ? 'Lock wallet' : 'Close wallet', () => task(lock, async () => {
      await wallet.lock();
      dialog.close();
      lockedView();
    }));
    const watch = button('Export watch-only descriptors', () => task(watch, async () => {
      const registry = registryProfile();
      const legacyProfile = wallet.activeProfile();
      const perAddress = legacyProfile !== 'v1';
      if (perAddress && !verified()) throw new Error('Wait for address discovery to finish before exporting the watched range.');
      const descriptors = await wallet.watchDescriptors();
      const filename = registry ? 'canopy-policy-watch-only.txt'
        : legacyProfile === 'v3' ? 'canopy-v3-watch-only.txt' : 'canopy-watch-only.txt';
      const text = registry ? descriptors.descriptors.map(item => item.descriptor).join('\n')
        : descriptors.receiveDescriptor + '\n' + descriptors.changeDescriptor;
      const save = button('Download descriptors', () => downloadText(text, filename), 'primary');
      const description = registry
        ? `The file contains ${sats(descriptors.count)} policy-specific descriptors for every watched address.`
        : perAddress
          ? `The file contains ${sats(descriptors.receiveCount)} receive and ${sats(descriptors.changeCount)} change descriptors, in that order. Each covers one address. Export again for later addresses.`
          : 'The first line covers receive addresses. The second covers change. Compatible software can derive addresses using these public descriptors.';
      const compatibility = registry || legacyProfile === 'v4'
        ? 'Import with software that supports Hashstone P-521 descriptors and raw P2MR scripts. '
        : legacyProfile === 'v3' ? 'Import with software that supports Canopy v3 hybrid descriptors. ' : '';
      modal('Watch-only descriptors', el('p', description), el('p', compatibility + 'Share the file only with wallets you trust.', 'fine'), save);
    }));
    if (registryProfile()) rows.push(button('Wallet policy', policyDialog));
    rows.push(backup, watch);
    if (saved !== 'password') rows.push(button('Set wallet password', saveDialog));
    const currentRecovery = wallet.activeProfile();
    for (const [target, label] of Object.entries(recoveryProfileActions)) {
      if (target !== currentRecovery) rows.push(button(label, () => switchProfileDialog(target)));
    }
    rows.push(lock);
  }
  const reset = button('Remove wallet from browser', () => {
    const remove = button('Remove wallet', () => task(remove, async () => {
      await wallet.reset();
      saved = null;
      dialog.close();
      lockedView();
    }), 'danger');
    modal('Remove local wallet?', el('p', 'You’ll need your recovery phrase and recovery profile to open these addresses again. Policy rotation history is only a scan hint and does not affect recovery.'), actions(button('Cancel', settingsDialog), remove));
  }, 'danger');
  rows.push(reset);
  const storageInfo = saved === 'demo'
    ? 'This test wallet opens automatically on this browser. Anyone with access to this browser profile can open it.'
    : saved === 'password'
      ? 'This test wallet requires your password in this browser.'
      : unlocked
        ? 'This wallet is temporary. Save your recovery words before closing the wallet or refreshing the page.'
        : 'Use only test recovery words with Canopy.';
  const heading = profile ? [
    el('p', wallet.policyLabel(profile), 'profile-label'),
    ...(unlocked && registryProfile() ? [el('p', 'Recovery profile · ' + wallet.walletProfiles[wallet.activeProfile()], 'fine')] : [])
  ] : [];
  modal('Wallet settings', ...heading, el('p', storageInfo, 'fine'), actions(...rows));
}

function switchProfileDialog(target) {
  const title = target === 'v4' ? 'Open policy wallet (v4)' : 'Open Canopy ' + target;
  const open = button(title, () => task(open, async release => {
    let attempt = ++generation;
    const previous = state;
    const previousTime = lastSyncAt;
    const previousRecovery = wallet.activeProfile();
    stopWatching?.();
    stopWatching = undefined;
    scanning = false;
    finishWatch();
    clearDiscovery();
    firstReceiveAddress = undefined;
    renderSync();
    try {
      await wallet.switchProfile(target, snapshot => {
        if (attempt !== generation) return;
        lockedView();
        attempt = generation;
        showPreview(snapshot, release);
      });
    } catch (error) {
      const restored = wallet.activeProfile();
      if (restored !== previousRecovery || !restored) {
        if (dialog.open) dialog.close();
        lockedView();
        if (restored) {
          unlocked = true;
          showDashboard(wallet.activePolicy() ?? restored);
          if (previous) renderSnapshot({ ...previous, cached: true, cachedAt: previousTime });
        }
      }
      if (restored) watchVisible(true);
      throw error;
    }
    if (attempt === generation) dashboard();
  }, 'Opening wallet…'), 'primary');
  modal('Switch recovery wallet', el('p', wallet.walletProfiles[target], 'profile-label'),
    el('p', target === 'v4'
      ? 'This opens the Canopy policy wallet. It scans the v4–v7 branches from the same recovery words, so coins from every policy stay discoverable.'
      : 'Legacy recovery wallets are separate address sets with separate wallet IDs. Your coins stay in the wallet that received them. To rotate policies in place, use the v4 policy wallet’s Policy control.'),
    actions(button('Back to settings', settingsDialog), open));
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
  if (dialog.open) return;
  updateReceive = updateFaucet = updatePaymentControls = undefined;
  content.replaceChildren();
});
document.addEventListener('visibilitychange', () => watchVisible(true));

const create = byId('create');
create.addEventListener('click', () => task(create, async () => {
  showOpenedWallet(await wallet.create());
}, 'Creating test wallet…'));
byId('restore').addEventListener('click', restoreDialog);
byId('unlock').addEventListener('click', () => {
  if (saved === 'password') return unlockDialog();
  const reopen = byId('unlock');
  return task(reopen, release => reopenWallet(wallet.reopen, release), 'Opening test wallet…');
});
byId('refresh').addEventListener('click', refresh);
byId('open-faucet').addEventListener('click', faucetDialog);
byId('open-policy').addEventListener('click', policyDialog);
byId('open-settings').addEventListener('click', settingsDialog);
for (const id of ['receive', 'guide-receive', 'send']) {
  byId(id).addEventListener('click', async () => {
    try {
      if (id === 'send') sendDialog();
      else await task(byId(id), receiveDialog, 'Loading address…');
    } catch (error) {
      notice(errorMessage(error), true);
    }
  });
}

const setupButtons = ['create', 'restore', 'unlock'].map(byId);
for (const node of setupButtons) node.disabled = true;
try {
  const initial = await wallet.init(showPreview);
  saved = initial.saved;
  if (initial.reopened) showOpenedWallet(initial);
  else {
    if (profile && dialog.open) dialog.close();
    lockedView();
  }
  if (initial.error) notice(errorMessage(initial.error), true);
  if (initial.storageUnavailable) byId('startup').textContent = 'Browser storage is unavailable. Test wallets will close when you reload.';
  for (const node of setupButtons) node.disabled = false;
} catch (error) {
  if (profile && !unlocked) {
    if (dialog.open) dialog.close();
    lockedView();
  }
  byId('startup').textContent = 'Reload the page to try starting the wallet again.';
  notice(errorMessage(error), true);
}
