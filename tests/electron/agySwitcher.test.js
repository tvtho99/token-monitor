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
const accounts = [{ id: 'save-a', email: 'a@example.test', label: 'Account A', plan: 'pro', resetAt: null, lastUsedAt: null }];
const success = { ok: true, accounts, liveEmail: 'a@example.test' };
const blockers = [{ pid: 42, name: 'agy.exe', startedAt: '0123456789abcdef' }];

function setup(runHelper, extra = {}) {
  return createAgySwitcher({
    platform: 'win32', allowSender: allowed, storePath: () => 'private-store/accounts.json',
    oauthAccounts: () => [{ accountKey: 'key-a', accountEmail: 'a@example.test' }], runHelper, ...extra
  });
}

test('rejects native commands from untrusted settings and non-Windows callers', async () => {
  let calls = 0;
  const runHelper = async () => { calls++; return success; };
  const run = setup(runHelper);
  assert.deepEqual(await run({ sender, senderFrame: {} }, 'status'), { ok: false, code: 'forbidden' });
  assert.deepEqual(await setup(runHelper, { platform: 'linux' })(event, 'status'), { ok: false, code: 'unavailable' });
  assert.deepEqual(await run(event, 'runAnything'), { ok: false, code: 'invalid' });
  assert.deepEqual(await run(event, 'switch', { id: '__backup__' }), { ok: false, code: 'invalid' });
  assert.equal(calls, 0);
});

test('one-click capture sends only host-owned inputs and returns allowlisted account metadata', async () => {
  const fresh = { ...accounts[0], id: 'fresh', label: 'a@example.test', plan: null };
  const run = setup(async (input) => {
    assert.deepEqual(input, {
      command: 'capture', storePath: 'private-store/accounts.json', oauthEmails: ['a@example.test']
    });
    return { ...success, token: 'ignored', accounts: [{ ...fresh, credential: 'ignored' }] };
  });
  const noOAuth = setup(() => assert.fail('must not start capture without a local OAuth account'), { oauthAccounts: () => [] });
  assert.deepEqual(await noOAuth(event, 'capture'), { ok: false, code: 'oauthRequired' });
  assert.deepEqual(await run(event, 'capture', {
    email: 'untrusted@example.test', label: 'untrusted', plan: 'ultra', ownershipConfirmed: false,
    storePath: 'untrusted', oauthEmails: ['unsafe'], approvedBlockers: blockers
  }), { ...success, accounts: [{ ...fresh, source: 'saved' }] });
});

test('switch confirmation is bound to the requesting frame and account, single use, and re-enters the helper with fresh OAuth links', async () => {
  const calls = [];
  let emails = ['a@example.test'];
  const run = setup(async (input) => {
    calls.push(input);
    return input.approvedBlockers ? success : { ok: false, code: 'blocked', blockers };
  }, { oauthAccounts: () => emails.map(accountEmail => ({ accountEmail })) });
  const blocked = await run(event, 'switch', { id: 'save-a', approvedBlockers: blockers });
  assert.equal(blocked.code, 'blocked');
  assert.deepEqual(blocked.blockers, [{ pid: 42, name: 'agy.exe' }]);
  assert.equal(calls[0].approvedBlockers, undefined);

  assert.deepEqual(await run(event, 'switch', { id: 'wrong', confirmationId: blocked.confirmationId }), { ok: false, code: 'processesChanged' });
  const fresh = await run(event, 'switch', { id: 'save-a' });
  emails = ['a@example.test', 'b@example.test'];
  assert.deepEqual(await run(event, 'switch', { id: 'save-a', confirmationId: fresh.confirmationId }),
    { ...success, accounts: [{ ...accounts[0], source: 'saved' }] });
  assert.deepEqual(calls.at(-1).approvedBlockers, blockers);
  assert.deepEqual(calls.at(-1).oauthEmails, emails);
  assert.deepEqual(await run(event, 'switch', { id: 'save-a', confirmationId: fresh.confirmationId }), { ok: false, code: 'processesChanged' });
});

test('overlapping operations cannot start another helper and native failures stay redacted', async () => {
  let complete;
  const run = setup(() => new Promise((resolve) => { complete = resolve; }));
  const pending = run(event, 'switch', { id: 'save-a' });
  assert.deepEqual(await run(event, 'remove', { id: 'save-a' }), { ok: false, code: 'busy' });
  complete({ ok: false, code: 'switchFailed', rolledBack: true, error: 'credential detail' });
  assert.deepEqual(await pending, { ok: false, code: 'switchFailed', rolledBack: true });
  const failing = setup(async () => { throw new Error('private details'); });
  assert.deepEqual(await failing(event, 'status'), { ok: false, code: 'unavailable' });
});

