'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { codexAccountKey } = require('../../src/shared/providers/codex/auth');
const { selectOrcaAccount } = require('../../src/shared/orcaAccounts');
const { syncCodexSelectionToOrca } = require('../../src/electron/providers/codex/orcaSync');
const { createOrcaActiveAccountsOwner } = require('../../src/electron/providers/orcaActiveAccounts');

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

function codexSnapshot(accounts, hostId = UUID_1) {
  return {
    codex: {
      accounts,
      activeAccountId: hostId,
      activeAccountIdsByRuntime: { host: hostId, wsl: UUID_1 }
    }
  };
}

test('shared selectOrcaAccount rejects system for antigravity and accepts it for codex', async () => {
  const argsSeen = [];
  const fakeExec = (cliPath, args, _opts, cb) => {
    argsSeen.push([cliPath, ...args]);
    cb(null, JSON.stringify({ ok: true }));
  };

  assert.deepEqual(
    await selectOrcaAccount({ agent: 'antigravity', account: 'system', orcaCliPath: 'orca.exe', execFile: fakeExec }),
    { ok: false, code: 'invalid', timedOut: false }
  );
  assert.equal(argsSeen.length, 0);

  assert.deepEqual(
    await selectOrcaAccount({ agent: 'codex', account: 'system', orcaCliPath: 'orca.exe', execFile: fakeExec }),
    { ok: true }
  );
  assert.deepEqual(argsSeen[0], ['orca.exe', 'account', 'select', '--agent', 'codex', '--account', 'system', '--json']);

  assert.deepEqual(
    await selectOrcaAccount({ agent: 'codex', account: UUID_2, orcaCliPath: 'orca.exe', execFile: fakeExec }),
    { ok: true }
  );
  assert.deepEqual(argsSeen[1], ['orca.exe', 'account', 'select', '--agent', 'codex', '--account', UUID_2, '--json']);
});

test('selects matching Orca UUID by email+workspace, system when unmatched, and nothing when ambiguous', async () => {
  const selected = [];
  let hostId = UUID_1;
  const twoWorkspaces = [
    { id: UUID_1, email: 'shared@example.test', providerAccountId: 'ws-one', workspaceAccountId: 'ws-one' },
    { id: UUID_2, email: 'shared@example.test', providerAccountId: 'ws-two', workspaceAccountId: 'ws-two' }
  ];
  const deps = {
    isEnabled: () => true,
    isInstalled: () => true,
    readSnapshot: async () => codexSnapshot(twoWorkspaces, hostId),
    clearCache: () => {},
    selectAccount: async ({ agent, account }) => {
      assert.equal(agent, 'codex');
      selected.push(account);
      hostId = account === 'system' ? null : account;
      return { ok: true };
    }
  };

  // Same email, second workspace selects UUID_2.
  const matched = await syncCodexSelectionToOrca(
    { email: 'shared@example.test', accountKey: codexAccountKey('shared@example.test', 'ws-two'), providerAccountId: 'ws-two' },
    deps
  );
  assert.deepEqual(matched, { status: 'ok', selector: UUID_2 });
  assert.deepEqual(selected, [UUID_2]);

  // No match selects 'system'.
  const unmatched = await syncCodexSelectionToOrca(
    { email: 'other@example.test', accountKey: codexAccountKey('other@example.test', 'ws-other'), providerAccountId: 'ws-other' },
    deps
  );
  assert.deepEqual(unmatched, { status: 'ok', selector: 'system' });
  assert.deepEqual(selected, [UUID_2, 'system']);

  // Ambiguous (two Orca accounts with same email+workspace) selects nothing.
  const ambiguous = await syncCodexSelectionToOrca(
    { email: 'shared@example.test', accountKey: codexAccountKey('shared@example.test', 'ws-one'), providerAccountId: 'ws-one' },
    {
      ...deps,
      readSnapshot: async () => codexSnapshot([
        { id: UUID_1, email: 'shared@example.test', providerAccountId: 'ws-one' },
        { id: UUID_3, email: 'shared@example.test', providerAccountId: 'ws-one' }
      ], hostId)
    }
  );
  assert.deepEqual(ambiguous, { status: 'partial', code: 'orcaAmbiguous' });
  assert.equal(selected.length, 2);
});

test('skips silently when sync is disabled or Orca is not installed', async () => {
  let calls = 0;
  const base = {
    readSnapshot: async () => { calls++; return null; },
    selectAccount: async () => { calls++; return { ok: true }; },
    clearCache: () => { calls++; }
  };
  assert.deepEqual(
    await syncCodexSelectionToOrca({ email: 'a@example.test' }, { ...base, isEnabled: () => false, isInstalled: () => true }),
    { status: 'skipped', reason: 'disabled' }
  );
  assert.deepEqual(
    await syncCodexSelectionToOrca({ email: 'a@example.test' }, { ...base, isEnabled: () => true, isInstalled: () => false }),
    { status: 'skipped', reason: 'notInstalled' }
  );
  assert.equal(calls, 0);
});

