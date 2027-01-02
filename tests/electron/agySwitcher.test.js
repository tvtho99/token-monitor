'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgySwitcher } = require('../../src/electron/providers/antigravity/agySwitcher');
const { accountKey } = require('../../src/shared/providers/antigravity/oauth');

const mainFrame = {};
const sender = { mainFrame };
const event = { sender, senderFrame: mainFrame };
const allowed = candidate => candidate === event;

const ORCA_UUID_A = '11111111-1111-4111-8111-111111111111';
const ORCA_UUID_B = '22222222-2222-4222-8222-222222222222';
const ORCA_ID_A = 'orca-' + ORCA_UUID_A;
const ORCA_ID_B = 'orca-' + ORCA_UUID_B;

function orcaSnapshot({ activeAccountId = ORCA_UUID_A, currentEmail = 'a@example.test', extraAccounts = [] } = {}) {
  return {
    accounts: [
      { id: ORCA_UUID_A, email: 'a@example.test', subject: 'sub-secret-a', authMethod: 'oauth', createdAt: 1, updatedAt: 2 },
      { id: ORCA_UUID_B, email: 'b@example.test', subject: 'sub-secret-b', authMethod: 'oauth', createdAt: 3, updatedAt: 4 },
      ...extraAccounts
    ],
    activeAccountId,
    selectedAccountId: activeAccountId,
    restoresSelectionAtLaunch: true,
    currentAccount: currentEmail ? { email: currentEmail, subject: 'sub-secret', authMethod: 'oauth', identityKnown: true, expiresIn: 3600 } : null,
    agyInstalled: true
  };
}

function setup(extra = {}) {
  return createAgySwitcher({
    platform: 'win32',
    allowSender: allowed,
    oauthAccounts: () => [],
    readOrcaAccounts: async () => orcaSnapshot(),
    selectOrcaAccount: async () => ({ ok: true }),
    clearOrcaCache: () => {},
    isInstalled: () => true,
    ...extra
  });
}

test('rejects untrusted callers, non-Windows platforms, malformed ids, and removed commands', async () => {
  let calls = 0;
  const run = setup({ selectOrcaAccount: async () => { calls++; return { ok: true }; } });
  assert.deepEqual(await run({ sender, senderFrame: {} }, 'status'), { ok: false, code: 'forbidden' });
  assert.deepEqual(await setup({ platform: 'linux' })(event, 'status'), { ok: false, code: 'unavailable' });
  for (const removed of ['capture', 'rename', 'remove', 'setQuota', 'import', 'runAnything']) {
    assert.deepEqual(await run(event, removed), { ok: false, code: 'invalid' });
  }
  assert.deepEqual(await run(event, 'switch', { id: 'save-a' }), { ok: false, code: 'invalid' });
  assert.deepEqual(await run(event, 'switch', { id: '__backup__' }), { ok: false, code: 'invalid' });
  assert.deepEqual(await run(event, 'switch', { id: 'orca-not-a-uuid' }), { ok: false, code: 'invalid' });
  assert.deepEqual(await run(event, 'switch', { id: 'orca-../etc' }), { ok: false, code: 'invalid' });
  assert.equal(calls, 0);
});

test('switches directly through Orca with no process scan or confirmation in Settings and Dock', async () => {
  let activeId = ORCA_UUID_A;
  let activeEmail = 'a@example.test';
  const selected = [];
  const bypassFlags = [];
  const run = setup({
    readOrcaAccounts: async ({ bypassCache } = {}) => {
      bypassFlags.push(Boolean(bypassCache));
      return orcaSnapshot({ activeAccountId: activeId, currentEmail: activeEmail });
    },
    selectOrcaAccount: async uuid => {
      selected.push(uuid);
      activeId = uuid;
      activeEmail = uuid === ORCA_UUID_B ? 'b@example.test' : 'a@example.test';
      return { ok: true };
    }
  });

  // Settings switch calls select once immediately.
  const settingsRes = await run(event, 'switch', { id: ORCA_ID_B });
  assert.equal(settingsRes.ok, true);
  assert.equal(settingsRes.liveEmail, 'b@example.test');
  assert.deepEqual(selected, [ORCA_UUID_B]);
  assert.equal(bypassFlags.every(Boolean), true);

  // Dock switch behaves identically (calls select once immediately, no prompt).
  const dockRes = await run(event, 'switch', { id: ORCA_ID_A }, 'dock');
  assert.equal(dockRes.ok, true);
  assert.equal(dockRes.accounts.find(a => a.active)?.id, ORCA_ID_A);
  assert.deepEqual(selected, [ORCA_UUID_B, ORCA_UUID_A]);
});

