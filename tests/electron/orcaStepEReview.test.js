'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMatchedOrcaKeysPublisher } = require('../../src/electron/providers/orcaActiveAccounts');
const { switchOrcaOnlyCodexAccount } = require('../../src/electron/providers/codex/orcaSync');
const { buildEdgeDockCells } = require('../../src/electron/renderer/edgeDock/presentation');
const { translate } = require('../../src/electron/renderer/i18n');

test('createMatchedOrcaKeysPublisher pushes on Orca-first, rows-first, and disappear/return orders', () => {
  let matched = { codex: null, claude: null, antigravity: null };
  const sent = [];
  const publish = createMatchedOrcaKeysPublisher({
    getMatchedKeys: () => matched,
    send: keys => sent.push(keys)
  });

  // Orca arrives before rows -> pushes null once, then pushes key once rows arrive.
  assert.equal(publish(), true);
  assert.equal(publish(), false);
  matched = { codex: 'cx-key-1', claude: null, antigravity: null };
  assert.equal(publish(), true);
  assert.equal(publish(), false);

  // Row disappears -> pushes null; row returns -> pushes key again.
  matched = { codex: null, claude: null, antigravity: null };
  assert.equal(publish(), true);
  matched = { codex: 'cx-key-1', claude: null, antigravity: null };
  assert.equal(publish(), true);

  assert.deepEqual(sent.map(entry => entry.codex), [null, 'cx-key-1', null, 'cx-key-1']);
});

test('Edge Dock exposes orca-codex switchAccountId for local Orca-only Codex rows and never for remote rows', () => {
  const localRows = [
    { provider: 'codex', accountKey: 'cx-1', accountEmail: 'one@example.test', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 20, windowMinutes: 300 }] },
    { provider: 'codex', accountKey: 'cx-2', accountEmail: 'two@example.test', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 40, windowMinutes: 300 }] }
  ];
  const stats = {
    updatedAt: new Date().toISOString(),
    periods: { today: { totalTokens: 0, costUsd: 0, sessions: [], devices: [] } },
    devices: [
      { deviceId: 'local', limits: { providers: localRows } },
      { deviceId: 'remote', limits: { providers: [{ provider: 'codex', accountKey: 'cx-3', status: 'ok', sourceDetail: 'orca', source: 'remote', windows: [{ kind: 'session', usedPercent: 10, windowMinutes: 300 }] }] } }
    ],
    limits: { providers: localRows }
  };
  const [cell] = buildEdgeDockCells(stats, {
    limitsEnabled: true,
    items: [{ type: 'limit', provider: 'codex' }],
    localDeviceId: 'local',
    codexManagedAccounts: [],
    activeCodexAccountKey: 'cx-1'
  });
  const first = cell.accounts.find(a => a.accountKey === 'cx-1');
  const second = cell.accounts.find(a => a.accountKey === 'cx-2');
  assert.equal(first.active, true);
  assert.equal(first.switchAccountId, '');
  assert.equal(second.active, false);
  assert.equal(second.switchAccountId, 'orca-codex:cx-2');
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

test('main.js clears pending state on authoritative Orca switch and exposes orca-codex rows in tray', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const mainSource = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  assert.match(mainSource, /if \(orcaMatchedId && !codexSwitchLaneBusy\)/);
  assert.match(mainSource, /codexPresentationPendingAccountId = '';/);
  assert.match(mainSource, /id: `orca-codex:\$\{row\.accountKey\}`/);
});
