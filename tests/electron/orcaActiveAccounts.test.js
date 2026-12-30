'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { codexAccountKey } = require('../../src/shared/providers/codex/auth');
const { accountKey: antigravityAccountKey } = require('../../src/shared/providers/antigravity/oauth');
const {
  resolveOrcaActiveAccounts,
  createOrcaActiveAccountsOwner
} = require('../../src/electron/providers/orcaActiveAccounts');

function makeSnapshot({
  codexActiveId = 'cx-2',
  codexHostId = undefined,
  claudeActiveId = 'cl-2',
  claudeHostId = undefined,
  agyActiveId = 'ag-1'
} = {}) {
  return {
    codex: {
      accounts: [
        { id: 'cx-1', email: 'shared@example.test', providerAccountId: 'ws-one', workspaceAccountId: 'ws-one', workspaceLabel: 'WS One' },
        { id: 'cx-2', email: 'shared@example.test', providerAccountId: 'ws-two', workspaceAccountId: 'ws-two', workspaceLabel: 'WS Two' }
      ],
      activeAccountId: codexActiveId,
      activeAccountIdsByRuntime: { host: codexHostId !== undefined ? codexHostId : codexActiveId, wsl: 'cx-1' }
    },
    claude: {
      accounts: [
        { id: 'cl-1', email: 'dev@example.test', organizationUuid: 'org-111', organizationName: 'Org One', home: '/secret/home/1' },
        { id: 'cl-2', email: 'dev@example.test', organizationUuid: 'org-222', organizationName: 'Org Two', home: '/secret/home/2' }
      ],
      activeAccountId: claudeActiveId,
      activeAccountIdsByRuntime: { host: claudeHostId !== undefined ? claudeHostId : claudeActiveId, wsl: 'cl-1' }
    },
    antigravity: {
      accounts: [
        { id: 'ag-1', email: 'agy@example.test', subject: 'sub-secret' }
      ],
      activeAccountId: agyActiveId,
      currentAccount: { email: 'agy@example.test', identityKnown: true }
    }
  };
}

test('resolves Codex second account and disambiguates same email by workspace', () => {
  const active = resolveOrcaActiveAccounts(makeSnapshot({ codexActiveId: 'cx-2' }), { enabled: true });
  assert.equal(active.codex.accountKey, codexAccountKey('shared@example.test', 'ws-two'));
  assert.notEqual(active.codex.accountKey, codexAccountKey('shared@example.test', 'ws-one'));
});

test('resolves Claude organization selection separately when email is shared', () => {
  const org1 = resolveOrcaActiveAccounts(makeSnapshot({ claudeActiveId: 'cl-1' }), { enabled: true });
  const org2 = resolveOrcaActiveAccounts(makeSnapshot({ claudeActiveId: 'cl-2' }), { enabled: true });
  assert.ok(org1.claude.accountKey);
  assert.ok(org2.claude.accountKey);
  assert.notEqual(org1.claude.accountKey, org2.claude.accountKey);
});

test('prefers host runtime selection over top-level activeAccountId', () => {
  const active = resolveOrcaActiveAccounts(makeSnapshot({
    codexActiveId: 'cx-1',
    codexHostId: 'cx-2',
    claudeActiveId: 'cl-1',
    claudeHostId: 'cl-2'
  }), { enabled: true });
  assert.equal(active.codex.accountKey, codexAccountKey('shared@example.test', 'ws-two'));
  assert.notEqual(
    active.claude.accountKey,
    resolveOrcaActiveAccounts(makeSnapshot({ claudeActiveId: 'cl-1' }), { enabled: true }).claude.accountKey
  );
});

test('returns null for null selection, unmatched id, or disabled sync', () => {
  const nullSelection = resolveOrcaActiveAccounts(makeSnapshot({
    codexActiveId: null,
    codexHostId: null,
    claudeActiveId: null,
    claudeHostId: null,
    agyActiveId: null
  }), { enabled: true });
  assert.equal(nullSelection.codex, null);
  assert.equal(nullSelection.claude, null);
  assert.equal(nullSelection.antigravity, null);

  const unmatched = resolveOrcaActiveAccounts(makeSnapshot({
    codexActiveId: 'missing-cx',
    codexHostId: 'missing-cx',
    claudeActiveId: 'missing-cl',
    claudeHostId: 'missing-cl',
    agyActiveId: 'missing-ag'
  }), { enabled: true });
  assert.equal(unmatched.codex, null);
  assert.equal(unmatched.claude, null);
  assert.equal(unmatched.antigravity, null);

  const disabled = resolveOrcaActiveAccounts(makeSnapshot(), { enabled: false });
  assert.deepEqual(disabled, { codex: null, claude: null, antigravity: null });
});

test('owner clears stale selection when Orca becomes unavailable, exposes only account keys, and never triggers quota refreshes', async () => {
  let snapshot = makeSnapshot();
  let calls = 0;
  let quotaRefreshes = 0;
  const changes = [];
  const bypassFlags = [];
  const owner = createOrcaActiveAccountsOwner({
    isEnabled: () => true,
    isInstalled: () => true,
    readSnapshot: async opts => {
      calls++;
      bypassFlags.push(Boolean(opts?.orcaSnapshotBypassCache));
      return snapshot;
    },
    onChange: keys => changes.push(keys),
    onQuotaRefresh: () => { quotaRefreshes++; }
  });

  const first = await owner.refresh();
  assert.deepEqual(bypassFlags, [false]);
  assert.equal(quotaRefreshes, 0);
  assert.equal(first.codex, codexAccountKey('shared@example.test', 'ws-two'));
  assert.equal(first.antigravity, antigravityAccountKey('agy@example.test'));
  assert.ok(first.claude);
  // Renderer-safe payload contains ONLY account keys, never raw Orca fields, home paths, or Orca ids.
  const serialized = JSON.stringify(first);
  assert.doesNotMatch(serialized, /cx-2|cl-2|ag-1|secret\/home|sub-secret|ws-two|org-222|shared@example/);

  // Orca goes down: stale active markers are cleared immediately.
  snapshot = null;
  const cleared = await owner.refresh();
  assert.deepEqual(cleared, { codex: null, claude: null, antigravity: null });
  assert.deepEqual(owner.getKeys(), { codex: null, claude: null, antigravity: null });
  assert.equal(changes.length, 2);
  assert.equal(calls, 2);
  assert.equal(quotaRefreshes, 0);
});

