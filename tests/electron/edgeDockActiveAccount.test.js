'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { buildEdgeDockCells } = require('../../src/electron/renderer/edgeDock/presentation');
const limitResetMotionApi = require('../../src/electron/renderer/limits/resetMotion');

const dockSource = fs.readFileSync(
  path.join(__dirname, '../../src/electron/renderer/edgeDock/dock.js'),
  'utf8'
);
const dockCss = fs.readFileSync(
  path.join(__dirname, '../../src/electron/renderer/edgeDock/dock.css'),
  'utf8'
);

class FakeElement {
  constructor(tag, className = '') {
    this.tagName = tag;
    this.children = [];
    this.dataset = {};
    this.classNames = new Set(String(className).split(/\s+/).filter(Boolean));
    this.classList = {
      add: (...names) => names.forEach((name) => this.classNames.add(name)),
      remove: (...names) => names.forEach((name) => this.classNames.delete(name)),
      contains: (name) => this.classNames.has(name)
    };
  }

  get className() { return [...this.classNames].join(' '); }
  set className(value) { this.classNames = new Set(String(value).split(/\s+/).filter(Boolean)); }
  append(...nodes) { this.children.push(...nodes.filter(Boolean)); }
  querySelectorAll(selector) {
    if (selector !== '.limit-account-row') return toNodeList([]);
    const found = [];
    const walk = (node) => {
      for (const child of node.children || []) {
        if (child.classList?.contains('limit-account-row')) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return toNodeList(found);
  }
}

function toNodeList(items) {
  const list = {
    length: items.length,
    item: (index) => items[index] ?? null,
    forEach: (callback, thisArg) => items.forEach(callback, thisArg),
    [Symbol.iterator]: () => items[Symbol.iterator]()
  };
  items.forEach((item, index) => {
    list[index] = item;
  });
  return list;
}

function loadProviderCard({ agySwitcher = null } = {}) {
  const helperStart = dockSource.indexOf('function markActiveAccountRow(');
  const start = helperStart >= 0 ? helperStart : dockSource.indexOf('function providerCard(');
  const end = dockSource.indexOf('function providerUsageNode(');
  assert.ok(start >= 0 && end > start, 'expected providerCard block in dock.js');
  const snippet = dockSource.slice(start, end);
  const accountSummaries = new WeakMap();
  const el = (tag, className) => new FakeElement(tag, className);
  const fakeView = {
    renderLimitProviderGroup(_provider, _label, records) {
      const group = el('div', 'limit-row limit-row-group');
      const list = el('div', 'limit-account-list');
      for (const record of records) {
        const row = el('div', 'limit-row limit-account-row');
        row.dataset.limitMotionKey = limitResetMotionApi.providerKey(record);
        list.append(row);
      }
      group.append(list);
      return group;
    },
    renderLimitProviderSolo() {
      return el('div', 'limit-row');
    }
  };
  const factory = Function(
    'deps',
    `
      const { el, accountSummaries, agySwitcher, limitResetMotionApi, limitProviderColor, providerLabel, sessionsNode, providerUsageNode, limitWindowsView } = deps;
      let cardForecast = null;
      ${snippet}
      return { providerCard };
    `
  );
  const { providerCard } = factory({
    el,
    accountSummaries,
    agySwitcher,
    limitResetMotionApi,
    limitProviderColor: () => '#888888',
    providerLabel: (id) => id,
    sessionsNode: () => null,
    providerUsageNode: () => el('div', 'edge-dock-usage'),
    limitWindowsView: fakeView
  });
  return { providerCard, fakeView };
}

function statsFor(providers) {
  return {
    updatedAt: new Date().toISOString(),
    periods: { today: { totalTokens: 0, costUsd: 0, sessions: [], devices: [] } },
    devices: [{ deviceId: 'local', limits: { providers } }],
    limits: { providers }
  };
}

function activeRowFlags(card) {
  return [...card.querySelectorAll('.limit-account-row')].map((row) => row.classList.contains('is-active-account'));
}

test('marks only the active account panel when a card shows 2+ accounts (first, middle, last)', () => {
  const { providerCard, fakeView } = loadProviderCard();
  const rows = [
    { provider: 'codex', accountKey: 'cx-1', accountEmail: 'one@example.test', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 10, windowMinutes: 300 }] },
    { provider: 'codex', accountKey: 'cx-2', accountEmail: 'two@example.test', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 20, windowMinutes: 300 }] },
    { provider: 'codex', accountKey: 'cx-3', accountEmail: 'three@example.test', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 30, windowMinutes: 300 }] }
  ];
  const stats = statsFor(rows);

  for (const [activeKey, expected] of [
    ['cx-1', [true, false, false]],
    ['cx-2', [false, true, false]],
    ['cx-3', [false, false, true]]
  ]) {
    const [cell] = buildEdgeDockCells(stats, {
      limitsEnabled: true,
      limitProviders: 'codex',
      items: [{ type: 'limit', provider: 'codex' }],
      localDeviceId: 'local',
      activeCodexAccountKey: activeKey
    });
    const card = providerCard(cell, fakeView);
    assert.deepEqual(activeRowFlags(card), expected, `active=${activeKey}`);
  }
});

