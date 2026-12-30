'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { codexAccountKey } = require('../../src/shared/providers/codex/auth');
const { createOrcaActiveAccountsOwner } = require('../../src/electron/providers/orcaActiveAccounts');
const { switchOrcaOnlyCodexAccount } = require('../../src/electron/providers/codex/orcaSync');
const { createAgySwitcher } = require('../../src/electron/providers/antigravity/agySwitcher');
const { buildEdgeDockCells } = require('../../src/electron/renderer/edgeDock/presentation');

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const mainFrame = {};
const event = { sender: { mainFrame }, senderFrame: mainFrame };

function snapshot() {
  return {
    codex: {
      accounts: [
        { id: UUID_1, email: 'cx1@example.test', providerAccountId: 'ws-1' },
        { id: UUID_2, email: 'cx2@example.test', providerAccountId: 'ws-2' }
      ],
      activeAccountId: UUID_2,
      activeAccountIdsByRuntime: { host: UUID_2 }
    },
    claude: {
      accounts: [{ id: UUID_1, email: 'cl@example.test', organizationUuid: 'org-1' }],
      activeAccountId: UUID_1,
      activeAccountIdsByRuntime: { host: UUID_1 }
    },
    antigravity: {
      accounts: [{ id: UUID_1, email: 'ag@example.test' }],
      activeAccountId: UUID_1,
      currentAccount: { email: 'ag@example.test', identityKnown: true }
    }
  };
}

test('Orca matrix: not installed, stopped, running, sync disabled, and running -> stopped -> running', async () => {
  let installed = false;
  let running = false;
  let syncEnabled = true;
  let cliCalls = 0;

  const activeOwner = createOrcaActiveAccountsOwner({
    isEnabled: () => syncEnabled,
    isInstalled: () => installed,
    readSnapshot: async () => {
      cliCalls++;
      return running ? snapshot() : null;
    }
  });
  const agy = createAgySwitcher({
    platform: 'win32',
    allowSender: candidate => candidate === event,
    isInstalled: () => installed,
    readOrcaAccounts: async () => {
      cliCalls++;
      return running ? snapshot().antigravity : null;
    },
    runHelper: async () => ({ ok: true, blockers: [] })
  });

  // Not installed: zero CLI calls, orcaNotInstalled for AGY, null for Codex/Claude/AGY active keys.
  assert.deepEqual(await activeOwner.refresh(), { codex: null, claude: null, antigravity: null });
  assert.deepEqual(await agy(event, 'status'), { ok: false, code: 'orcaNotInstalled' });
  await agy.readLiveAccount();
  assert.equal(cliCalls, 0);

  // Installed but stopped: orcaUnavailable for AGY, null active keys.
  installed = true;
  assert.deepEqual(await activeOwner.refresh(), { codex: null, claude: null, antigravity: null });
  assert.deepEqual(await agy(event, 'status'), { ok: false, code: 'orcaUnavailable' });

  // Running: all 3 providers resolve.
  running = true;
  const live = await activeOwner.refresh();
  assert.equal(live.codex, codexAccountKey('cx2@example.test', 'ws-2'));
  assert.ok(live.claude);
  assert.ok(live.antigravity);
  assert.equal((await agy(event, 'status')).ok, true);

  // Running -> stopped clears stale active markers.
  running = false;
  assert.deepEqual(await activeOwner.refresh(), { codex: null, claude: null, antigravity: null });
  assert.deepEqual(await agy(event, 'status'), { ok: false, code: 'orcaUnavailable' });

  // Stopped -> running recovers automatically.
  running = true;
  assert.equal((await activeOwner.refresh()).codex, codexAccountKey('cx2@example.test', 'ws-2'));
  assert.equal((await agy(event, 'status')).ok, true);

  // Sync disabled: zero CLI calls, null active keys.
  syncEnabled = false;
  const callsBefore = cliCalls;
  assert.deepEqual(await activeOwner.refresh(), { codex: null, claude: null, antigravity: null });
  assert.equal(cliCalls, callsBefore);
});

test('Orca-only Codex switch selects UUID via Orca without touching system auth and fails fully on error', async () => {
  let hostId = UUID_1;
  const key2 = codexAccountKey('cx2@example.test', 'ws-2');
  const selected = [];
  const okRes = await switchOrcaOnlyCodexAccount(key2, {
    isEnabled: () => true,
    isInstalled: () => true,
    readSnapshot: async () => ({ codex: { ...snapshot().codex, activeAccountId: hostId, activeAccountIdsByRuntime: { host: hostId } } }),
    clearCache: () => {},
    selectAccount: async ({ agent, account }) => {
      selected.push([agent, account]);
      hostId = account;
      return { ok: true };
    }
  });
  assert.deepEqual(okRes, { ok: true, activeAccountId: 'orca-codex:' + key2, activeAccountKey: key2 });
  assert.deepEqual(selected, [['codex', UUID_2]]);

  const failRes = await switchOrcaOnlyCodexAccount(key2, {
    isEnabled: () => true,
    isInstalled: () => true,
    readSnapshot: async () => snapshot(),
    clearCache: () => {},
    selectAccount: async () => ({ ok: false, code: 'orcaSwitchFailed', timedOut: false })
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.code, 'orcaSwitchFailed');
});

test('main.js passes undefined (not null) for activeAgyAccount when unknown so AGY headline survives', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const mainSource = fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
  assert.match(mainSource, /activeAgyAccount:\s*process\.platform === 'win32' && settings\?\.antigravityQuotaSource !== 'cli' && activeAgyAccount \? activeAgyAccount : undefined/);

  const stats = {
    updatedAt: new Date().toISOString(),
    periods: { today: { totalTokens: 0, costUsd: 0, sessions: [], devices: [] } },
    limits: {
      providers: [
        { provider: 'antigravity', accountKey: 'ag-1', status: 'ok', windows: [{ kind: 'session', usedPercent: 30, windowMinutes: 300 }] }
      ]
    }
  };
  const [cell] = buildEdgeDockCells(stats, {
    limitsEnabled: true,
    items: [{ type: 'limit', provider: 'antigravity' }],
    activeAgyAccount: undefined
  });
  assert.equal(cell.remainingPercent, 70);
});
