'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMatchedOrcaKeysPublisher } = require('../../src/electron/providers/orcaActiveAccounts');
const { switchOrcaOnlyCodexAccount } = require('../../src/electron/providers/codex/orcaSync');
const { buildEdgeDockCells } = require('../../src/electron/renderer/edgeDock/presentation');
const { localHasOrcaCodexAccount } = require('../../src/electron/renderer/accountIdentity');
const { translate } = require('../../src/electron/renderer/i18n');

test('createMatchedOrcaKeysPublisher retries after undelivered window and tracks orcaCliAvailable', () => {
  let matched = { codex: 'cx-key-1', claude: null, antigravity: null, orcaCliAvailable: true };
  let ready = false;
  const sent = [];
  const publish = createMatchedOrcaKeysPublisher({
    getMatchedKeys: () => matched,
    send: keys => {
      if (!ready) return false;
      sent.push(keys);
      return true;
    }
  });

  // Window still loading: must not count as published.
  assert.equal(publish(), false);
  assert.equal(sent.length, 0);

  // Window finishes loading: now sends and caches.
  ready = true;
  assert.equal(publish(), true);
  assert.equal(publish(), false);
  assert.equal(sent.length, 1);

  // Forced resend (e.g. recreated window) delivers again.
  assert.equal(publish({ force: true }), true);
  assert.equal(sent.length, 2);

  // CLI availability change pushes update.
  matched = { ...matched, orcaCliAvailable: false };
  assert.equal(publish(), true);
  assert.equal(sent.at(-1).orcaCliAvailable, false);
});

test('sendPush delivers stats before pushing matched Orca active keys', () => {
  const mainSource = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const start = mainSource.indexOf('function sendPush(');
  const end = mainSource.indexOf('\nfunction ', start + 1);
  assert.ok(start >= 0 && end > start, 'locate sendPush in main.js');
  const fnSource = mainSource.slice(start, end);

  const events = [];
  const sandbox = {
    latestStats: null,
    latestStatsSource: null,
    hubModeGeneration: 1,
    statsPushRevision: 0,
    statsPushSource: null,
    edgeDockManualStats: null,
    lastRendererStatsFingerprint: null,
    rendererSnapshots: {},
    settings: { hubMode: 'local', exportAutoEnabled: false },
    dashboardWindow: null,
    limitsHistoryController: null,
    pluginRuntime: null,
    leaderboard: null,
    mainWindow: { isDestroyed: () => false },
    mainWindowStatsPushWanted: () => true,
    dashboardStatsPushWanted: () => false,
    statsHistoryRevision: () => 0,
    injectLocalDeviceStatus: s => s,
    currentHubStatsIdentity: () => 'local',
    getSyncContentRuntime: () => ({ notifyStats() {} }),
    getAccountPresentationSync: () => ({ notifyStats() {} }),
    electronPresentationStats: s => s,
    getLimitsHistoryStore: () => ({ record() {} }),
    migrateCodexAdditionalLimits() {},
    prepareStatsPush: ({ payload }) => ({ widget: payload, dashboard: null, fingerprint: 'fp' }),
    scheduleMacWidgetSnapshot() {},
    updateEdgeDockCells() {},
    syncCodexPresentationActiveAccount() {},
    updateTrayDisplay() {},
    deliverStatsPush: () => events.push('stats'),
    pushOrcaActiveAccounts: () => events.push('orca'),
    maybeAdoptSharedSubscriptionRevision() {},
    console
  };
  vm.runInNewContext(fnSource, sandbox);
  sandbox.sendPush({ data: { stats: { limits: { providers: [] } } } });
  assert.deepEqual(events, ['stats', 'orca']);
});