test('marks no panel when a card shows 1 account', () => {
  const { providerCard, fakeView } = loadProviderCard();
  const stats = statsFor([
    { provider: 'claude', accountKey: 'cl-1', accountEmail: 'only@example.test', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 20, windowMinutes: 300 }] }
  ]);
  const [cell] = buildEdgeDockCells(stats, {
    limitsEnabled: true,
    limitProviders: 'claude',
    items: [{ type: 'limit', provider: 'claude' }],
    localDeviceId: 'local',
    activeClaudeAccountKey: 'cl-1'
  });
  const card = providerCard(cell, fakeView);
  assert.deepEqual(activeRowFlags(card), []);

  // Antigravity renders a group even for 1 account; still must not highlight.
  const onlyAgy = { provider: 'antigravity', accountKey: 'agy-1', id: 'save-1', accountDisplayName: 'Solo', active: true, status: 'ok', windows: [] };
  const agyLoaded = loadProviderCard({
    agySwitcher: {
      matchAccount: (record) => (record.accountKey === onlyAgy.accountKey ? onlyAgy : null),
      addMissingAccounts: () => {},
      renderFeedback: () => null
    }
  });
  const agyCard = agyLoaded.providerCard({
    provider: 'antigravity',
    accounts: [{ record: { provider: 'antigravity', accountKey: 'agy-1', status: 'ok', windows: [] }, active: false }],
    hiddenAccounts: []
  }, agyLoaded.fakeView);
  assert.deepEqual(activeRowFlags(agyCard), [false]);
});

test('marks no panel when 2+ accounts have no known active account', () => {
  const { providerCard, fakeView } = loadProviderCard();
  const stats = statsFor([
    { provider: 'claude', accountKey: 'cl-1', accountEmail: 'one@example.test', status: 'ok', windows: [{ kind: 'session', usedPercent: 20, windowMinutes: 300 }] },
    { provider: 'claude', accountKey: 'cl-2', accountEmail: 'two@example.test', status: 'ok', windows: [{ kind: 'session', usedPercent: 40, windowMinutes: 300 }] }
  ]);
  const [cell] = buildEdgeDockCells(stats, {
    limitsEnabled: true,
    limitProviders: 'claude',
    items: [{ type: 'limit', provider: 'claude' }],
    localDeviceId: 'local'
  });
  const card = providerCard(cell, fakeView);
  assert.deepEqual(activeRowFlags(card), [false, false]);
});

test('highlights the active Antigravity account using agySwitcher state, including added accounts', () => {
  const agyAccounts = [
    { provider: 'antigravity', accountKey: 'agy-1', id: 'save-1', accountDisplayName: 'Alpha', active: false, status: 'unavailable', windows: [] },
    { provider: 'antigravity', accountKey: 'agy-2', id: 'save-2', accountDisplayName: 'Beta', active: true, status: 'unavailable', windows: [] }
  ];
  const { providerCard, fakeView } = loadProviderCard({
    agySwitcher: {
      matchAccount: (record) => agyAccounts.find((a) => a.accountKey === record.accountKey) || null,
      addMissingAccounts(records) {
        for (const account of agyAccounts) {
          if (!records.some((record) => record.accountKey === account.accountKey)) records.push(account);
        }
      },
      renderFeedback: () => null
    }
  });
  const card = providerCard({
    provider: 'antigravity',
    accounts: [{ record: { provider: 'antigravity', accountKey: 'agy-1', status: 'ok', windows: [] }, active: false }],
    hiddenAccounts: []
  }, fakeView);
  assert.deepEqual(activeRowFlags(card), [false, true]);
});