test('host AGY reads and interactive switches publish the same verified identity', async () => {
  const liveAccounts = [];
  const commands = [];
  let finishStatus;
  const run = setup(request => {
    commands.push(request.command);
    if (request.command === 'status') {
      assert.deepEqual(request.oauthEmails, []);
      return new Promise(resolve => { finishStatus = resolve; });
    }
    return { ...success, liveEmail: 'B@EXAMPLE.TEST' };
  }, {
    onLiveAccount: account => liveAccounts.push(account)
  });

  const reading = run.readLiveAccount();
  assert.equal(run.readLiveAccount(), reading);
  const switching = run(event, 'switch', { id: 'save-a' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(commands, ['status']);
  finishStatus(success);
  await reading;
  assert.equal((await switching).ok, true);
  assert.deepEqual(commands, ['status', 'switch']);
  assert.deepEqual(liveAccounts, ['a@example.test', 'b@example.test'].map(accountEmail => ({
    provider: 'antigravity', accountEmail, accountKey: accountKey(accountEmail)
  })));

  const signedOut = run.readLiveAccount();
  await new Promise(resolve => setImmediate(resolve));
  finishStatus({ ...success, liveEmail: null });
  await signedOut;
  assert.equal(liveAccounts.at(-1), null);
});

test('the Dock gets only linked switch targets and cannot manage saved sessions', async () => {
  const dockFrame = {};
  const dockSender = { mainFrame: dockFrame };
  const dockEvent = { sender: dockSender, senderFrame: dockFrame };
  const linked = { ...accounts[0], id: 'save-b', email: 'b@example.test', label: 'b@example.test' };
  const unlinked = { ...accounts[0], id: 'save-c', email: 'c@example.test', label: 'Unlinked' };
  const calls = [];
  const run = setup(async (request) => {
    calls.push(request.command);
    return { ...success, accounts: [...accounts, linked, unlinked] };
  }, {
    allowSender: (candidate, surface) => surface === 'dock' ? candidate === dockEvent : candidate === event,
    oauthAccounts: () => [
      { accountKey: 'key-a', accountEmail: 'A@EXAMPLE.TEST' },
      { accountKey: accountKey('b@example.test'), accountEmail: 'b@example.test' },
      { accountKey: accountKey('d@example.test'), accountEmail: 'd@example.test' }
    ],
    dockAccountLabel: () => 'Masked'

  });
  assert.deepEqual(await run(event, 'import'), { ok: false, code: 'invalid' });
  assert.deepEqual(await run(dockEvent, 'remove', { id: 'save-a' }, 'dock'), { ok: false, code: 'forbidden' });
  assert.deepEqual(await run(event, 'status', {}, 'dock'), { ok: false, code: 'forbidden' });
  assert.deepEqual(await run(dockEvent, 'status', {}, 'dock'), {
    ok: true,
    accounts: [
      { accountKey: 'key-a', accountKeyAliases: [accountKey('a@example.test')], accountDisplayName: 'Masked', id: 'save-a', source: 'saved', active: true },
      { accountKey: accountKey('b@example.test'), accountDisplayName: 'Masked', id: 'save-b', source: 'saved', active: false },
      { accountKey: accountKey('d@example.test'), accountDisplayName: 'Masked', id: null, active: false }
    ]
  });
  assert.deepEqual(calls, ['status']);
});

test('a dock status reply is discarded when the requesting detail has closed', async () => {
  let visible = true;
  let complete;
  const run = setup(() => new Promise(resolve => { complete = resolve; }), {
    allowSender: () => visible
  });
  const pending = run(event, 'status', {}, 'dock');
  visible = false;
  complete(success);
  assert.deepEqual(await pending, { ok: false, code: 'forbidden' });
});

test('the Dock retries with the approved processes even if its hover card closes', async () => {
  const calls = [];
  let visible = true;
  let approve = false;
  let linked = ['a@example.test'];
  const run = setup(async request => {
    calls.push(request);
    return request.approvedBlockers ? success : { ok: false, code: 'blocked', blockers };
  }, {
    allowSender: (candidate, surface, visibleOnly = true) =>
      candidate === event && surface === 'dock' && (visible || !visibleOnly),
    oauthAccounts: () => linked.map(accountEmail => ({ accountEmail })),
    confirmDockSwitch: (candidate, displayed) => {
      assert.equal(candidate, event);
      assert.deepEqual(displayed, [{ pid: 42, name: 'agy.exe' }]);
      if (approve) {
        visible = false;
        linked = ['a@example.test', 'b@example.test'];
      }
      return approve;
    }
  });

  assert.deepEqual(await run(event, 'switch', { id: 'save-a', confirmationId: 'spoofed' }, 'dock'),
    { ok: false, code: 'invalid' });
  assert.deepEqual(await run(event, 'switch', { id: 'save-a', approvedBlockers: blockers }, 'dock'),
    { ok: false, code: 'cancelled' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].approvedBlockers, undefined);

  approve = true;
  assert.deepEqual(await run(event, 'switch', { id: 'save-a' }, 'dock'), { ok: true, accounts: [] });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].approvedBlockers, blockers);
  assert.equal(calls[2].id, 'save-a');
  assert.deepEqual(calls[2].oauthEmails, linked);
});