test('localHasOrcaCodexAccount and Edge Dock handle local-only, remote-only, and both-with-remote-displayed', () => {
  const localOnly = { provider: 'codex', accountKey: 'cx-local', status: 'ok', sourceDetail: 'orca', sourceDeviceId: 'here', windows: [{ kind: 'session', usedPercent: 20, windowMinutes: 300 }] };
  const remoteOnly = { provider: 'codex', accountKey: 'cx-remote', status: 'ok', sourceDetail: 'orca', sourceDeviceId: 'other', windows: [{ kind: 'session', usedPercent: 30, windowMinutes: 300 }] };
  const sharedRemoteDisplayed = { provider: 'codex', accountKey: 'cx-both', status: 'ok', sourceDetail: 'orca', sourceDeviceId: 'other', windows: [{ kind: 'session', usedPercent: 40, windowMinutes: 300 }] };
  const sharedLocalCopy = { provider: 'codex', accountKey: 'cx-both', status: 'ok', sourceDetail: 'orca', sourceDeviceId: 'here', windows: [{ kind: 'session', usedPercent: 40, windowMinutes: 300 }] };

  const stats = {
    updatedAt: new Date().toISOString(),
    periods: { today: { totalTokens: 0, costUsd: 0, sessions: [], devices: [] } },
    devices: [
      { deviceId: 'here', limits: { providers: [localOnly, sharedLocalCopy] } },
      { deviceId: 'other', limits: { providers: [remoteOnly, sharedRemoteDisplayed] } }
    ],
    limits: { providers: [localOnly, remoteOnly, sharedRemoteDisplayed] }
  };

  assert.equal(localHasOrcaCodexAccount(stats, 'here', 'cx-local'), true);
  assert.equal(localHasOrcaCodexAccount(stats, 'here', 'cx-remote'), false);
  assert.equal(localHasOrcaCodexAccount(stats, 'here', 'cx-both'), true);

  const [cell] = buildEdgeDockCells(stats, {
    limitsEnabled: true,
    items: [{ type: 'limit', provider: 'codex' }],
    localDeviceId: 'here',
    codexManagedAccounts: [],
    orcaCliAvailable: true
  });
  assert.equal(cell.accounts.find(a => a.accountKey === 'cx-local').switchAccountId, 'orca-codex:cx-local');
  assert.equal(cell.accounts.find(a => a.accountKey === 'cx-remote').switchAccountId, '');
  assert.equal(cell.accounts.find(a => a.accountKey === 'cx-both').switchAccountId, 'orca-codex:cx-both');

  // When Orca CLI is not available (e.g. leftover profiles after uninstall), hide Orca-only buttons.
  const [noCliCell] = buildEdgeDockCells(stats, {
    limitsEnabled: true,
    items: [{ type: 'limit', provider: 'codex' }],
    localDeviceId: 'here',
    codexManagedAccounts: [],
    orcaCliAvailable: false
  });
  assert.equal(noCliCell.accounts.find(a => a.accountKey === 'cx-local').switchAccountId, '');
  assert.equal(noCliCell.accounts.find(a => a.accountKey === 'cx-both').switchAccountId, '');
});

test('switchOrcaOnlyCodexAccount returns code without hard-coded English error and i18n copy does not claim login switched', async () => {
  const notInstalled = await switchOrcaOnlyCodexAccount('cx-key', {
    isEnabled: () => true,
    isInstalled: () => false
  });
  assert.deepEqual(notInstalled, { ok: false, code: 'orcaNotInstalled' });
  assert.equal(notInstalled.error, undefined);

  const unavailable = await switchOrcaOnlyCodexAccount('cx-key', {
    isEnabled: () => true,
    isInstalled: () => true,
    readSnapshot: async () => null
  });
  assert.deepEqual(unavailable, { ok: false, code: 'orcaUnavailable' });
  assert.equal(unavailable.error, undefined);

  for (const code of ['orcaNotInstalled', 'orcaUnavailable', 'orcaAmbiguous', 'orcaTimeout', 'orcaVerifyFailed', 'orcaSwitchFailed', 'notFound', 'invalid']) {
    const text = translate('en', `limits.codex.orcaSwitchError.${code}`);
    assert.ok(text && !text.startsWith('limits.codex.'));
    assert.doesNotMatch(text, /login switched/i);
  }
});

test('tray labels for Orca-only Codex accounts never reveal a masked email', () => {
  const { sortCodexAccountsForDisplay } = require('../../src/electron/tray');
  const { codexAccountDisplayLabel } = require('../../src/electron/renderer/accountIdentity');
  const source = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  const start = source.indexOf('function enabledTrayCodexAccounts()');
  const body = source.slice(start, source.indexOf('\nfunction ', start + 1));
  const row = (accountEmail, accountKey, accountName) => ({
    provider: 'codex', sourceDetail: 'orca', accountEmail, accountKey, accountName, accountLabel: 'Plus'
  });
  const labelsFor = providers => {
    const accounts = vm.runInNewContext(`${body}; enabledTrayCodexAccounts()`, {
      codexAccountsForRenderer: () => [],
      findOrcaCliBinary: () => 'orca',
      settings: { deviceId: 'here' },
      latestStats: { devices: [{ deviceId: 'here', limits: { providers } }] },
      sortCodexAccountsForDisplay
    });
    return accounts.map(account => codexAccountDisplayLabel(account, accounts, { maskEmail: true }));
  };

  // Both addresses mask to a***e@example.test, so the labels need a suffix.
  const labels = labelsFor([row('alice@example.test', 'k1'), row('aline@example.test', 'k2')]);
  assert.equal(new Set(labels).size, 2);
  assert.doesNotMatch(labels.join('\n'), /alice|aline/);

  // Workspace names, not plan names, tell the accounts apart when known.
  assert.deepEqual(
    labelsFor([row('alice@example.test', 'k1', 'Team A'), row('aline@example.test', 'k2', 'Team B')]),
    ['a***e@example.test · Team A', 'a***e@example.test · Team B']
  );
});
