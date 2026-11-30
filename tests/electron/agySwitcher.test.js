'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAgySwitcher } = require('../../src/electron/providers/antigravity/agySwitcher');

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
    oauthEmails: () => ['a@example.test'], runHelper, ...extra
  });
}

test('only the trusted Windows settings renderer can invoke native commands', async () => {
  let calls = 0;
  const runHelper = async () => { calls++; return success; };
  const run = setup(runHelper);
  assert.deepEqual(await run({ sender, senderFrame: {} }, 'status'), { ok: false, code: 'forbidden' });
  assert.deepEqual(await setup(runHelper, { platform: 'linux' })(event, 'status'), { ok: false, code: 'unavailable' });
  assert.deepEqual(await run(event, 'runAnything'), { ok: false, code: 'invalid' });
  assert.deepEqual(await run(event, 'switch', { id: '__backup__' }), { ok: false, code: 'invalid' });
  assert.equal(calls, 0);
});

test('native helper receives only host-owned inputs and returns allowlisted account metadata', async () => {
  const run = setup(async (input) => {
    assert.deepEqual(input, {
      command: 'capture', email: 'a@example.test', label: 'Account A', plan: 'pro', ownershipConfirmed: true,
      storePath: 'private-store/accounts.json', oauthEmails: ['a@example.test']
    });
    return { ...success, token: 'ignored', accounts: [{ ...accounts[0], credential: 'ignored' }] };
  });
  assert.deepEqual(await run(event, 'capture', { email: 'unlinked@example.test', label: 'x', plan: 'pro', ownershipConfirmed: true }),
    { ok: false, code: 'oauthRequired' });
  assert.deepEqual(await run(event, 'capture', {
    email: ' A@example.test ', label: ' Account A ', plan: 'pro', ownershipConfirmed: true,
    storePath: 'untrusted', oauthEmails: ['unsafe'], approvedBlockers: blockers
  }), success);
});

test('switch confirmation is bound to the requesting frame and account, single use, and re-enters the helper with fresh OAuth links', async () => {
  const calls = [];
  let emails = ['a@example.test'];
  const run = setup(async (input) => {
    calls.push(input);
    return input.approvedBlockers ? success : { ok: false, code: 'blocked', blockers };
  }, { oauthEmails: () => emails });
  const blocked = await run(event, 'switch', { id: 'save-a', approvedBlockers: blockers });
  assert.equal(blocked.code, 'blocked');
  assert.deepEqual(blocked.blockers, [{ pid: 42, name: 'agy.exe' }]);
  assert.equal(calls[0].approvedBlockers, undefined);

  assert.deepEqual(await run(event, 'switch', { id: 'wrong', confirmationId: blocked.confirmationId }), { ok: false, code: 'processesChanged' });
  const fresh = await run(event, 'switch', { id: 'save-a' });
  emails = ['a@example.test', 'b@example.test'];
  assert.deepEqual(await run(event, 'switch', { id: 'save-a', confirmationId: fresh.confirmationId }), success);
  assert.deepEqual(calls.at(-1).approvedBlockers, blockers);
  assert.deepEqual(calls.at(-1).oauthEmails, emails);
  assert.deepEqual(await run(event, 'switch', { id: 'save-a', confirmationId: fresh.confirmationId }), { ok: false, code: 'processesChanged' });
});

test('overlapping operations cannot start another helper and native failures stay redacted', async () => {
  let complete;
  const run = setup(() => new Promise((resolve) => { complete = resolve; }));
  const pending = run(event, 'switch', { id: 'save-a' });
  assert.deepEqual(await run(event, 'import'), { ok: false, code: 'busy' });
  complete({ ok: false, code: 'switchFailed', rolledBack: true, error: 'credential detail' });
  assert.deepEqual(await pending, { ok: false, code: 'switchFailed', rolledBack: true });
  const failing = setup(async () => { throw new Error('private details'); });
  assert.deepEqual(await failing(event, 'status'), { ok: false, code: 'unavailable' });
});