test('the Dock cancels an approved retry if the originating window is gone', async () => {
  let available = true;
  const run = setup(async request => {
    assert.equal(request.approvedBlockers, undefined);
    return { ok: false, code: 'blocked', blockers };
  }, {
    allowSender: () => available,
    confirmDockSwitch: () => {
      available = false;
      return true;
    }
  });
  assert.deepEqual(await run(event, 'switch', { id: 'save-a' }, 'dock'), { ok: false, code: 'forbidden' });
});


test('the native warning lists each process and defaults to Cancel', () => {
  const options = dockSwitchPrompt((key, values) => translate('en', key, values), [
    { pid: 42, name: 'agy.exe' }, { pid: 43, name: 'Antigravity.exe' }
  ]);
  assert.equal(options.type, 'warning');
  assert.equal(options.buttons[options.defaultId], 'Cancel');
  assert.equal(options.buttons[options.cancelId], 'Cancel');
  assert.equal(options.buttons[1], 'End processes and switch');
  assert.match(options.detail, /agy\.exe \(PID 42\)/);
  assert.match(options.detail, /Antigravity\.exe \(PID 43\)/);
});

test('the Dock reports a changed process list without reusing approval', async () => {
  let prompts = 0;
  const runs = [];
  const run = setup(async request => {
    runs.push(request);
    return request.approvedBlockers
      ? { ok: false, code: 'processesChanged', blockers: [{ ...blockers[0], pid: 99 }] }
      : { ok: false, code: 'blocked', blockers };
  }, { confirmDockSwitch: () => { prompts++; return true; } });

  assert.deepEqual(await run(event, 'switch', { id: 'save-a' }, 'dock'), { ok: false, code: 'processesChanged' });
  assert.equal(prompts, 1);
  assert.equal(runs.length, 2);
  assert.deepEqual(runs[1].approvedBlockers, blockers);
});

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

test('merges Orca-only accounts with no OAuth linked, strips raw fields, and applies dock masking', async () => {
  const dockFrame = {};
  const dockSender = { mainFrame: dockFrame };
  const dockEvent = { sender: dockSender, senderFrame: dockFrame };
  const run = setup(async () => ({ ok: true, accounts: [], liveEmail: 'stale@example.test' }), {
    allowSender: (candidate, surface) => surface === 'dock' ? candidate === dockEvent : candidate === event,
    oauthAccounts: () => [],
    readOrcaAccounts: async () => orcaSnapshot({ activeAccountId: ORCA_UUID_B, currentEmail: 'b@example.test' }),
    dockAccountLabel: account => `masked:${account.accountEmail.slice(0, 1)}`
  });

  const settingsStatus = await run(event, 'status');
  assert.equal(settingsStatus.ok, true);
  assert.equal(settingsStatus.liveEmail, 'b@example.test');
  assert.deepEqual(settingsStatus.accounts.map(a => ({ id: a.id, email: a.email, source: a.source })), [
    { id: ORCA_ID_A, email: 'a@example.test', source: 'orca' },
    { id: ORCA_ID_B, email: 'b@example.test', source: 'orca' }
  ]);
  const serialized = JSON.stringify(settingsStatus);
  assert.doesNotMatch(serialized, /sub-secret|authMethod|createdAt|updatedAt|expiresIn|restoresSelectionAtLaunch/);

  const dockStatus = await run(dockEvent, 'status', {}, 'dock');
  assert.deepEqual(dockStatus, {
    ok: true,
    accounts: [
      { accountKey: accountKey('a@example.test'), accountDisplayName: 'masked:a', id: ORCA_ID_A, source: 'orca', active: false },
      { accountKey: accountKey('b@example.test'), accountDisplayName: 'masked:b', id: ORCA_ID_B, source: 'orca', active: true }
    ]
  });
});

