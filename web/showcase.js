import { invoke } from './engine.js';
import * as wallet from './controller.js';

const byId = id => document.getElementById(id);
const number = new Intl.NumberFormat();
const signedNumber = new Intl.NumberFormat(undefined, { signDisplay: 'exceptZero' });
const section = byId('canopy-showcase');
const treeView = byId('canopy-tree');
const rowsView = byId('canopy-addresses');
const search = byId('canopy-address-query');
const filter = byId('canopy-address-filter');
const policyFilter = byId('canopy-policy-filter');
const inspector = byId('canopy-inspector');
const inspectorBody = byId('canopy-inspector-body');
const inspectorTitle = byId('canopy-inspector-title');
const hashPattern = /^[0-9a-f]{64}$/i;
const hybridLeaf = 'Schnorr + SHRINCS';
const hashstoneLeaf = 'P-521 + SHRINCS';
let addresses = [];
let activity = new Map();
let inspectedTxid;
let selected;
let shownTree;
let loadingTree;
let treeRequest = 0;
let inspectRequest = 0;
let snapshotId;
let addressSignature;
let selectedLeaf;
const narrowTree = window.matchMedia('(max-width: 760px)');

function node(tag, value = '', className = '') {
  const element = document.createElement(tag);
  element.textContent = value;
  element.className = className;
  return element;
}

function control(value, action, className = 'secondary') {
  const result = node('button', value, className);
  result.type = 'button';
  result.addEventListener('click', action);
  return result;
}

const sats = value => number.format(value) + ' sats';
const bytes = hex => number.format(hex.length / 2) + ' B';
const brief = (text, head = 14, tail = 8) =>
  text.length <= head + tail ? text : text.slice(0, head) + '…' + text.slice(-tail);
const pathName = row => (row.branch === 0 ? 'Receive' : 'Change') + ' / ' + row.index;
const policyName = row => row.policy ? wallet.policyLabel(row.policy) : '';
const phaseNames = { receive: 'Issued', change: 'Issued', lookahead: 'Lookahead', used: 'Used', issued: 'Issued' };

function copyControl(text, label) {
  const button = control('Copy', async () => {
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Retry';
    }
    setTimeout(() => { button.textContent = 'Copy'; }, 1400);
  }, 'canopy-copy');
  button.setAttribute('aria-label', 'Copy ' + label);
  return button;
}

function dataRow(label, hex, copy = true) {
  const row = node('div', '', 'canopy-data-row');
  const content = node('div', '', 'canopy-data-content');
  content.append(node('span', label), node('code', hex || '(empty)'));
  row.append(content);
  if (copy && hex) row.append(copyControl(hex, label));
  return row;
}

function opcodeToken(op, tag, showRole = false) {
  const item = node(tag, '', op.data === undefined ? 'canopy-op' : 'canopy-op canopy-push');
  item.append(node('code', op.name));
  if (op.data !== undefined) item.append(node('span', brief(op.data, 6, 4)));
  if (showRole && op.role) item.append(node('span', op.role, 'canopy-op-role'));
  return item;
}

function opcodes(ops, showRoles = false) {
  const list = node('ol', '', 'canopy-opcodes');
  list.setAttribute('aria-label', 'Script opcodes in execution order');
  for (const op of ops) list.append(opcodeToken(op, 'li', showRoles));
  return list;
}

function detailBlock(title, className = '') {
  const details = node('details', '', className);
  details.append(node('summary', title));
  return details;
}

function proofRow(label, hex) {
  const row = node('div', '', 'canopy-proof-row');
  const value = detailBlock('', 'canopy-proof-value');
  const preview = node('code', brief(hex, 12, 8));
  preview.setAttribute('aria-hidden', 'true');
  value.firstElementChild.append(node('span', label), preview);
  value.append(node('code', hex, 'canopy-full-hex'));
  row.append(value, copyControl(hex, label));
  return row;
}

