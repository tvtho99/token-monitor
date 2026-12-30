'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgySwitcher, dockSwitchPrompt } = require('../../src/electron/providers/antigravity/agySwitcher');
const { accountKey } = require('../../src/shared/providers/antigravity/oauth');
const { translate } = require('../../src/electron/renderer/i18n');

const mainFrame = {};
const sender = { mainFrame };
const event = { sender, senderFrame: mainFrame };
const allowed = candidate => candidate === event;
const blockers = [{ pid: 42, name: 'agy.exe', startedAt: '0123456789abcdef' }];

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

function setup(runHelper = async () => ({ ok: true, blockers: [] }), extra = {}) {
  return createAgySwitcher({
    platform: 'win32',
    allowSender: allowed,
    oauthAccounts: () => [],
    runHelper,
    readOrcaAccounts: async () => orcaSnapshot(),
    selectOrcaAccount: async () => ({ ok: true }),
    clearOrcaCache: () => {},
    isInstalled: () => true,
    ...extra
  });
}

test('rejects untrusted callers, non-Windows platforms, and removed saved-session commands', async () => {
  let calls = 0;
  const run = setup(async () => { calls++; return { ok: true, blockers: [] }; });
  assert.deepEqual(await run({ sender, senderFrame: {} }, 'status'), { ok: false, code: 'forbidden' });
  assert.deepEqual(await setup(undefined, { platform: 'linux' })(event, 'status'), { ok: false, code: 'unavailable' });
  for (const removed of ['capture', 'rename', 'remove', 'setQuota', 'import', 'runAnything']) {
    assert.deepEqual(await run(event, removed), { ok: false, code: 'invalid' });
  }
  assert.deepEqual(await run(event, 'switch', { id: 'save-a' }), { ok: false, code: 'invalid' });
  assert.deepEqual(await run(event, 'switch', { id: '__backup__' }), { ok: false, code: 'invalid' });
  assert.deepEqual(await run(event, 'switch', { id: 'orca-not-a-uuid' }), { ok: false, code: 'invalid' });
  assert.deepEqual(await run(event, 'switch', { id: 'orca-../etc' }), { ok: false, code: 'invalid' });
  assert.equal(calls, 0);
});

test('lists Orca accounts without raw fields and applies dock masking', async () => {
  const dockFrame = {};
  const dockSender = { mainFrame: dockFrame };
  const dockEvent = { sender: dockSender, senderFrame: dockFrame };
  const run = setup(undefined, {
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

test('returns orcaUnavailable and clears active marker when Orca is unavailable', async () => {
  const liveAccounts = [];
  const run = setup(undefined, {
    readOrcaAccounts: async () => null,
    onLiveAccount: account => liveAccounts.push(account)
  });

  assert.deepEqual(await run(event, 'status'), { ok: false, code: 'orcaUnavailable' });
  assert.equal(liveAccounts.at(-1), null);
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }), { ok: false, code: 'orcaUnavailable' });
  assert.equal(liveAccounts.at(-1), null);
});

test('Orca switch verifies blockers, handles consent binding, and fails closed on scan errors', async () => {
  const selected = [];
  const guardCalls = [];
  let scanFails = false;
  let blockersChanged = false;
  let activeId = ORCA_UUID_A;
  let activeEmail = 'a@example.test';
  const bypassFlags = [];
  const run = setup(async request => {
    guardCalls.push(request);
    assert.equal(request.command, 'stopBlockers');
    if (scanFails) return { ok: false, code: 'processScanFailed' };
    if (!request.approvedBlockers) return { ok: false, code: 'blocked', blockers };
    if (blockersChanged) return { ok: false, code: 'processesChanged', blockers: [{ ...blockers[0], pid: 99 }] };
    return { ok: true, blockers: [] };
  }, {
    readOrcaAccounts: async ({ bypassCache } = {}) => {
      bypassFlags.push(Boolean(bypassCache));
      return orcaSnapshot({ activeAccountId: activeId, currentEmail: activeEmail });
    },
    selectOrcaAccount: async uuid => {
      selected.push(uuid);
      activeId = uuid;
      activeEmail = uuid === ORCA_UUID_B ? 'b@example.test' : 'a@example.test';
      return { ok: true };
    },
    confirmDockSwitch: () => false
  });

  // Dock cancel means no Orca call.
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }, 'dock'), { ok: false, code: 'cancelled' });
  assert.deepEqual(selected, []);

  // Settings confirmation is bound to id/frame and single-use.
  const blocked = await run(event, 'switch', { id: ORCA_ID_B });
  assert.equal(blocked.code, 'blocked');
  assert.ok(blocked.confirmationId);
  assert.deepEqual(blocked.blockers, [{ pid: 42, name: 'agy.exe' }]);
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_A, confirmationId: blocked.confirmationId }), { ok: false, code: 'processesChanged' });

  const blockedAgain = await run(event, 'switch', { id: ORCA_ID_B });
  blockersChanged = true;
  assert.equal((await run(event, 'switch', { id: ORCA_ID_B, confirmationId: blockedAgain.confirmationId })).code, 'processesChanged');
  assert.deepEqual(selected, []);

  // Approved switch succeeds and uses cache-bypassing reads.
  blockersChanged = false;
  const fresh = await run(event, 'switch', { id: ORCA_ID_B });
  const switched = await run(event, 'switch', { id: ORCA_ID_B, confirmationId: fresh.confirmationId });
  assert.equal(switched.ok, true);
  assert.equal(switched.liveEmail, 'b@example.test');
  assert.deepEqual(selected, [ORCA_UUID_B]);
  assert.equal(bypassFlags.every(Boolean), true);

  // Scan failure fails closed.
  scanFails = true;
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_A }), { ok: false, code: 'processScanFailed' });
});

