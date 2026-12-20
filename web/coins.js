const sats = new Intl.NumberFormat();
const outpoint = coin => coin.txid + ':' + coin.vout;
const policyLabels = { v1: 'v1', v2: 'Per-address', v3: 'Hybrid', v4: 'Everyday', v5: 'No-secp', v6: 'Dual-hybrid', v7: 'No-NIST' };
const path = coin => (coin.policy ? (policyLabels[coin.policy] ?? coin.policy) + ' · ' : '') +
  (coin.branch === 0 ? 'Receive' : 'Change') + ' / ' + coin.index;
const money = amount => sats.format(amount) + ' sats';
const card = document.getElementById('coin-control');
card?.classList.add('coin-card');
let walletId;
let coins = new Map();
let manual;
let drawPicker;
let picker;
let sourceLabel = '';

function node(tag, value = '', className = '') {
  const element = document.createElement(tag);
  element.textContent = value;
  element.className = className;
  return element;
}

function button(value, action, className = 'secondary') {
  const element = node('button', value, className);
  element.type = 'button';
  element.addEventListener('click', action);
  return element;
}

function total(outputs) {
  return outputs.reduce((sum, coin) => sum + coin.value, 0);
}

function breakdown(ids, allowPending) {
  const selected = [...ids].map(id => coins.get(id)).filter(Boolean);
  return {
    amount: total(selected),
    missing: ids.size - selected.length,
    blocked: !allowPending && selected.some(coin => !coin.confirmed)
  };
}

function coinBar(selected) {
  const output = node('div', '', 'coin-bar');
  output.setAttribute('aria-hidden', 'true');
  const outputs = [...coins.values()];
  const visible = outputs.slice(0, 40);
  for (const coin of visible) {
    const piece = node('span', '', coin.confirmed ? 'coin-bar-confirmed' : 'coin-bar-pending');
    piece.style.flexGrow = String(coin.value);
    if (selected?.has(outpoint(coin))) piece.classList.add('coin-bar-selected');
    output.append(piece);
  }
  if (outputs.length > visible.length) {
    const other = node('span', '', 'coin-bar-other');
    other.style.flexGrow = String(total(outputs.slice(visible.length)));
    output.append(other);
  }
  return output;
}

function amountLine(title, amount, shade = '') {
  const line = node('div', '', 'coin-amount-line ' + shade);
  line.append(node('span', title), node('strong', money(amount)));
  return line;
}

function paintCard() {
  if (!card || !coins.size && !manual) {
    if (card) card.hidden = true;
    return;
  }
  const focused = card.contains(document.activeElement) ? document.activeElement?.dataset.coinAction : undefined;
  const ids = new Set(manual?.selectedOutpoints);
  const outputs = [...coins.values()];
  const pending = outputs.filter(coin => !coin.confirmed);
  const heading = node('div', '', 'coin-card-head');
  const title = node('h2', 'Coin control');
  title.id = 'coin-control-title';
  heading.append(title, node('span', sats.format(outputs.length) + ' unspent', 'coin-count'));
  const amounts = node('div', '', 'coin-amounts');
  amounts.append(amountLine('Confirmed', total(outputs) - total(pending)));
  if (pending.length) amounts.append(amountLine('In mempool', total(pending), 'coin-amber'));
  const controls = node('div', '', 'actions');
  const choose = button(ids.size ? 'Edit selection' : 'Select outputs', () => coinPicker(coinSelection()));
  choose.dataset.coinAction = 'choose';
  controls.append(choose);
  if (ids.size) {
    const summary = breakdown(ids, manual.includeUnconfirmed);
    const invalid = summary.missing || summary.blocked;
    amounts.append(amountLine(invalid ? 'Selection needs review' : 'Selected', summary.amount, 'coin-selected-line'));
    const send = button('Send selected', () => document.getElementById('send').click(), 'primary');
    send.disabled = Boolean(invalid);
    send.dataset.coinAction = 'send';
    controls.append(send);
  }
  card.replaceChildren(heading, coinBar(ids), amounts, controls);
  card.hidden = false;
  if (focused) card.querySelector('[data-coin-action="' + focused + '"]')?.focus({ preventScroll: true });
}

export function renderCoinControl(snapshot) {
  if (snapshot.id !== walletId) {
    resetCoinControl();
    walletId = snapshot.id;
  }
  const next = new Map((snapshot.coins ?? []).map(coin => [outpoint(coin), coin]));
  if (next.size === coins.size && [...next].every(([id, coin]) => {
    const previous = coins.get(id);
    return previous?.value === coin.value && previous.confirmed === coin.confirmed && previous.policy === coin.policy;
  })) return;
  coins = next;
  paintCard();
  drawPicker?.();
}

export function resetCoinControl() {
  picker?.close();
  sourceLabel = '';
  walletId = undefined;
  coins.clear();
  manual = undefined;
  if (card) {
    card.hidden = true;
    card.replaceChildren();
  }
}

export function setCoinSource(label) {
  if (sourceLabel === label) return;
  sourceLabel = label;
  const badge = picker?.querySelector('.coin-source');
  if (badge) {
    badge.textContent = sourceLabel;
    badge.hidden = !sourceLabel;
  }
}

export function clearCoinSelection() {
  manual = undefined;
  paintCard();
}

export function coinSelection() {
  return {
    selectedOutpoints: manual ? [...manual.selectedOutpoints] : undefined,
    includeUnconfirmed: manual?.includeUnconfirmed ?? false
  };
}