function leafView(leaf, id, tabId) {
  const hybrid = leaf.name === hybridLeaf;
  const hashstone = leaf.name === hashstoneLeaf;
  const pq = hybrid || hashstone || leaf.name === 'SHRINCS';
  const branch = node('article', '', 'canopy-leaf ' + (pq ? 'canopy-leaf-pq' : 'canopy-leaf-schnorr') +
    (hashstone ? ' canopy-leaf-hashstone' : ''));
  branch.id = id;
  branch.tabIndex = 0;
  branch.setAttribute('role', 'tabpanel');
  branch.setAttribute('aria-labelledby', tabId);
  const header = node('div', '', 'canopy-leaf-heading');
  header.append(node('h4', hashstone ? 'Hashstone · P-521 + SHRINCS'
    : hybrid ? 'Both signatures required' : pq ? 'Stateless hash-based' : 'BIP340 Schnorr'),
    node('span', 'Leaf version 0x' + leaf.version.toString(16).padStart(2, '0')));
  branch.append(header, opcodes(leaf.opcodes, hybrid || hashstone));
  const evidence = detailBlock('Script and control proof', 'canopy-leaf-evidence');
  evidence.append(proofRow('Leaf hash', leaf.hash));
  if (hybrid || hashstone) {
    for (const { role, data } of leaf.opcodes) {
      if (data && (role === 'Schnorr public key' || role === 'P-521 public key' || role === 'SHRINCS public key')) {
        evidence.append(proofRow(role + ' · ' + bytes(data), data));
      }
    }
  } else {
    const publicKey = leaf.opcodes.find(op => op.data?.length === (pq ? 96 : 64))?.data;
    if (publicKey) evidence.append(proofRow('Public key · ' + bytes(publicKey), publicKey));
  }
  if (pq && !hybrid && !hashstone && leaf.opcodes[0]?.data?.length === 64 && leaf.opcodes[1]?.name === 'OP_DROP') {
    evidence.append(proofRow('Address tag · 32 B', leaf.opcodes[0].data));
    evidence.append(node('p', 'The 32-byte tag gives each address a distinct leaf when addresses share a SHRINCS key. OP_DROP removes the tag before checking the signature.', 'canopy-tag-explainer'));
  }
  evidence.append(proofRow('Script · ' + bytes(leaf.script), leaf.script),
    proofRow('Control block · ' + bytes(leaf.control), leaf.control));
  if (leaf.control.length === 66) evidence.append(proofRow('Sibling leaf hash', leaf.control.slice(2)));
  branch.append(evidence);
  return branch;
}