test('owner respects sync disabled without calling Orca CLI', async () => {
  let calls = 0;
  const owner = createOrcaActiveAccountsOwner({
    isEnabled: () => false,
    readSnapshot: async () => { calls++; return makeSnapshot(); }
  });
  assert.deepEqual(await owner.refresh(), { codex: null, claude: null, antigravity: null });
  assert.equal(calls, 0);
});

test('end-to-end Claude identity reads oauthAccount.accountUuid only when org agrees and falls back to unique email', () => {
  const { claudeFallbackIdentityFromOauth } = require('../../src/shared/providers/claude/limits');
  const { resolveMatchedActiveKeys } = require('../../src/electron/providers/orcaActiveAccounts');
  const prodKeyWithUuid = claudeFallbackIdentityFromOauth(
    { accountUuid: 'acc-uuid-999', organizationUuid: 'org-222' },
    { email: 'dev@example.test', organizationUuid: 'org-222' }
  ).accountKey;

  const matchedHome = resolveOrcaActiveAccounts(makeSnapshot({ claudeActiveId: 'cl-2' }), {
    enabled: true,
    readFileSync: () => JSON.stringify({
      oauthAccount: { accountUuid: 'acc-uuid-999', organizationUuid: 'org-222' }
    })
  });
  assert.equal(matchedHome.claude.accountKey, prodKeyWithUuid);
  assert.equal(matchedHome.claude.hasAccountUuid, true);

  // Mismatched org in .claude.json ignores accountUuid.
  const wrongOrg = resolveOrcaActiveAccounts(makeSnapshot({ claudeActiveId: 'cl-2' }), {
    enabled: true,
    readFileSync: () => JSON.stringify({
      oauthAccount: { accountUuid: 'acc-uuid-999', organizationUuid: 'org-other' }
    })
  });
  assert.equal(wrongOrg.claude.hasAccountUuid, false);

  // Unique-email fallback matches single local Claude row; ambiguous email stays unmatched.
  assert.deepEqual(
    resolveMatchedActiveKeys(wrongOrg, [
      { provider: 'claude', accountKey: prodKeyWithUuid, accountEmail: 'dev@example.test' }
    ]).claude,
    prodKeyWithUuid
  );
  assert.equal(
    resolveMatchedActiveKeys(wrongOrg, [
      { provider: 'claude', accountKey: 'k1', accountEmail: 'dev@example.test' },
      { provider: 'claude', accountKey: 'k2', accountEmail: 'dev@example.test' }
    ]).claude,
    null
  );
});

test('trayLayout excludes unselected orca Codex rows from active detection', () => {
  const { selectSource } = require('../../src/shared/trayLayout');
  const stats = {
    periods: { today: { totalTokens: 0, costUsd: 0, sessions: [], devices: [] } },
    limits: {
      providers: [
        { provider: 'codex', accountKey: 'orca-unselected', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 95, windowMinutes: 300 }] },
        { provider: 'codex', accountKey: 'system-live', status: 'ok', sourceDetail: 'app', windows: [{ kind: 'session', usedPercent: 25, windowMinutes: 300 }] }
      ]
    }
  };
  assert.equal(selectSource(stats, {
    provider: 'codex',
    accountMode: 'active',
    window: 'primary'
  }, { activeAccountKeys: {} }).providerRecord.accountKey, 'system-live');
});

test('Edge Dock pending switch wins over Orca key and remote rows stay inactive', () => {
  const { buildEdgeDockCells } = require('../../src/electron/renderer/edgeDock/presentation');
  const localProviders = [
    { provider: 'codex', accountKey: 'cx-1', status: 'ok', sourceDetail: 'managed', windows: [{ kind: 'session', usedPercent: 10, windowMinutes: 300 }] },
    { provider: 'codex', accountKey: 'cx-2', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 50, windowMinutes: 300 }] }
  ];
  const stats = {
    updatedAt: new Date().toISOString(),
    periods: { today: { totalTokens: 0, costUsd: 0, sessions: [], devices: [] } },
    devices: [
      { deviceId: 'local', limits: { providers: localProviders } },
      {
        deviceId: 'remote',
        limits: {
          providers: [
            { provider: 'codex', accountKey: 'cx-2', status: 'ok', sourceDetail: 'app', windows: [{ kind: 'session', usedPercent: 80, windowMinutes: 300 }] }
          ]
        }
      }
    ],
    limits: { providers: localProviders }
  };
  const [cell] = buildEdgeDockCells(stats, {
    limitsEnabled: true,
    items: [{ type: 'limit', provider: 'codex' }],
    localDeviceId: 'local',
    codexManagedAccounts: [{ id: 'm1', accountKey: 'cx-1', enabled: true }],
    activeCodexAccountId: 'm1',
    codexSwitchPending: true,
    activeCodexAccountKey: 'cx-2'
  });
  assert.equal(cell.accounts.find(a => a.active)?.accountKey, 'cx-1');
});
