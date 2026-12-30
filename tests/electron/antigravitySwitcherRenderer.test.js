'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDocument } = require('./accountOwnerDom.fixture.cjs');
const { create } = require('../../src/electron/renderer/limits/agySwitcher');
const { translate } = require('../../src/electron/renderer/i18n');

const alpha = { id: 'alpha', email: 'alpha@example.test', label: 'Alpha', plan: 'pro' };
const beta = { id: 'beta', email: 'beta@example.test', label: 'Beta', plan: 'ultra' };
const oauth = email => ({ accountEmail: email });
const ok = (accounts, liveEmail) => ({ ok: true, accounts, liveEmail });
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness(run, { visible = false, masked = false, accounts = [alpha, beta].map(account => oauth(account.email)) } = {}) {
  const document = createDocument();
  const createElement = document.createElement;
  document.createElement = tag => {
    const element = createElement(tag);
    if (tag === 'dialog') {
      element.showModal = () => { element.open = true; };
      element.close = () => { element.open = false; };
    }
    return element;
  };
  const container = document.createElement('div');
  document.root.append(container);
  const calls = [];
  const switcher = create({
    document, container,
    t: (key, params) => translate('en', key, params),
    getLocale: () => 'en',
    getSettings: () => ({ antigravityManagedAccounts: accounts, maskLimitAccountEmails: masked }),
    isVisible: () => visible,
    run: async (command, input = {}) => { calls.push([command, input]); return run(command, input); },
    onChange() {}
  });
  const action = (key, id) => [...container.walk()].find(node => node.dataset.agyAction === key && (id === undefined || node.dataset.agyId === id));
  const dialog = () => [...container.walk()].find(node => node.tagName === 'dialog');
  const field = name => [...dialog().walk()].find(node => node.name === name);
  const submit = () => [...dialog().walk()].find(node => node.tagName === 'form').listeners.submit({ preventDefault() {} });
  return { document, container, switcher, calls, action, dialog, field, submit,
    async show(value = true) { visible = value; switcher.sync(); await flush(); } };
}

async function capture(h) {
  assert.equal(h.action('capture').disabled, false);
  const result = h.action('capture').click();
  assert.deepEqual(h.calls.at(-1), ['capture', {}]);
  assert.equal(Boolean(h.dialog().open), false);
  await result;
}

test('saves the live native session in one click even when the active account changed', async () => {
  let active = alpha;
  const snapshots = [];
  const h = harness(async (command, input) => {
    if (command === 'capture') {
      assert.deepEqual(input, {});
      if (snapshots.some(account => account.id === active.id)) return { ok: false, code: 'duplicate' };
      snapshots.push({ ...active, label: active.email, plan: null });
    } else {
      assert.equal(command, 'status');
    }
    return ok([...snapshots], active.email);
  }, { masked: true });
  await h.show(false);
  assert.equal(h.calls.length, 0);
  await h.show();
  assert.equal(Boolean(h.action('import')), false);
  assert.match(h.container.textContent, /Save the active AGY session/);
  assert.equal(h.switcher.inlineAction(oauth(alpha.email), 'Alpha').current, true);
  assert.equal(h.switcher.inlineAction(oauth(beta.email), 'Beta').disabled, true);
  assert.equal(h.switcher.inlineAction({ ...oauth(beta.email), source: 'remote' }, 'Beta'), null);
  await capture(h);
  assert.match(h.container.textContent, /AGY session saved/);
  assert.doesNotMatch(h.container.textContent, /Google AI Pro|Google AI Ultra/);
  active = beta;
  // Model a native sign-in without reloading the open settings panel.
  assert.equal(h.switcher.inlineAction(oauth(alpha.email), 'Alpha').current, true);
  await capture(h);
  assert.deepEqual(snapshots.map(account => account.email), [alpha.email, beta.email]);
  assert.equal(h.switcher.inlineAction(oauth(alpha.email.toUpperCase()), 'Alpha').disabled, undefined);
  assert.equal(h.switcher.inlineAction(oauth(beta.email), 'Beta').current, true);
  assert.deepEqual(h.calls.map(([command]) => command), ['status', 'capture', 'capture']);
  assert.doesNotMatch(h.container.textContent, /alpha@example\.test|beta@example\.test/);
  active = alpha;
  await capture(h);
  assert.match(h.container.textContent, /already saved/);
  assert.equal(h.switcher.inlineAction(oauth(alpha.email), 'Alpha').current, true);
  assert.equal(snapshots.length, 2);
  h.action('rename', alpha.id).click();
  assert.notEqual(h.field('label').value, alpha.email);
  h.action('cancel').click();
  await h.show(false);
  await h.show();
  assert.equal(h.calls.at(-1)[0], 'status');
});