test('lists Orca accounts without raw fields and applies dock masking', async () => {
  const dockFrame = {};
  const dockSender = { mainFrame: dockFrame };
  const dockEvent = { sender: dockSender, senderFrame: dockFrame };
  const run = setup({
    allowSender: (candidate, surface) => surface === 'dock' ? candidate === dockEvent : candidate === event,
    oauthAccounts: () => [{ accountKey: 'key-a', accountEmail: 'A@EXAMPLE.TEST' }],
    readOrcaAccounts: async () => orcaSnapshot({
      activeAccountId: ORCA_UUID_B,
      currentEmail: 'b@example.test',
      extraAccounts: [{ id: 'not-a-uuid', email: 'bad@example.test' }]
    }),
    dockAccountLabel: account => `masked:${account.accountEmail.toLowerCase().slice(0, 1)}`
  });

  const settingsStatus = await run(event, 'status');
  assert.equal(settingsStatus.ok, true);
  assert.equal(settingsStatus.liveEmail, 'b@example.test');
  assert.equal(settingsStatus.activeAccountId, ORCA_ID_B);
  assert.deepEqual(settingsStatus.accounts, [
    { id: ORCA_ID_A, email: 'a@example.test', label: 'a@example.test', source: 'orca' },
    { id: ORCA_ID_B, email: 'b@example.test', label: 'b@example.test', source: 'orca' }
  ]);
  assert.doesNotMatch(JSON.stringify(settingsStatus), /sub-secret|authMethod|createdAt|updatedAt|expiresIn|restoresSelectionAtLaunch/);

  const dockStatus = await run(dockEvent, 'status', {}, 'dock');
  assert.deepEqual(dockStatus, {
    ok: true,
    accounts: [
      { accountKey: 'key-a', accountKeyAliases: [accountKey('a@example.test')], accountDisplayName: 'masked:a', id: ORCA_ID_A, source: 'orca', active: false },
      { accountKey: accountKey('b@example.test'), accountDisplayName: 'masked:b', id: ORCA_ID_B, source: 'orca', active: true }
    ]
  });
});

test('returns orcaNotInstalled without reading CLI and orcaUnavailable when stopped', async () => {
  let reads = 0;
  const notInstalled = setup({ isInstalled: () => false, readOrcaAccounts: async () => { reads++; return orcaSnapshot(); } });
  assert.deepEqual(await notInstalled(event, 'status'), { ok: false, code: 'orcaNotInstalled' });
  assert.equal(reads, 0);

  const liveAccounts = [];
  const stopped = setup({ readOrcaAccounts: async () => null, onLiveAccount: account => liveAccounts.push(account) });
  assert.deepEqual(await stopped(event, 'status'), { ok: false, code: 'orcaUnavailable' });
  assert.deepEqual(liveAccounts, []);
});

test('Orca poll and status failures keep the last confirmed dock account until recovery', async () => {
  let snapshot = orcaSnapshot();
  const live = [];
  const run = setup({
    readOrcaAccounts: async () => snapshot,
    onLiveAccount: account => live.push(account?.accountEmail)
  });
  await run.readLiveAccount();
  snapshot = null;
  await run.readLiveAccount();
  assert.equal((await run(event, 'status')).code, 'orcaUnavailable');
  assert.deepEqual(live, ['a@example.test']);
  snapshot = orcaSnapshot({ activeAccountId: ORCA_UUID_B });
  await run.readLiveAccount();
  assert.equal(live.at(-1), 'b@example.test');
});