test('prefers Orca when both Orca and saved sessions know an email', async () => {
  const selected = [];
  let activeId = ORCA_UUID_A;
  let activeEmail = 'a@example.test';
  const helperCalls = [];
  const bypassFlags = [];
  const run = setup(async request => {
    helperCalls.push(request);
    if (request.command === 'stopBlockers') return { ok: true, blockers: [] };
    return { ok: true, accounts, liveEmail: 'a@example.test' };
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
    }
  });

  const status = await run(event, 'status');
  assert.equal(status.accounts.length, 2);
  assert.equal(status.accounts[0].id, ORCA_ID_A);
  assert.equal(status.accounts[0].source, 'orca');

  const switched = await run(event, 'switch', { id: ORCA_ID_B });
  assert.equal(switched.ok, true);
  assert.equal(switched.liveEmail, 'b@example.test');
  assert.deepEqual(selected, [ORCA_UUID_B]);
  assert.equal(helperCalls.some(call => call.command === 'switch'), false);
  assert.equal(helperCalls.some(call => call.command === 'stopBlockers'), true);
  assert.equal(bypassFlags.includes(true), true);
});

test('falls back to saved sessions and helper liveEmail when Orca is unavailable', async () => {
  const liveAccounts = [];
  const run = setup(async () => success, {
    readOrcaAccounts: async () => null,
    onLiveAccount: account => liveAccounts.push(account)
  });

  const status = await run(event, 'status');
  assert.equal(status.ok, true);
  assert.equal(status.liveEmail, 'a@example.test');
  assert.equal(status.accounts.length, 1);
  assert.equal(status.accounts[0].id, 'save-a');
  assert.equal(status.accounts[0].source, 'saved');
  assert.equal(liveAccounts.at(-1)?.accountEmail, 'a@example.test');
});

test('Orca switch requires consent for blockers, rejects changed blockers, and cancels without calling Orca', async () => {
  const selected = [];
  const guardCalls = [];
  let scanFails = false;
  let blockersChanged = false;
  const run = setup(async request => {
    if (request.command === 'stopBlockers') {
      guardCalls.push(request);
      if (scanFails) return { ok: false, code: 'processScanFailed' };
      if (!request.approvedBlockers) return { ok: false, code: 'blocked', blockers };
      if (blockersChanged) return { ok: false, code: 'processesChanged', blockers: [{ ...blockers[0], pid: 99 }] };
      return { ok: true, blockers: [] };
    }
    return { ok: true, accounts: [], liveEmail: 'a@example.test' };
  }, {
    readOrcaAccounts: async () => orcaSnapshot({ activeAccountId: ORCA_UUID_A, currentEmail: 'a@example.test' }),
    selectOrcaAccount: async uuid => { selected.push(uuid); return { ok: true }; },
    confirmDockSwitch: () => false
  });

  // Dock cancel means no Orca call.
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }, 'dock'), { ok: false, code: 'cancelled' });
  assert.deepEqual(selected, []);

  // Settings receives confirmationId, stale/changed blockers rejected without calling Orca.
  const blocked = await run(event, 'switch', { id: ORCA_ID_B });
  assert.equal(blocked.code, 'blocked');
  assert.ok(blocked.confirmationId);
  assert.deepEqual(blocked.blockers, [{ pid: 42, name: 'agy.exe' }]);
  assert.deepEqual(selected, []);

  blockersChanged = true;
  const changed = await run(event, 'switch', { id: ORCA_ID_B, confirmationId: blocked.confirmationId });
  assert.equal(changed.code, 'processesChanged');
  assert.deepEqual(selected, []);

  // Scan failure fails closed.
  blockersChanged = false;
  scanFails = true;
  const failed = await run(event, 'switch', { id: ORCA_ID_B });
  assert.deepEqual(failed, { ok: false, code: 'processScanFailed' });
  assert.deepEqual(selected, []);
});