test('moves highlight to pending Codex switch target on repaint', () => {
  const { providerCard, fakeView } = loadProviderCard();
  const rows = [
    { provider: 'codex', accountKey: 'cx-1', accountEmail: 'one@example.test', status: 'ok', sourceDetail: 'managed', windows: [{ kind: 'session', usedPercent: 10, windowMinutes: 300 }] },
    { provider: 'codex', accountKey: 'cx-2', accountEmail: 'two@example.test', status: 'ok', sourceDetail: 'managed', windows: [{ kind: 'session', usedPercent: 20, windowMinutes: 300 }] }
  ];
  const stats = statsFor(rows);
  const [cell] = buildEdgeDockCells(stats, {
    limitsEnabled: true,
    limitProviders: 'codex',
    items: [{ type: 'limit', provider: 'codex' }],
    localDeviceId: 'local',
    codexManagedAccounts: [
      { id: 'm1', enabled: true, email: 'one@example.test', accountKey: 'cx-1' },
      { id: 'm2', enabled: true, email: 'two@example.test', accountKey: 'cx-2' }
    ],
    activeCodexAccountKey: 'cx-1',
    activeCodexAccountId: 'm2',
    codexSwitchPending: true
  });
  const card = providerCard(cell, fakeView);
  assert.deepEqual(activeRowFlags(card), [false, true]);
});

test('marks active row by motion key when group view filters out a record (NodeList)', () => {
  const { providerCard } = loadProviderCard();
  const rows = [
    { provider: 'codex', accountKey: 'cx-1', accountEmail: 'one@example.test', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 10, windowMinutes: 300 }] },
    { provider: 'codex', accountKey: 'cx-2', accountEmail: 'two@example.test', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 20, windowMinutes: 300 }] },
    { provider: 'codex', accountKey: 'cx-3', accountEmail: 'three@example.test', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 30, windowMinutes: 300 }] }
  ];
  const stats = statsFor(rows);
  const filteredView = {
    renderLimitProviderGroup(_provider, _label, records) {
      const group = new FakeElement('div', 'limit-row limit-row-group');
      const list = new FakeElement('div', 'limit-account-list');
      for (const record of records.slice(1)) {
        const row = new FakeElement('div', 'limit-row limit-account-row');
        row.dataset.limitMotionKey = limitResetMotionApi.providerKey(record);
        list.append(row);
      }
      group.append(list);
      return group;
    },
    renderLimitProviderSolo: () => new FakeElement('div', 'limit-row')
  };

  // Active row is drawn among the 2 remaining rows.
  const [drawnCell] = buildEdgeDockCells(stats, {
    limitsEnabled: true,
    limitProviders: 'codex',
    items: [{ type: 'limit', provider: 'codex' }],
    localDeviceId: 'local',
    activeCodexAccountKey: 'cx-3'
  });
  assert.deepEqual(activeRowFlags(providerCard(drawnCell, filteredView)), [false, true]);

  // Active row was filtered out (cx-1 dropped).
  const [filteredOutCell] = buildEdgeDockCells(stats, {
    limitsEnabled: true,
    limitProviders: 'codex',
    items: [{ type: 'limit', provider: 'codex' }],
    localDeviceId: 'local',
    activeCodexAccountKey: 'cx-1'
  });
  assert.deepEqual(activeRowFlags(providerCard(filteredOutCell, filteredView)), [false, false]);
});

test('dock.css scopes active account background to edge dock and suppresses adjacent separators', () => {
  assert.match(dockCss, /\.edge-dock-accounts\s+\.limit-account-row\.is-active-account\s*\{/);
  assert.match(dockCss, /\.edge-dock-accounts\s+\.limit-account-row\.is-active-account::before/);
  assert.match(dockCss, /\.edge-dock-accounts\s+\.limit-account-row\.is-active-account\s*\+\s*\.limit-account-row::before/);
  const selectorLines = dockCss
    .split(/\r?\n/)
    .filter((line) => line.includes('.is-active-account'));
  assert.ok(selectorLines.length > 0);
  for (const line of selectorLines) {
    assert.match(line, /^\s*\.edge-dock-accounts\s+/, `unscoped selector: ${line}`);
  }
});