test('handles CLI error, timeout re-read, verification mismatch, and non-timeout live re-read', async () => {
  let activeId = ORCA_UUID_A;
  let activeEmail = 'a@example.test';
  let cleared = 0;
  let mode = 'error';
  const liveAccounts = [];
  const run = setup({
    readOrcaAccounts: async () => orcaSnapshot({ activeAccountId: activeId, currentEmail: activeEmail }),
    clearOrcaCache: () => { cleared++; },
    onLiveAccount: account => liveAccounts.push(account),
    selectOrcaAccount: async uuid => {
      if (mode === 'error') {
        activeId = uuid;
        activeEmail = 'b@example.test';
        return { ok: false, code: 'orcaSwitchFailed', timedOut: false };
      }
      if (mode === 'timeout-applied') {
        activeId = uuid;
        activeEmail = 'b@example.test';
        return { ok: false, code: 'orcaTimeout', timedOut: true };
      }
      if (mode === 'timeout-not-applied') return { ok: false, code: 'orcaTimeout', timedOut: true };
      return { ok: true };
    }
  });

  // Non-timeout error still re-reads and publishes real live email.
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }), { ok: false, code: 'orcaSwitchFailed' });
  assert.equal(liveAccounts.at(-1)?.accountEmail, 'b@example.test');

  activeId = ORCA_UUID_A;
  activeEmail = 'a@example.test';
  mode = 'timeout-applied';
  const applied = await run(event, 'switch', { id: ORCA_ID_B });
  assert.equal(applied.ok, true);
  assert.equal(applied.liveEmail, 'b@example.test');
  assert.ok(cleared >= 1);

  mode = 'timeout-not-applied';
  activeId = ORCA_UUID_A;
  activeEmail = 'a@example.test';
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }), { ok: false, code: 'orcaTimeout' });

  mode = 'mismatch';
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }), { ok: false, code: 'orcaVerifyFailed' });
});

test('double click returns busy, stale frame is rejected before select, and login drift updates marker', async () => {
  let finish;
  let selects = 0;
  let allowedNow = true;
  let activeId = ORCA_UUID_A;
  let activeEmail = 'a@example.test';
  const liveAccounts = [];
  const run = setup({
    allowSender: candidate => allowedNow && candidate === event,
    readOrcaAccounts: async () => orcaSnapshot({ activeAccountId: activeId, currentEmail: activeEmail }),
    onLiveAccount: account => liveAccounts.push(account),
    selectOrcaAccount: uuid => {
      selects++;
      return new Promise(resolve => {
        finish = () => {
          activeId = uuid;
          activeEmail = uuid === ORCA_UUID_B ? 'b@example.test' : 'a@example.test';
          resolve({ ok: true });
        };
      });
    }
  });

  const first = run(event, 'switch', { id: ORCA_ID_B });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }), { ok: false, code: 'busy' });
  assert.equal(selects, 1);
  finish();
  assert.equal((await first).ok, true);

  // Stale window rejected before select.
  allowedNow = false;
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_A }), { ok: false, code: 'forbidden' });
  assert.equal(selects, 1);

  // Login drift back to A updates active marker with no error and no re-switch.
  allowedNow = true;
  activeId = ORCA_UUID_A;
  activeEmail = 'a@example.test';
  await run.readLiveAccount();
  assert.equal(liveAccounts.at(-1)?.accountEmail, 'a@example.test');
  assert.equal(selects, 1);
});

test('matches active account by Orca id when two accounts share an email and disambiguates colliding masked labels', async () => {
  const { accountTitleLabel } = require('../../src/electron/renderer/accountIdentity');
  const dockFrame = {};
  const dockSender = { mainFrame: dockFrame };
  const dockEvent = { sender: dockSender, senderFrame: dockFrame };
  const shared = {
    accounts: [
      { id: ORCA_UUID_A, email: 'alice1@example.test' },
      { id: ORCA_UUID_B, email: 'alice2@example.test' }
    ],
    activeAccountId: ORCA_UUID_B,
    currentAccount: { email: 'alice2@example.test', identityKnown: true }
  };
  const run = setup({
    allowSender: (candidate, surface) => surface === 'dock' ? candidate === dockEvent : candidate === event,
    oauthAccounts: () => [],
    readOrcaAccounts: async () => shared,
    dockAccountLabel: (account, peers, index) => accountTitleLabel(account, peers, { maskEmail: true, index })
  });

  const settingsStatus = await run(event, 'status');
  assert.equal(settingsStatus.activeAccountId, ORCA_ID_B);
  const dockStatus = await run(dockEvent, 'status', {}, 'dock');
  assert.deepEqual(dockStatus.accounts.map(a => ({ id: a.id, active: a.active })), [
    { id: ORCA_ID_A, active: false },
    { id: ORCA_ID_B, active: true }
  ]);
  assert.notEqual(dockStatus.accounts[0].accountDisplayName, dockStatus.accounts[1].accountDisplayName);
});