test('rejects malformed ids, non-UUID Orca ids, and stale frames for Orca switches', async () => {
  let orcaCalls = 0;
  let senderAllowed = true;
  const run = setup(async request => {
    if (request.command === 'stopBlockers') return { ok: true, blockers: [] };
    return { ok: true, accounts: [], liveEmail: null };
  }, {
    allowSender: candidate => senderAllowed && candidate === event,
    readOrcaAccounts: async () => orcaSnapshot({
      extraAccounts: [{ id: 'not-a-uuid', email: 'bad@example.test' }]
    }),
    selectOrcaAccount: async () => { orcaCalls++; return { ok: true }; }
  });

  assert.deepEqual(await run(event, 'switch', { id: 'orca-not-a-uuid' }), { ok: false, code: 'invalid' });
  assert.deepEqual(await run(event, 'switch', { id: 'orca-../etc' }), { ok: false, code: 'invalid' });
  const status = await run(event, 'status');
  assert.equal(status.accounts.some(a => a.email === 'bad@example.test'), false);

  senderAllowed = false;
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }), { ok: false, code: 'forbidden' });
  assert.equal(orcaCalls, 0);
});

test('Orca CLI error does not fall back, timeout re-reads first, and verification mismatch fails', async () => {
  let activeId = ORCA_UUID_A;
  let activeEmail = 'a@example.test';
  let cleared = 0;
  const helperCommands = [];
  let mode = 'error';

  const run = setup(async request => {
    helperCommands.push(request.command);
    if (request.command === 'stopBlockers') return { ok: true, blockers: [] };
    return success;
  }, {
    readOrcaAccounts: async () => orcaSnapshot({ activeAccountId: activeId, currentEmail: activeEmail }),
    clearOrcaCache: () => { cleared++; },
    selectOrcaAccount: async uuid => {
      if (mode === 'error') return { ok: false, code: 'orcaUnavailable', timedOut: false };
      if (mode === 'timeout-applied') {
        activeId = uuid;
        activeEmail = 'b@example.test';
        return { ok: false, code: 'orcaTimeout', timedOut: true };
      }
      if (mode === 'timeout-not-applied') {
        return { ok: false, code: 'orcaTimeout', timedOut: true };
      }
      if (mode === 'mismatch') {
        return { ok: true };
      }
      return { ok: true };
    }
  });

  // Non-timeout error does not fall back to saved-session switch.
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }), { ok: false, code: 'orcaUnavailable' });
  assert.equal(helperCommands.includes('switch'), false);

  // Timeout where Orca actually applied the switch succeeds after re-read.
  mode = 'timeout-applied';
  const applied = await run(event, 'switch', { id: ORCA_ID_B });
  assert.equal(applied.ok, true);
  assert.equal(applied.liveEmail, 'b@example.test');
  assert.ok(cleared >= 1);

  // Timeout where Orca did not apply the switch reports orcaTimeout.
  mode = 'timeout-not-applied';
  activeId = ORCA_UUID_A;
  activeEmail = 'a@example.test';
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }), { ok: false, code: 'orcaTimeout' });

  // Post-switch verification mismatch reports orcaVerifyFailed.
  mode = 'mismatch';
  assert.deepEqual(await run(event, 'switch', { id: ORCA_ID_B }), { ok: false, code: 'orcaVerifyFailed' });
});

test('readLiveAccount uses cached Orca active account and clears active marker on failure', async () => {
  const bypassFlags = [];
  const liveAccounts = [];
  let orcaResult = orcaSnapshot({ activeAccountId: ORCA_UUID_B, currentEmail: 'b@example.test' });
  let helperShouldFail = false;

  const run = setup(async () => {
    if (helperShouldFail) throw new Error('helper down');
    return { ok: true, accounts: [], liveEmail: 'stale-helper@example.test' };
  }, {
    readOrcaAccounts: async ({ bypassCache } = {}) => {
      bypassFlags.push(Boolean(bypassCache));
      return orcaResult;
    },
    onLiveAccount: account => liveAccounts.push(account)
  });

  await run.readLiveAccount();
  assert.deepEqual(bypassFlags, [false]);
  assert.equal(liveAccounts.at(-1)?.accountEmail, 'b@example.test');

  orcaResult = orcaSnapshot({ activeAccountId: null, currentEmail: null });
  await run.readLiveAccount();
  assert.equal(liveAccounts.at(-1), null);

  helperShouldFail = true;
  orcaResult = null;
  await run.readLiveAccount();
  assert.equal(liveAccounts.at(-1), null);
});