test('Orca CLI error, timeout re-read, and post-switch verification mismatch are handled', async () => {
  let activeId = ORCA_UUID_A;
  let activeEmail = 'a@example.test';
  let cleared = 0;
  let mode = 'error';
  const run = setup(undefined, {
    readOrcaAccounts: async () => orcaSnapshot({ activeAccountId: activeId, currentEmail: activeEmail }),
    clearOrcaCache: () => { cleared++; },
    selectOrcaAccount: async uuid => {
      if (mode === 'error') return { ok: false, code: 'orcaSwitchFailed', timedOut: false };
      if (mode === 'timeout-applied') {
        activeId = uuid;
        activeEmail = 'b@example.test';
        return { ok: false, code: 'orcaTimeout', timedOut: true };
      }
      if (mode === 'timeout-not-applied') return { ok: false, code: 'orcaTimeout', timedOut: true };
      return { ok: true };
    }
  });

  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }), { ok: false, code: 'orcaSwitchFailed' });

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

test('readLiveAccount uses cached Orca active account and clears on unavailable or failure', async () => {
  const bypassFlags = [];
  const liveAccounts = [];
  let orcaResult = orcaSnapshot({ activeAccountId: ORCA_UUID_B, currentEmail: 'b@example.test' });
  let shouldThrow = false;
  const run = setup(undefined, {
    readOrcaAccounts: async ({ bypassCache } = {}) => {
      bypassFlags.push(Boolean(bypassCache));
      if (shouldThrow) throw new Error('boom');
      return orcaResult;
    },
    onLiveAccount: account => liveAccounts.push(account)
  });

  await run.readLiveAccount();
  assert.deepEqual(bypassFlags, [false]);
  assert.equal(liveAccounts.at(-1)?.accountEmail, 'b@example.test');

  orcaResult = null;
  await run.readLiveAccount();
  assert.equal(liveAccounts.at(-1), null);

  shouldThrow = true;
  await run.readLiveAccount();
  assert.equal(liveAccounts.at(-1), null);
});

test('dock cancels when originating window disappears after blocker prompt and warns with Cancel default', async () => {
  let available = true;
  const run = setup(async request => request.approvedBlockers ? { ok: true, blockers: [] } : { ok: false, code: 'blocked', blockers }, {
    allowSender: () => available,
    confirmDockSwitch: () => { available = false; return true; }
  });
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }, 'dock'), { ok: false, code: 'forbidden' });

  const options = dockSwitchPrompt((key, values) => translate('en', key, values), [
    { pid: 42, name: 'agy.exe' }, { pid: 43, name: 'Antigravity.exe' }
  ]);
  assert.equal(options.type, 'warning');
  assert.equal(options.buttons[options.defaultId], 'Cancel');
  assert.equal(options.buttons[options.cancelId], 'Cancel');
  assert.equal(options.buttons[1], 'End processes and switch');
  assert.match(options.detail, /agy\.exe \(PID 42\)/);
});