test('Orca success and timeout recovery both require the Windows login to match', async () => {
  for (const surface of ['settings', 'dock']) {
    const published = [];
    const refreshes = [];
    let nativeEmail = 'a@example.test';
    let selected = false;
    const run = setup({
      readOrcaAccounts: async () => orcaSnapshot({ activeAccountId: selected ? ORCA_UUID_B : ORCA_UUID_A }),
      selectOrcaAccount: async () => {
        selected = true;
        return surface === 'dock' ? { ok: false, timedOut: true } : { ok: true };
      },
      runLocal: async () => ({ ok: true, accounts: [], liveEmail: nativeEmail }),
      queueLimitInvalidation: async scope => refreshes.push(scope),
      onLiveAccount: account => published.push(account?.accountEmail)
    });
    const switchToB = () => run(event, 'switch', { id: ORCA_ID_B }, surface);
    assert.deepEqual(await switchToB(), { ok: false, code: 'orcaVerifyFailed' });
    assert.deepEqual(published, ['a@example.test']);
    nativeEmail = null;
    assert.equal((await switchToB()).ok, false);
    assert.equal(published.includes('b@example.test'), false);
    assert.deepEqual(refreshes, []);
    nativeEmail = 'B@example.test';
    const confirmed = await switchToB();
    assert.equal(confirmed.ok, true);
    assert.deepEqual(refreshes, [{ provider: 'antigravity' }]);
    assert.equal(published.at(-1), 'b@example.test');
    if (surface === 'dock') assert.equal(confirmed.accounts.find(row => row.active).id, ORCA_ID_B);
    else assert.equal(confirmed.liveEmail, 'b@example.test');
  }
});

test('manual refresh and offline switches request all quotas, unlike status and polling', async () => {
  const target = { id: 'linked', accountKey: 'managed-key', accountEmail: 'a@example.test' };
  const refreshes = [];
  const run = setup({
    readOrcaAccounts: async () => null,
    oauthAccounts: () => [target, { accountEmail: 'b@example.test', id: 'other' }],
    queueLimitInvalidation: async (scope, reason) => {
      refreshes.push({ scope, reason });
      throw new Error('quota offline');
    },
    runLocal: async () => ({
      ok: true, liveEmail: target.accountEmail, accounts: [{ id: ORCA_UUID_A, email: target.accountEmail }]
    })
  });
  await run.readLiveAccount();
  const status = await run(event, 'status');
  assert.deepEqual(refreshes, []);
  await run(event, 'status', { refreshQuotas: true });
  assert.deepEqual(refreshes.shift(), { scope: { provider: 'antigravity' }, reason: 'manual' });
  for (const surface of ['settings', 'dock']) {
    const result = await run(event, 'switch', { id: status.accounts[0].id }, surface);
    assert.equal(result.ok, true);
    assert.deepEqual(refreshes.shift(), {
      scope: { provider: 'antigravity' },
      reason: 'system-account-switch'
    });
  }
  assert.deepEqual(refreshes, []);
});

test('local sessions switch without Orca and never expose native fields', async () => {
  const calls = [];
  const run = setup({
    isInstalled: () => false,
    runLocal: async request => {
      calls.push(request.command);
      return { ok: true, accounts: [{ id: ORCA_UUID_A, email: 'a@example.test', secret: 'private' }],
        liveEmail: request.command === 'switch' ? 'a@example.test' : null };
    }
  });
  const status = await run(event, 'status');
  assert.equal(status.ok, true);
  assert.deepEqual(status.accounts, [{ id: 'local-' + ORCA_UUID_A, email: 'a@example.test', label: 'a@example.test', source: 'local' }]);
  const dock = await run(event, 'switch', { id: status.accounts[0].id }, 'dock');
  assert.equal(dock.accounts[0].active, true);
  assert.equal(JSON.stringify(dock).includes('private'), false);
  assert.deepEqual(calls, ['status', 'switch']);
});