test('the native capture result decides whether the active email matches a connected OAuth account', async () => {
  const h = harness(async command => {
    if (command === 'capture') return { ok: false, code: 'oauthRequired' };
    assert.equal(command, 'status');
    return ok([alpha], beta.email);
  }, { accounts: [oauth(alpha.email)] });
  await h.show();
  await capture(h);
  assert.match(h.container.textContent, /Add the matching Google OAuth account/);
  assert.equal(h.action('rename', alpha.id).disabled, false);
  const noOAuth = harness(async () => ok([], beta.email), { accounts: [] });
  await noOAuth.show();
  assert.equal(noOAuth.action('capture').disabled, true);
});
test('switch waits for explicit process confirmation and updates the active row', async () => {
  const h = harness(async (command, input) => {
    if (command === 'status') return ok([alpha, beta], alpha.email);
    if (!input.confirmationId) return { ok: false, code: 'blocked', confirmationId: 'confirm-beta', blockers: [{ pid: 123, name: 'agy.exe' }] };
    return ok([alpha, beta], beta.email);
  });
  await h.show();
  await h.switcher.inlineAction(oauth(beta.email), 'Beta').run();
  assert.deepEqual(h.calls.at(-1), ['switch', { id: beta.id }]);
  assert.match(h.container.textContent, /agy\.exe/);
  assert.equal(h.document.activeElement, h.action('cancel'));
  h.action('cancel').click();
  assert.equal(h.calls.length, 2);
  await h.switcher.inlineAction(oauth(beta.email), 'Beta').run();
  await h.action('confirm').click();
  assert.deepEqual(h.calls.at(-1), ['switch', { id: beta.id, confirmationId: 'confirm-beta' }]);
  assert.equal(h.switcher.inlineAction(oauth(beta.email), 'Beta').current, true);
});

test('reconciles active state after failed switch and keeps an OAuth-unlinked snapshot editable', async () => {
  let attempted = false;
  const h = harness(async command => {
    if (command === 'status') return ok([alpha, beta], attempted ? '' : beta.email);
    attempted = true;
    return { ok: false, code: 'switchFailed', rolledBack: false };
  }, { accounts: [oauth(alpha.email)] });
  await h.show();
  assert.equal(h.action('rename', beta.id).disabled, false);
  assert.match(h.container.textContent, /Connect Google OAuth to switch/);
  await h.switcher.inlineAction(oauth(alpha.email), 'Alpha').run();
  assert.deepEqual(h.calls.map(([command]) => command), ['status', 'switch', 'status']);
  assert.match(h.container.textContent, /previous AGY session could not be restored/);
});
test('saves the current owned session and manages snapshot label, quota and removal', async t => {
  let sessions = [];
  const h = harness(async (command, input) => {
    if (command === 'capture') {
      assert.deepEqual(input, {});
      sessions = [{ ...alpha, label: alpha.email, plan: null }];
    }
    if (command === 'rename') sessions = sessions.map(account => ({ ...account, label: input.label }));
    if (command === 'setQuota') sessions = sessions.map(account => ({
      ...account, resetAt: input.resetText ? new Date(Date.now() + 7_200_000).toISOString() : null
    }));
    if (command === 'remove') sessions = [];
    return ok(sessions, alpha.email);
  });
  t.after(() => h.show(false));
  const dialog = () => [...h.container.walk()].find(node => node.tagName === 'dialog');
  const field = name => [...dialog().walk()].find(node => node.name === name);
  const submit = () => [...dialog().walk()].find(node => node.tagName === 'form').listeners.submit({ preventDefault() {} });

  await h.show();
  await capture(h);
  assert.match(h.container.textContent, /alpha@example\.test/);
  h.action('rename', alpha.id).click();
  field('label').value = 'Personal';
  await submit();
  assert.match(h.container.textContent, /Personal/);
  h.action('quota', alpha.id).click();
  field('reset').value = '2h';
  await submit();
  assert.match(h.container.textContent, /Out of quota until/);
  await h.action('clearQuota', alpha.id).click();
  assert.match(h.container.textContent, /Ready/);
  h.action('remove', alpha.id).click();
  assert.equal(h.document.activeElement, h.action('cancel'));
  assert.equal(sessions.length, 1);
  await h.action('confirm').click();
  assert.equal(sessions.length, 0);
  assert.equal(h.switcher.inlineAction(oauth(alpha.email), 'Alpha').current, true);
  await h.show(false);
});