test('returns partial without rollback on Orca unavailable, select failure, timeout, and unconfirmed re-read', async () => {
  const accounts = [{ id: UUID_2, email: 'b@example.test', providerAccountId: 'ws-b' }];
  const target = { email: 'b@example.test', accountKey: codexAccountKey('b@example.test', 'ws-b'), providerAccountId: 'ws-b' };

  // Orca not running.
  assert.deepEqual(
    await syncCodexSelectionToOrca(target, {
      isEnabled: () => true, isInstalled: () => true, readSnapshot: async () => null,
      clearCache: () => {}, selectAccount: async () => ({ ok: true })
    }),
    { status: 'partial', code: 'orcaUnavailable' }
  );

  // Select failed.
  let cleared = 0;
  assert.deepEqual(
    await syncCodexSelectionToOrca(target, {
      isEnabled: () => true, isInstalled: () => true,
      readSnapshot: async () => codexSnapshot(accounts, UUID_1),
      clearCache: () => { cleared++; },
      selectAccount: async () => ({ ok: false, code: 'orcaSwitchFailed', timedOut: false })
    }),
    { status: 'partial', code: 'orcaSwitchFailed' }
  );
  assert.equal(cleared, 1);

  // Timeout unconfirmed.
  assert.deepEqual(
    await syncCodexSelectionToOrca(target, {
      isEnabled: () => true, isInstalled: () => true,
      readSnapshot: async () => codexSnapshot(accounts, UUID_1),
      clearCache: () => {},
      selectAccount: async () => ({ ok: false, code: 'orcaTimeout', timedOut: true })
    }),
    { status: 'partial', code: 'orcaTimeout' }
  );

  // Timeout where re-read confirms switch succeeded.
  let hostId = UUID_1;
  assert.deepEqual(
    await syncCodexSelectionToOrca(target, {
      isEnabled: () => true, isInstalled: () => true,
      readSnapshot: async () => codexSnapshot(accounts, hostId),
      clearCache: () => {},
      selectAccount: async () => { hostId = UUID_2; return { ok: false, code: 'orcaTimeout', timedOut: true }; }
    }),
    { status: 'ok', selector: UUID_2 }
  );

  // Re-read does not confirm switch.
  assert.deepEqual(
    await syncCodexSelectionToOrca(target, {
      isEnabled: () => true, isInstalled: () => true,
      readSnapshot: async () => codexSnapshot(accounts, UUID_1),
      clearCache: () => {},
      selectAccount: async () => ({ ok: true })
    }),
    { status: 'partial', code: 'orcaVerifyFailed' }
  );
});

test('stale poll started before applySnapshot cannot overwrite the marker', async () => {
  let resolveStalePoll;
  const owner = createOrcaActiveAccountsOwner({
    isEnabled: () => true,
    isInstalled: () => true,
    readSnapshot: () => new Promise(resolve => { resolveStalePoll = resolve; })
  });

  const stalePoll = owner.refresh();
  owner.applySnapshot(codexSnapshot(
    [{ id: UUID_2, email: 'b@example.test', providerAccountId: 'ws-b' }],
    UUID_2
  ));
  assert.equal(owner.getKeys().codex, codexAccountKey('b@example.test', 'ws-b'));

  // Now the older poll resolves with UUID_1 — must be ignored!
  resolveStalePoll(codexSnapshot(
    [{ id: UUID_1, email: 'a@example.test', providerAccountId: 'ws-a' }],
    UUID_1
  ));
  await stalePoll;
  assert.equal(owner.getKeys().codex, codexAccountKey('b@example.test', 'ws-b'));
});

test('readOrcaAccountSnapshot does not poison cache when cleared during an in-flight read', async () => {
  const { readOrcaAccountSnapshot } = require('../../src/shared/orcaAccounts');
  const cache = new Map();
  let call = 0;
  let finishFirst;
  const execFile = (_cli, _args, _opts, cb) => {
    call++;
    if (call === 1) {
      finishFirst = () => cb(null, JSON.stringify({ ok: true, result: { codex: { activeAccountId: 'stale' } } }));
      return;
    }
    cb(null, JSON.stringify({ ok: true, result: { codex: { activeAccountId: 'fresh' } } }));
  };
  const firstPromise = readOrcaAccountSnapshot({ orcaCliPath: 'orca.exe', orcaSnapshotCache: cache, execFile });
  cache.clear();
  finishFirst();
  await firstPromise;
  const second = await readOrcaAccountSnapshot({ orcaCliPath: 'orca.exe', orcaSnapshotCache: cache, execFile });
  assert.equal(second.codex.activeAccountId, 'fresh');
  assert.equal(call, 2);
});

test('skips WSL-runtime Orca Codex entries so they neither cause ambiguity nor get selected', async () => {
  const { switchOrcaOnlyCodexAccount } = require('../../src/electron/providers/codex/orcaSync');
  let hostId = UUID_2;
  const mixed = [
    { id: UUID_1, email: 'same@example.test', providerAccountId: 'ws-same', managedHomeRuntime: 'host' },
    { id: UUID_3, email: 'same@example.test', providerAccountId: 'ws-same', managedHomeRuntime: 'wsl' }
  ];
  const selected = [];
  const deps = {
    isEnabled: () => true,
    isInstalled: () => true,
    readSnapshot: async () => codexSnapshot(mixed, hostId),
    clearCache: () => {},
    selectAccount: async ({ account }) => {
      selected.push(account);
      hostId = account;
      return { ok: true };
    }
  };
  const target = { email: 'same@example.test', accountKey: codexAccountKey('same@example.test', 'ws-same'), providerAccountId: 'ws-same' };
  const syncRes = await syncCodexSelectionToOrca(target, deps);
  assert.deepEqual(syncRes, { status: 'ok', selector: UUID_1 });
  assert.deepEqual(selected, [UUID_1]);

  hostId = UUID_2;
  const onlyRes = await switchOrcaOnlyCodexAccount(target.accountKey, deps);
  assert.equal(onlyRes.ok, true);
  assert.deepEqual(selected, [UUID_1, UUID_1]);
});