test('an offline switch refreshes both active and inactive quotas even after a failed Auto probe', async t => {
  const { createLimitsRuntime } = require('../../src/shared/limits/runtime');
  const { daily } = require('../fixtures/antigravityQuotaSummaryArgon.json');
  const accounts = ['a', 'b'].map(id => ({
    id, accountEmail: id + '@example.test', accountKey: accountKey(id + '@example.test'),
    credentials: { accessToken: 'fixture-' + id, projectId: 'fixture' }
  }));
  let requests = 0;
  const summary = structuredClone(daily);
  const weekly = summary.groups[0].buckets.find(bucket => bucket.bucketId === 'gemini-weekly');
  weekly.remainingFraction = 0.83;
  const runtime = createLimitsRuntime({
    limitProviders: ['antigravity'], antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: accounts, orcaAccountSyncEnabled: false
  }, {
    autoStart: false, autoRetry: false, antigravityProbe: async () => null,
    fetch: async url => {
      if (url.endsWith(':loadCodeAssist')) return Response.json({});
      assert.ok(url.endsWith(':retrieveUserQuotaSummary'));
      requests++;
      return Response.json(summary);
    }
  });
  t.after(() => runtime.stop());
  await runtime.refresh({ provider: 'antigravity' }, 'manual');
  assert.equal(requests, 2);
  weekly.remainingFraction = 0.37;
  let pending;
  const run = setup({
    isInstalled: () => false, oauthAccounts: () => accounts,
    runLocal: async () => ({ ok: true, liveEmail: accounts[1].accountEmail,
      accounts: [{ id: ORCA_UUID_B, email: accounts[1].accountEmail }] }),
    queueLimitInvalidation: (scope, reason) => (pending = runtime.refresh(scope, reason))
  });
  assert.equal((await run(event, 'switch', { id: 'local-' + ORCA_UUID_B }, 'dock')).ok, true);
  await pending;
  assert.equal(requests, 4);
  for (const account of accounts) {
    const row = runtime.getSnapshot().providers.find(entry => entry.accountKey === account.accountKey);
    assert.ok(row.windows.some(window => window.remainingPercent === 37));
  }
});

test('offline capture uses only the linked live email and rejects dock management', async () => {
  const requests = [];
  const run = setup({
    readOrcaAccounts: async () => null,
    oauthAccounts: () => [{ accountEmail: 'a@example.test' }, { accountEmail: 'b@example.test' }],
    runLocal: async request => {
      requests.push(request);
      return { ok: true, accounts: [], liveEmail: 'a@example.test' };
    }
  });
  assert.equal((await run(event, 'capture', {}, 'dock')).code, 'invalid');
  assert.equal((await run(event, 'remove', { id: 'local-' + ORCA_UUID_A }, 'dock')).code, 'invalid');
  assert.equal((await run(event, 'switch', { id: 'local-invalid' })).code, 'invalid');
  assert.equal((await run(event, 'capture', { email: 'unknown@example.test' })).code, 'oauthRequired');
  assert.equal(requests.length, 0);
  assert.equal((await run(event, 'capture', { email: 'A@example.test', storePath: 'ignored' })).ok, true);
  assert.deepEqual(requests[0], { command: 'capture', id: undefined, oauthEmails: ['a@example.test'] });
});

test('Orca rows and local backups share one switch action and use the native live login', async () => {
  let online = true;
  const run = setup({
    readOrcaAccounts: async () => online ? orcaSnapshot() : null,
    runLocal: async () => ({ ok: true, accounts: [{ id: ORCA_UUID_B, email: 'b@example.test' }], liveEmail: 'b@example.test' })
  });
  const status = await run(event, 'status');
  assert.equal(status.accounts.length, 2);
  assert.equal(status.accounts[1].id, ORCA_ID_B);
  assert.equal(status.saved[0].id, 'local-' + ORCA_UUID_B);
  assert.equal(status.liveEmail, 'b@example.test');
  assert.equal(status.activeAccountId, null);
  online = false;
  const offline = await run(event, 'status', {}, 'dock');
  assert.equal(offline.accounts.length, 1);
  assert.equal(offline.accounts[0].source, 'local');
  assert.equal(offline.accounts[0].active, true);
});