test('overlapping operations return busy and stale frame cannot switch', async () => {
  let finish;
  const run = setup(undefined, {
    selectOrcaAccount: () => new Promise(resolve => { finish = resolve; })
  });
  const pending = run(event, 'switch', { id: ORCA_ID_B });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await run(event, 'status'), { ok: false, code: 'busy' });
  finish({ ok: false, code: 'orcaSwitchFailed' });
  assert.deepEqual(await pending, { ok: false, code: 'orcaSwitchFailed' });
  assert.deepEqual(await run({ sender, senderFrame: {} }, 'switch', { id: ORCA_ID_B }), { ok: false, code: 'forbidden' });
});

test('matches active account by Orca id when two accounts share an email', async () => {
  const dockFrame = {};
  const dockSender = { mainFrame: dockFrame };
  const dockEvent = { sender: dockSender, senderFrame: dockFrame };
  const shared = {
    accounts: [
      { id: ORCA_UUID_A, email: 'shared@example.test' },
      { id: ORCA_UUID_B, email: 'shared@example.test' }
    ],
    activeAccountId: ORCA_UUID_B,
    currentAccount: { email: 'shared@example.test', identityKnown: true }
  };
  const run = setup(undefined, {
    allowSender: (candidate, surface) => surface === 'dock' ? candidate === dockEvent : candidate === event,
    readOrcaAccounts: async () => shared
  });

  const settingsStatus = await run(event, 'status');
  assert.equal(settingsStatus.activeAccountId, ORCA_ID_B);
  const dockStatus = await run(dockEvent, 'status', {}, 'dock');
  assert.deepEqual(dockStatus.accounts.map(account => ({ id: account.id, active: account.active })), [
    { id: ORCA_ID_A, active: false },
    { id: ORCA_ID_B, active: true }
  ]);
});

test('passes full displayed Orca accounts as peers so colliding masked emails get distinct labels', async () => {
  const { accountTitleLabel } = require('../../src/electron/renderer/accountIdentity');
  const dockFrame = {};
  const dockSender = { mainFrame: dockFrame };
  const dockEvent = { sender: dockSender, senderFrame: dockFrame };
  const colliding = {
    accounts: [
      { id: ORCA_UUID_A, email: 'alice1@example.test' },
      { id: ORCA_UUID_B, email: 'alice2@example.test' }
    ],
    activeAccountId: ORCA_UUID_A,
    currentAccount: { email: 'alice1@example.test', identityKnown: true }
  };
  const run = setup(undefined, {
    allowSender: (candidate, surface) => surface === 'dock' ? candidate === dockEvent : candidate === event,
    oauthAccounts: () => [],
    readOrcaAccounts: async () => colliding,
    dockAccountLabel: (account, peers, index) => accountTitleLabel(account, peers, { maskEmail: true, index })
  });

  const dockStatus = await run(dockEvent, 'status', {}, 'dock');
  assert.equal(dockStatus.accounts.length, 2);
  assert.notEqual(dockStatus.accounts[0].accountDisplayName, dockStatus.accounts[1].accountDisplayName);
});

test('re-reads Orca and publishes real live account after a non-timeout select failure', async () => {
  const liveAccounts = [];
  let activeId = ORCA_UUID_A;
  let activeEmail = 'a@example.test';
  let readCount = 0;
  let failReadAfter = false;
  const run = setup(undefined, {
    readOrcaAccounts: async () => {
      readCount++;
      if (failReadAfter && readCount > 1) return null;
      return orcaSnapshot({ activeAccountId: activeId, currentEmail: activeEmail });
    },
    selectOrcaAccount: async uuid => {
      // Simulate Orca writing the credential then failing its own verification.
      activeId = uuid;
      activeEmail = 'b@example.test';
      return { ok: false, code: 'orcaSwitchFailed', timedOut: false };
    },
    onLiveAccount: account => liveAccounts.push(account)
  });

  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }), { ok: false, code: 'orcaSwitchFailed' });
  assert.equal(readCount, 2);
  assert.equal(liveAccounts.at(-1)?.accountEmail, 'b@example.test');

  readCount = 0;
  failReadAfter = true;
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }), { ok: false, code: 'orcaSwitchFailed' });
  assert.equal(liveAccounts.at(-1), null);
});
