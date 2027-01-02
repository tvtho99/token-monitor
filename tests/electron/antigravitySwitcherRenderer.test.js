'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDocument } = require('./accountOwnerDom.fixture.cjs');
const { create } = require('../../src/electron/renderer/limits/agySwitcher');
const { translate } = require('../../src/electron/renderer/i18n');

const orcaA = { id: 'orca-11111111-1111-4111-8111-111111111111', email: 'a@example.test', label: 'a@example.test', source: 'orca' };
const orcaB = { id: 'orca-22222222-2222-4222-8222-222222222222', email: 'b@example.test', label: 'b@example.test', source: 'orca' };
const ok = (accounts, liveEmail, activeAccountId) => ({ ok: true, accounts, liveEmail, activeAccountId });
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness(run, { visible = false, masked = false } = {}) {
  const document = createDocument();
  const container = document.createElement('div');
  document.root.append(container);
  const calls = [];
  const switcher = create({
    document, container,
    t: (key, params) => translate('en', key, params),
    getLocale: () => 'en',
    getSettings: () => ({ maskLimitAccountEmails: masked }),
    isVisible: () => visible,
    run: async (command, input = {}) => { calls.push([command, input]); return run(command, input); },
    onChange() {}
  });
  const action = (key, id) => [...container.walk()].find(node => node.dataset.agyAction === key && (id === undefined || node.dataset.agyId === id));
  const dialog = () => [...container.walk()].find(node => node.tagName === 'dialog');
  return { document, container, switcher, calls, action, dialog,
    async show(value = true) { visible = value; switcher.sync(); await flush(); } };
}

test('lists Orca accounts with Switch only, masks emails, and switches directly without a dialog', async () => {
  let activeId = orcaA.id;
  let activeEmail = orcaA.email;
  const h = harness(async (command, input) => {
    if (command === 'status') return ok([orcaA, orcaB], activeEmail, activeId);
    if (command === 'switch') {
      activeId = input.id;
      activeEmail = input.id === orcaB.id ? orcaB.email : orcaA.email;
      return ok([orcaA, orcaB], activeEmail, activeId);
    }
    throw new Error('unexpected command ' + command);
  }, { masked: true });

  await h.show(false);
  assert.equal(h.calls.length, 0);
  await h.show();
  assert.equal(Boolean(h.dialog()), false);
  assert.equal(Boolean(h.action('capture')), false);
  assert.equal(Boolean(h.action('rename', orcaA.id)), false);
  assert.equal(Boolean(h.action('quota', orcaA.id)), false);
  assert.equal(Boolean(h.action('remove', orcaA.id)), false);
  assert.equal(Boolean(h.action('switch', orcaA.id)), false);
  assert.equal(h.action('switch', orcaB.id).disabled, false);
  assert.doesNotMatch(h.container.textContent, /a@example\.test|b@example\.test/);

  h.action('switch', orcaB.id).click();
  await flush();
  assert.deepEqual(h.calls.at(-1), ['switch', { id: orcaB.id }]);
  assert.equal(h.switcher.inlineAction({ accountEmail: orcaB.email, source: 'orca' }, 'B').current, true);
  assert.match(h.container.textContent, /Existing sessions keep their account/);
});

test('shows user-facing error when Orca is unavailable and hides panel when not installed', async () => {
  let mode = 'unavailable';
  const h = harness(async () => ({ ok: false, code: mode === 'unavailable' ? 'orcaUnavailable' : 'orcaNotInstalled' }));

  await h.show();
  assert.equal(h.container.hidden, false);
  assert.match(h.container.textContent, /Orca is not running/);
  assert.equal(Boolean(h.action('switch')), false);

  mode = 'notInstalled';
  await h.action('refresh').click();
  assert.deepEqual(h.calls.at(-1), ['status', { refreshQuotas: true }]);
  assert.equal(h.container.hidden, true);
});

test('uses activeAccountId when two Orca accounts share an email and avoids ambiguous inline action', async () => {
  const sharedA = { id: 'orca-11111111-1111-4111-8111-111111111111', email: 'shared@example.test', label: 'shared@example.test', source: 'orca' };
  const sharedB = { id: 'orca-22222222-2222-4222-8222-222222222222', email: 'shared@example.test', label: 'shared@example.test', source: 'orca' };
  const h = harness(async () => ok([sharedA, sharedB], 'shared@example.test', sharedB.id));

  await h.show();
  assert.equal(Boolean(h.action('switch', sharedA.id)), true);
  assert.equal(Boolean(h.action('switch', sharedB.id)), false);
  assert.equal(h.switcher.inlineAction({ accountEmail: 'shared@example.test' }, 'Shared'), null);
  assert.equal(h.switcher.inlineAction({ id: sharedA.id, accountEmail: 'shared@example.test' }, 'Shared A').label, 'Switch account');
  assert.equal(h.switcher.inlineAction({ id: sharedB.id, accountEmail: 'shared@example.test' }, 'Shared B').current, true);
});

test('a local session can be saved from Settings and removed with confirmation', async () => {
  const saved = { id: 'local-11111111-1111-4111-8111-111111111111', email: orcaA.email };
  const h = harness(command => ({
    ...ok(command === 'capture' ? [{ ...saved, source: 'local' }] : [], saved.email),
    saved: command === 'capture' ? [saved] : []
  }));
  await h.show();
  h.action('capture').click();
  await flush();
  assert.equal(h.calls.at(-1)[0], 'capture');
  h.action('remove').click();
  assert.equal(h.calls.at(-1)[0], 'capture');
  h.action('confirmRemove').click();
  await flush();
  assert.deepEqual(h.calls.at(-1), ['remove', { id: saved.id }]);
});