function outputRow(id, coin, selected, allowPending, update) {
  const item = node('li', '', 'coin-output');
  const label = node('label', '', 'coin-output-label');
  const check = node('input');
  check.type = 'checkbox';
  check.checked = selected.has(id);
  check.disabled = !allowPending && !coin.confirmed && !check.checked;
  check.dataset.outpoint = id;
  check.addEventListener('change', () => {
    if (check.checked) selected.add(id);
    else selected.delete(id);
    check.disabled = !allowPending && !coin.confirmed && !check.checked;
    update(false);
  });
  const identity = node('span', '', 'coin-output-identity');
  identity.append(node('strong', money(coin.value)), node('span', path(coin)));
  label.append(check, identity, node('span', coin.confirmed ? 'Confirmed' : 'In mempool',
    'coin-status' + (coin.confirmed ? '' : ' coin-amber')));
  const details = node('details', '', 'coin-output-details');
  const summary = node('summary', 'Outpoint ' + coin.txid.slice(0, 8) + '…' + coin.txid.slice(-6) + ':' + coin.vout);
  const address = node('code', coin.address);
  const explorer = node('a', 'View funding transaction ↗');
  explorer.href = 'https://mempool.shrincsnet.com/tx/' + coin.txid + '#vout=' + coin.vout;
  explorer.target = '_blank';
  explorer.rel = 'noopener noreferrer';
  details.append(summary, node('code', id), address, explorer);
  item.append(label, details);
  return item;
}

export function coinPicker(initial = coinSelection(), applied) {
  if (picker?.open) return;
  const selected = new Set(initial.selectedOutpoints);
  const modal = node('dialog', '', 'coin-picker');
  picker = modal;
  modal.setAttribute('aria-labelledby', 'coin-picker-title');
  const header = node('div', '', 'modal-head');
  const title = node('h2', 'Select outputs');
  title.id = 'coin-picker-title';
  const close = button('×', () => modal.close(), 'close');
  close.setAttribute('aria-label', 'Close coin selector');
  const source = node('span', sourceLabel, 'fine coin-source');
  source.hidden = !sourceLabel;
  header.append(title, source, close);

  const plot = node('div', '', 'coin-picker-plot');
  const stats = node('div', '', 'coin-picker-stats');
  stats.setAttribute('role', 'status');
  const list = node('ul', '', 'coin-output-list');
  const pending = node('input');
  pending.type = 'checkbox';
  pending.checked = Boolean(initial.includeUnconfirmed);
  pending.addEventListener('change', () => draw());
  const toggle = node('label', '', 'check coin-allow-pending');
  toggle.append(pending, document.createTextNode('Allow unconfirmed inputs'));
  const warning = node('p', '', 'coin-selection-warning');
  warning.setAttribute('role', 'status');

  function apply(ids) {
    const selection = { selectedOutpoints: ids, includeUnconfirmed: pending.checked };
    manual = ids ? selection : undefined;
    paintCard();
    modal.close();
    applied?.(selection);
  }

  const actions = node('div', '', 'coin-picker-actions');
  const clear = button('Clear selection', () => { selected.clear(); draw(); }, 'quiet');
  const automatic = button('Use automatic selection', () => apply(undefined));
  const confirm = button('', () => apply([...selected]), 'primary');
  actions.append(clear, automatic, confirm);
  const content = node('div', '', 'dialog-content');
  content.append(plot, toggle, list, warning, actions);
  modal.append(header, content);

  function draw(rebuild = true) {
    const {amount, missing, blocked} = breakdown(selected, pending.checked);
    stats.replaceChildren(node('span', sats.format(selected.size) + (selected.size === 1 ? ' output selected' : ' outputs selected')),
      node('strong', money(amount)));
    plot.replaceChildren(stats, coinBar(selected));
    toggle.hidden = ![...coins.values()].some(coin => !coin.confirmed);
    if (rebuild) {
      const focus = list.contains(document.activeElement) ? document.activeElement?.dataset.outpoint : undefined;
      const open = new Set([...list.querySelectorAll('details[open]')]
        .map(details => details.closest('li').querySelector('input').dataset.outpoint));
      const scroll = list.scrollTop;
      let restoredFocus;
      list.replaceChildren();
      for (const [id, coin] of coins) {
        const row = outputRow(id, coin, selected, pending.checked, draw);
        if (open.has(id)) row.querySelector('details').open = true;
        if (focus === id) restoredFocus = row.querySelector('input');
        list.append(row);
      }
      if (!coins.size) list.append(node('li', 'No unspent outputs are available.', 'coin-empty'));
      list.scrollTop = scroll;
      restoredFocus?.focus({ preventScroll: true });
    }
    warning.textContent = missing ? 'Some selected outputs are no longer available. Clear the selection and pick again.'
      : blocked ? 'Enable unconfirmed inputs or deselect the outputs in the mempool.'
      : selected.size > 50 ? 'Select at most 50 outputs per payment.'
      : pending.checked && !toggle.hidden ? 'An unconfirmed input can disappear from the mempool.' : '';
    warning.hidden = !warning.textContent;
    confirm.textContent = selected.size ? 'Use ' + selected.size + (selected.size === 1 ? ' output' : ' outputs') : 'Use selected outputs';
    confirm.disabled = !selected.size || Boolean(missing || blocked) || selected.size > 50;
    clear.disabled = !selected.size;
  }

  drawPicker = draw;
  modal.addEventListener('close', () => {
    if (picker === modal) {
      picker = undefined;
      drawPicker = undefined;
    }
    modal.remove();
  }, { once: true });
  document.body.append(modal);
  draw();
  modal.showModal();
}
