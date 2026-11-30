'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDocument } = require('./accountOwnerDom.fixture.cjs');
const { create } = require('../../src/electron/renderer/limits/agySwitcher');
const { translate } = require('../../src/electron/renderer/i18n');

const alpha = { id: 'alpha', email: 'alpha@example.test', label: 'Alpha', plan: 'pro' };
const beta = { id: 'beta', email: 'beta@example.test', label: 'Beta', plan: 'ultra' };
const oauth = email => ({ accountEmail: email });
const ok = (accounts, liveEmail, extras = {}) => ({ ok: true, accounts, liveEmail, ...extras });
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
  return { document, container, switcher, calls, action,
    async show(value = true) { visible = value; switcher.sync(); await flush(); } };
}

test('imports only on request, refreshes on reopen, and enables switching on newly saved OAuth accounts', async () => {
  let imported = false;
  const h = harness(async command => {
    if (command === 'import') {
      imported = true;
      return ok([alpha, beta], alpha.email, { importSummary: { imported: 2, existing: 0, skipped: 1 } });
    }
    assert.equal(command, 'status');
    return ok(imported ? [alpha, beta] : [], alpha.email);
  }, { masked: true });
  await h.show(false);
  assert.equal(h.calls.length, 0);
  await h.show();
  assert.equal(h.switcher.inlineAction(oauth(alpha.email), 'Alpha').current, true);
  assert.equal(h.switcher.inlineAction(oauth(beta.email), 'Beta').disabled, true);
  assert.equal(h.switcher.inlineAction({ ...oauth(beta.email), source: 'remote' }, 'Beta'), null);
  await h.action('import').click();
  assert.deepEqual(h.calls.map(([command]) => command), ['status', 'import']);
  assert.equal(h.switcher.inlineAction(oauth(beta.email.toUpperCase()), 'Beta').disabled, undefined);
  assert.match(h.container.textContent, /2 imported/);
  assert.doesNotMatch(h.container.textContent, /alpha@example\.test|beta@example\.test/);
  await h.show(false);
  await h.show();
  assert.deepEqual(h.calls.map(([command]) => command), ['status', 'import', 'status']);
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
      assert.deepEqual(input, { email: alpha.email, label: 'Laptop', plan: 'ultra', ownershipConfirmed: true });
      sessions = [{ ...alpha, label: input.label, plan: input.plan }];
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
  h.action('capture').click();
  field('label').value = 'Laptop';
  field('plan').value = 'ultra';
  field('ownership').checked = true;
  await submit();
  assert.match(h.container.textContent, /Laptop/);
  assert.equal(h.action('capture').disabled, true);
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