function paintBranches(graph, leaves) {
  const branches = node('div', '', 'canopy-branches');
  branches.setAttribute('role', 'tablist');
  branches.setAttribute('aria-label', 'Spend paths');
  const panels = node('div', '', 'canopy-leaf-panels');
  const choices = leaves.map((leaf, index) => {
    const hybrid = leaf.name === hybridLeaf;
    const hashstone = leaf.name === hashstoneLeaf;
    const pq = hybrid || hashstone || leaf.name === 'SHRINCS';
    const id = 'canopy-leaf-' + index;
    const tab = control('', () => activate(leaf.name), 'canopy-branch ' + (pq ? 'canopy-branch-pq' : '') +
      (hashstone ? ' canopy-branch-hashstone' : ''));
    tab.id = id + '-tab';
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-label', leaf.name);
    tab.setAttribute('aria-controls', id);
    const caption = node('span', '', 'canopy-branch-caption');
    const size = node('span', hashstone ? '132 B + 5,777 B signatures'
      : hybrid ? '64 B + 5,777 B signatures' : pq ? '5,777 B signature' : '64 B signature');
    size.id = id + '-size';
    tab.setAttribute('aria-describedby', size.id);
    caption.append(node('strong', leaf.name), size);
    const preview = node('span', '', 'canopy-branch-opcodes');
    preview.setAttribute('aria-hidden', 'true');
    for (const op of leaf.opcodes) preview.append(opcodeToken(op, 'span', hybrid || hashstone));
    tab.append(caption, preview);
    const panel = leafView(leaf, id, tab.id);
    branches.append(tab);
    panels.append(panel);
    return { name: leaf.name, tab, panel };
  });

  function activate(name) {
    selectedLeaf = choices.find(choice => choice.name === name)?.name ?? choices[0]?.name;
    for (const choice of choices) {
      const current = choice.name === selectedLeaf;
      choice.tab.setAttribute('aria-selected', String(current));
      choice.tab.tabIndex = current ? 0 : -1;
      choice.panel.hidden = !current;
    }
  }

  branches.addEventListener('keydown', event => {
    const index = choices.findIndex(choice => choice.tab === event.target);
    if (index < 0) return;
    const last = choices.length - 1;
    const next = {
      ArrowLeft: index === 0 ? last : index - 1,
      ArrowRight: index === last ? 0 : index + 1,
      Home: 0,
      End: last,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    activate(choices[next].name);
    choices[next].tab.focus();
  });
  activate(selectedLeaf);
  graph.append(branches, panels);
}

function paintTree(row, tree) {
  const header = node('div', '', 'canopy-tree-context');
  const identity = node('div');
  identity.append(node('span', pathName(row), 'canopy-path'));
  if (policyName(row)) identity.append(node('span', policyName(row), 'canopy-policy-chip'));
  identity.append(node('code', tree.address));
  header.append(identity, copyControl(tree.address, 'address'));
  const browse = control('Browse watched addresses', () => {
    const heading = byId('canopy-watch-title');
    heading.focus({ preventScroll: true });
    heading.scrollIntoView({ block: 'start' });
  }, 'canopy-address-jump');
  browse.append(node('span', '↓'));
  browse.lastElementChild.setAttribute('aria-hidden', 'true');
  const graph = node('div', '', 'canopy-tree-graph');
  const root = node('div', '', 'canopy-root');
  const label = node('div', '', 'canopy-root-label');
  label.append(node('span', '', 'canopy-root-diamond'), node('strong', 'Merkle root'), node('span', '32 B', 'canopy-root-size'));
  const value = node('code', tree.root);
  root.append(label, value, copyControl(tree.root, 'Merkle root'));
  const connectors = node('div', '', 'canopy-connectors');
  connectors.setAttribute('aria-hidden', 'true');
  graph.append(root, connectors);
  paintBranches(graph, tree.leaves);
  const commitment = detailBlock('Output script', 'canopy-commitment');
  commitment.append(dataRow('Witness v2 · ' + bytes(tree.scriptPubKey), tree.scriptPubKey));
  treeView.replaceChildren(header, browse, graph, commitment);
  if (tree.derivation) {
    const { profile, schnorrPath, hybridSchnorrPath, p521Path, shrincsPath } = tree.derivation;
    const schnorrLabel = tree.leaves.some(leaf => leaf.name === 'Schnorr') ? 'Schnorr only · BIP32' : 'Schnorr · BIP32';
    const derivation = detailBlock('Key derivation · ' + profile, 'canopy-commitment');
    if (p521Path && schnorrPath) {
      derivation.append(dataRow(schnorrLabel, schnorrPath),
        dataRow('P-521 · libp521/v4 HD', p521Path),
        dataRow('SHRINCS · Hardened per address', shrincsPath));
    } else if (p521Path) {
      derivation.append(dataRow('P-521 · libp521/v4 HD', p521Path),
        dataRow('SHRINCS · Hardened per address', shrincsPath));
    } else if (hybridSchnorrPath) {
      derivation.append(dataRow(schnorrLabel, schnorrPath), dataRow('Hybrid Schnorr · BIP32', hybridSchnorrPath),
        dataRow('Hybrid SHRINCS · Hardened per address', shrincsPath));
    } else {
      if (schnorrPath) derivation.append(dataRow(schnorrLabel, schnorrPath));
      derivation.append(dataRow(profile === 'Canopy v2' || profile === 'Canopy v7' ? 'SHRINCS · Hardened per address' : 'SHRINCS · Hash-only', shrincsPath));
    }
    treeView.append(derivation);
  }
}

async function selectAddress(row, focus = false) {
  if (!row) {
    treeView.replaceChildren(node('p', 'Scanning wallet addresses…', 'canopy-state'));
    return;
  }
  const revealTree = () => {
    treeView.focus({ preventScroll: true });
    treeView.scrollIntoView({ block: 'start' });
  };
  if (selected === row.address && (shownTree || loadingTree === row.address)) {
    if (focus && narrowTree.matches) revealTree();
    return;
  }
  selected = row.address;
  shownTree = null;
  loadingTree = row.address;
  paintAddresses();
  const request = ++treeRequest;
  const header = node('span', pathName(row), 'canopy-path');
  treeView.replaceChildren(header, node('p', 'Deriving TapTree…', 'canopy-state'));
  if (focus && narrowTree.matches) revealTree();
  try {
    const tree = await invoke({ op: 'tree', branch: row.branch, index: row.index, policy: row.policy });
    if (request !== treeRequest) return;
    if (tree.address !== row.address) throw new Error('The derived address did not match the watched address.');
    shownTree = tree;
    paintTree(row, tree);
  } catch (error) {
    if (request !== treeRequest) return;
    treeView.replaceChildren(header, node('p', error.message, 'notice'), control('Try again', () => selectAddress(row)));
  } finally {
    if (request === treeRequest) loadingTree = undefined;
  }
}

function paintAddresses() {
  const query = search.value.trim().toLowerCase();
  const matchFilter = row => (policyFilter.value === 'all' || (row.policy ?? snapshotId) === policyFilter.value) &&
    (filter.value === 'all' ||
    filter.value === 'used' && row.used ||
    filter.value === 'receive' && row.branch === 0 ||
    filter.value === 'change' && row.branch === 1);
  const matches = addresses.filter(row => matchFilter(row) &&
    (!query || row.address.includes(query) || pathName(row).toLowerCase().includes(query) ||
      policyName(row).toLowerCase().includes(query)));
  const scroll = rowsView.scrollTop;
  const focused = rowsView.contains(document.activeElement) ? document.activeElement?.dataset.address : undefined;
  byId('canopy-watch-count').textContent = number.format(addresses.length);
  const fragment = document.createDocumentFragment();
  let focusTarget;
  for (const row of matches) {
    const item = node('li');
    const button = control('', () => selectAddress(row, true), 'canopy-address-row');
    button.dataset.address = row.address;
    button.setAttribute('aria-pressed', String(row.address === selected));
    button.setAttribute('aria-label', [policyName(row), pathName(row), row.address].filter(Boolean).join(' '));
    const path = node('span', '', 'canopy-row-path');
    path.append(node('strong', pathName(row)));
    if (policyName(row)) path.append(node('span', policyName(row), 'canopy-row-policy'));
    path.append(node('span', row.current ? 'Current' : phaseNames[row.phase] ?? (row.used ? 'Used' : 'Lookahead')));
    const amounts = node('span', '', 'canopy-row-amounts');
    if (row.confirmed) amounts.append(node('span', sats(row.confirmed)));
    if (row.pending) amounts.append(node('span', signedNumber.format(row.pending) + ' pending', 'canopy-incoming'));
    button.append(path, node('code', brief(row.address, 16, 8)), amounts);
    item.append(button);
    fragment.append(item);
    if (focused === row.address) focusTarget = button;
  }
  if (matches.length === 0) fragment.append(node('li', addresses.length ? 'No matching addresses.' : 'Waiting for the first scan.', 'canopy-state'));
  rowsView.replaceChildren(fragment);
  rowsView.scrollTop = scroll;
  focusTarget?.focus({ preventScroll: true });
}

function paintPolicyFilter() {
  const selectedPolicy = policyFilter.value;
  const values = [...new Set(addresses.map(row => row.policy).filter(Boolean))];
  policyFilter.replaceChildren(new Option('All policies', 'all'),
    ...values.map(policy => new Option(wallet.policyLabel(policy), policy)));
  policyFilter.value = values.includes(selectedPolicy) ? selectedPolicy : 'all';
}

export function renderShowcase(snapshot) {
  if (snapshotId && snapshotId !== snapshot.id) clearShowcase();
  snapshotId = snapshot.id;
  section.hidden = false;
  addresses = (snapshot.watched ?? []).slice().sort((a, b) => a.branch - b.branch || a.index - b.index ||
    (a.policy ?? '').localeCompare(b.policy ?? ''));
  paintPolicyFilter();
  const key = JSON.stringify(addresses.map(row => [row.address, row.policy, row.phase, row.current, row.used, row.confirmed, row.pending]));
  if (key !== addressSignature) {
    paintAddresses();
    addressSignature = key;
  }
  activity = new Map((snapshot.activity ?? []).map(tx => [tx.txid, tx]));
  const walletStatus = activity.get(inspectedTxid);
  const currentStatus = inspectorBody.querySelector('.canopy-tx-status');
  if (walletStatus && currentStatus) currentStatus.textContent = walletStatus.confirmed ? 'Confirmed' : 'In mempool';
  const current = addresses.find(row => row.address === selected);
  const receive = addresses.find(row => row.address === snapshot.address);
  if (!current) selectAddress(receive ?? addresses[0]);
}

export function clearShowcase() {
  addresses = [];
  activity.clear();
  selected = undefined;
  selectedLeaf = undefined;
  shownTree = undefined;
  loadingTree = undefined;
  snapshotId = undefined;
  addressSignature = undefined;
  treeRequest++;
  inspectRequest++;
  section.hidden = true;
  search.value = '';
  filter.value = 'all';
  if (policyFilter) {
    policyFilter.value = 'all';
    policyFilter.replaceChildren(new Option('All policies', 'all'));
  }
  treeView.replaceChildren();
  rowsView.replaceChildren();
  if (inspector.open) inspector.close();
}

const pathNames = {
  'p2mr-script': 'P2MR script path',
  'p2tr-script': 'Taproot script path',
  'p2tr-key': 'Taproot key path',
};
const hybridWitnessType = {
  'SHRINCS signature': 'pq',
  'Schnorr signature': 'schnorr',
  'P-521 signature': 'p521',
  Tapscript: 'script',
  'Control block': 'proof',
};

function usesHybridWitness(input) {
  return input.witnessRoles?.includes('SHRINCS signature') &&
    (input.witnessRoles.includes('Schnorr signature') || input.witnessRoles.includes('P-521 signature'));
}

function fundingType(script = '') {
  if (/^5220[0-9a-f]{64}$/i.test(script)) return 'P2MR';
  if (/^5120[0-9a-f]{64}$/i.test(script)) return 'Taproot';
  if (/^0014[0-9a-f]{40}$/i.test(script)) return 'P2WPKH';
  if (/^0020[0-9a-f]{64}$/i.test(script)) return 'P2WSH';
  return undefined;
}

function p2wpkhItems(input) {
  if (fundingType(input.prevoutScript) !== 'P2WPKH' || input.witness.length !== 2) return false;
  const [signature, publicKey] = input.witness;
  const size = signature.length / 2;
  const der = size >= 9 && size <= 73 && signature.startsWith('30') &&
    Number.parseInt(signature.slice(2, 4), 16) === size - 3 && signature.slice(4, 6) === '02';
  return der && /^(?:0[23][0-9a-f]{64}|04[0-9a-f]{128})$/.test(publicKey);
}

function itemsFor(input, hybrid) {
  const end = input.witness.length - (input.annex !== undefined ? 1 : 0);
  const p2wpkh = p2wpkhItems(input);
  return input.witness.map((hex, index) => {
    const size = hex.length / 2;
    const role = hybrid ? input.witnessRoles[index] : undefined;
    if (role) return { label: role, type: hybridWitnessType[role] ?? 'aux', hex, size };
    if (p2wpkh) return {
      label: index === 0 ? 'ECDSA signature' : 'Public key', type: index === 0 ? 'schnorr' : 'aux', hex, size,
    };
    if (index >= end) return { label: 'Annex', type: 'aux', hex, size };
    if (input.leaf && index === end - 1) return { label: 'Control block', type: 'proof', hex, size };
    if (input.leaf && index === end - 2) return { label: 'Leaf script', type: 'script', hex, size };
    const usesShrincs = input.leaf?.opcodes.some(op => op.code >= 210 && op.code <= 212);
    const usesSchnorr = input.leaf?.opcodes.some(op => [172, 173, 186].includes(op.code));
    if ((input.path === 'p2tr-key' || usesSchnorr) && (size === 64 || size === 65)) {
      return { label: 'Schnorr signature', type: 'schnorr', hex, size };
    }
    if (usesShrincs && size > 0) {
      const depth = 255 - Number.parseInt(hex.slice(0, 2), 16);
      const signatureBytes = depth === 0 ? 5777 : 531 + Math.ceil(Math.min(depth, 64) / 8) + 16 * depth;
      const hashType = hex.slice(-2);
      if (size === signatureBytes || size === signatureBytes + 1 && /^(?:0[1-3]|8[1-3])$/.test(hashType)) {
        const label = depth === 0 ? 'Stateless SHRINCS signature' : 'Stateful SHRINCS signature';
        return { label, type: 'pq', hex, size };
      }
    }
    return { label: 'Stack item ' + index, type: 'aux', hex, size };
  });
}

function witnessStack(input, hybrid) {
  const section = node('section', '', 'canopy-witness-stack');
  const items = itemsFor(input, hybrid);
  const total = items.reduce((sum, item) => sum + item.size, 0);
  const heading = node('div', '', 'canopy-stack-heading');
  heading.append(node('h4', 'Witness stack'), node('span', number.format(total) + ' payload bytes'));
  section.append(heading);
  if (items.length === 0) {
    section.append(node('p', 'This input has no witness items.', 'fine'));
    return section;
  }
  const chart = node('div', '', 'canopy-stack-chart');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 1000 18');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.setAttribute('aria-hidden', 'true');
  let x = 0;
  for (const item of items) {
    const segment = document.createElementNS(svg.namespaceURI, 'rect');
    const width = total ? item.size / total * 1000 : 0;
    segment.setAttribute('x', String(x));
    segment.setAttribute('width', String(width));
    segment.setAttribute('height', '18');
    segment.classList.add('canopy-witness-' + item.type);
    svg.append(segment);
    x += width;
  }
  chart.append(svg);
  if (total) section.append(chart);
  for (const item of items) {
    const details = detailBlock('', 'canopy-stack-item');
    const summary = details.firstElementChild;
    const swatch = node('span', '', 'canopy-witness-' + item.type);
    summary.append(swatch, node('strong', item.label), node('span', bytes(item.hex)));
    details.append(dataRow(item.label, item.hex));
    if (item.type === 'script') details.append(opcodes(input.leaf.opcodes, hybrid));
    if (item.type === 'proof' && input.path === 'p2mr-script') {
      const root = input.prevoutScript.slice(4);
      const proof = node('div', '', 'canopy-proof-diagram');
      proof.append(node('span', 'Leaf hash'), node('span', 'Merkle path'), node('span', 'Funding root'));
      details.append(proof, dataRow('Leaf hash', input.leaf.hash), dataRow('Funding Merkle root', root));
    }
    section.append(details);
  }
  return section;
}

function paintTransaction(tx, metadata) {
  const facts = node('div', '', 'canopy-tx-facts');
  const entries = [
    ['Transaction size', number.format(tx.vsize) + ' vB'],
    ['Weight', number.format(tx.weight) + ' WU'],
    ['Inputs', number.format(tx.inputDetails.length)],
    ['Outputs', number.format(tx.outputs.length)],
  ];
  if (Number.isSafeInteger(metadata?.fee)) entries.push(['Fee', sats(metadata.fee)]);
  for (const [label, value] of entries) {
    const entry = node('div');
    entry.append(node('span', label), node('strong', value));
    facts.append(entry);
  }

  const identity = node('div', '', 'canopy-tx-identity');
  const confirmation = activity.get(tx.txid)?.confirmed ?? metadata?.confirmed;
  if (confirmation !== undefined) identity.append(node('span', confirmation ? 'Confirmed' : 'In mempool', 'canopy-tx-status'));
  inspectedTxid = tx.txid;
  identity.append(dataRow('Transaction ID', tx.txid));
  if (metadata) {
    const link = node('a', 'View on SHRINCSnet explorer');
    link.href = wallet.explorerTx(tx.txid);
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    identity.append(link);
  }

  const inputs = node('section', '', 'canopy-tx-inputs');
  inputs.append(node('h3', 'Inputs'));
  tx.inputDetails.forEach((input, index) => {
    const type = fundingType(input.prevoutScript);
    const hybrid = usesHybridWitness(input);
    const description = hybrid && input.path === 'p2mr-script' ? 'P2MR · ' + input.leaf.name
      : pathNames[input.path] ?? (type ? type + ' witness' : 'Witness items');
    const details = detailBlock('', 'canopy-input');
    const summary = details.firstElementChild;
    summary.append(node('strong', 'Input ' + index), node('span', description), node('code', brief(input.txid, 9, 6) + ':' + input.vout));
    if (index === 0) details.open = true;
    const fill = () => {
      if (!details.open || details.childElementCount > 1) return;
      details.append(dataRow('Previous outpoint', input.txid + ':' + input.vout), witnessStack(input, hybrid));
      if (input.prevoutScript) details.append(dataRow('Funding output script', input.prevoutScript));
      if (input.scriptSig) details.append(dataRow('ScriptSig', input.scriptSig));
    };
    details.addEventListener('toggle', fill);
    fill();
    inputs.append(details);
  });

  const outputs = node('section', '', 'canopy-tx-outputs');
  outputs.append(node('h3', 'Outputs'));
  tx.outputs.forEach((output, index) => {
    const details = detailBlock('', 'canopy-output');
    const summary = details.firstElementChild;
    const type = fundingType(output.script);
    summary.append(node('strong', 'Output ' + index), node('span', type ?? 'Script'), node('span', sats(output.value)));
    if (output.address) details.append(dataRow('Address', output.address));
    details.append(dataRow('Output script', output.script));
    const watched = addresses.find(row => row.address === output.address);
    if (watched) {
      details.append(control('View address TapTree', () => {
        inspector.close();
        selectAddress(watched);
        treeView.scrollIntoView({ block: 'start' });
      }));
    }
    outputs.append(details);
  });
  inspectorBody.replaceChildren(identity, facts, inputs, outputs);
}

function showInspector() {
  if (!inspector.open) inspector.showModal();
  inspectedTxid = undefined;
  return ++inspectRequest;
}

async function inspectTransaction(load, initial = 'Reading transaction…') {
  const request = showInspector();
  inspectorTitle.textContent = 'Transaction witness';
  inspectorBody.replaceChildren(node('p', initial, 'canopy-state'));
  try {
    const { hex, prevoutScripts, metadata, expectedTxid } = await load();
    if (request !== inspectRequest || !inspector.open) return;
    const tx = await invoke({ op: 'inspect', hex, prevoutScripts });
    if (request !== inspectRequest || !inspector.open) return;
    if (expectedTxid && tx.txid !== expectedTxid) throw new Error('The raw transaction did not match the requested ID.');
    if (metadata && (metadata.inputs.length !== tx.inputDetails.length ||
        tx.inputDetails.some((input, index) => input.txid !== metadata.inputs[index].txid || input.vout !== metadata.inputs[index].vout))) {
      throw new Error('The explorer input details did not match the raw transaction.');
    }
    paintTransaction(tx, metadata);
  } catch (error) {
    if (request !== inspectRequest || !inspector.open) return;
    const failure = node('p', error.message, 'notice');
    failure.dataset.error = '';
    inspectorBody.replaceChildren(failure, control('Open another transaction', showFind));
  }
}

export function openTransaction(txid) {
  return inspectTransaction(async () => {
    const data = await wallet.transactionDetails(txid.toLowerCase());
    return {
      hex: data.raw,
      prevoutScripts: data.inputs.map(input => input.prevout?.script ?? null),
      metadata: data,
      expectedTxid: txid.toLowerCase(),
    };
  });
}

export function openSignedWitness(signed) {
  return inspectTransaction(async () => ({ hex: signed.hex, prevoutScripts: signed.prevoutScripts, expectedTxid: signed.txid }));
}

function showFind() {
  showInspector();
  inspectorTitle.textContent = 'Inspect transaction';
  const form = node('form', '', 'canopy-find-form');
  const label = node('label', 'Transaction ID or raw transaction hex');
  const input = node('textarea');
  input.required = true;
  input.maxLength = 8000000;
  input.spellcheck = false;
  input.autocomplete = 'off';
  input.autocapitalize = 'none';
  label.append(input);
  const button = node('button', 'Show witness', 'primary');
  button.type = 'submit';
  form.append(label, node('p', 'Raw transaction hex is decoded locally.', 'fine'), button);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const value = input.value.trim();
    if (hashPattern.test(value)) openTransaction(value);
    else inspectTransaction(async () => ({ hex: value }));
  });
  inspectorBody.replaceChildren(form);
  input.focus();
}

search.addEventListener('input', paintAddresses);
filter.addEventListener('change', paintAddresses);
policyFilter.addEventListener('change', paintAddresses);
byId('canopy-find-tx').addEventListener('click', showFind);
byId('canopy-inspector-close').addEventListener('click', () => inspector.close());
inspector.addEventListener('close', () => {
  inspectRequest++;
  inspectedTxid = undefined;
  inspectorBody.replaceChildren();
});