test('Orca accounts work with no OAuth linked and hide saved-session actions', async () => {
  const orcaA = { id: 'orca-11111111-1111-4111-8111-111111111111', email: 'a@example.test', label: 'a@example.test', source: 'orca', plan: null, resetAt: null, lastUsedAt: null };
  const orcaB = { id: 'orca-22222222-2222-4222-8222-222222222222', email: 'b@example.test', label: 'b@example.test', source: 'orca', plan: null, resetAt: null, lastUsedAt: null };
  let activeEmail = orcaA.email;
  const h = harness(async (command, input) => {
    if (command === 'status') return ok([orcaA, orcaB], activeEmail);
    if (command === 'switch') {
      if (!input.confirmationId) {
        return { ok: false, code: 'blocked', confirmationId: 'confirm-orca', blockers: [{ pid: 777, name: 'agy.exe' }] };
      }
      activeEmail = orcaB.email;
      return ok([orcaA, orcaB], activeEmail);
    }
    throw new Error('unexpected command ' + command);
  }, { accounts: [] });

  await h.show();
  assert.equal(Boolean(h.action('rename', orcaA.id)), false);
  assert.equal(Boolean(h.action('quota', orcaA.id)), false);
  assert.equal(Boolean(h.action('remove', orcaA.id)), false);
  assert.equal(Boolean(h.action('switch', orcaA.id)), false);
  assert.equal(h.action('switch', orcaB.id).disabled, false);
  assert.doesNotMatch(h.container.textContent, /Add the matching Google OAuth account/);
  assert.equal(h.switcher.inlineAction({ accountEmail: orcaB.email, source: 'orca' }, 'Orca B').disabled, undefined);

  h.action('switch', orcaB.id).click();
  await flush();
  assert.match(h.container.textContent, /agy\.exe/);
  await h.action('confirm').click();
  assert.deepEqual(h.calls.at(-1), ['switch', { id: orcaB.id, confirmationId: 'confirm-orca' }]);
  assert.equal(h.switcher.inlineAction({ accountEmail: orcaB.email, source: 'orca' }, 'Orca B').current, true);
});

test('shows user-facing error when Orca is unavailable', async () => {
  const orcaB = { id: 'orca-22222222-2222-4222-8222-222222222222', email: 'b@example.test', label: 'b@example.test', source: 'orca', plan: null, resetAt: null, lastUsedAt: null };
  const h = harness(async command => {
    if (command === 'status') return ok([orcaB], '');
    return { ok: false, code: 'orcaUnavailable' };
  }, { accounts: [] });

  await h.show();
  await h.action('switch', orcaB.id).click();
  assert.match(h.container.textContent, /Orca is not running/);
});