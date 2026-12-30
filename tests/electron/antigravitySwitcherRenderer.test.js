'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDocument } = require('./accountOwnerDom.fixture.cjs');
const { create } = require('../../src/electron/renderer/limits/agySwitcher');
const { translate } = require('../../src/electron/renderer/i18n');

const orcaA = { id: 'orca-11111111-1111-4111-8111-111111111111', email: 'a@example.test', label: 'a@example.test', source: 'orca' };
const orcaB = { id: 'orca-22222222-2222-4222-8222-222222222222', email: 'b@example.test', label: 'b@example.test', source: 'orca' };
const ok = (accounts, liveEmail) => ({ ok: true, accounts, liveEmail });
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness(run, { visible = false, masked = false } = {}) {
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

test('lists Orca accounts with Switch only, masks emails, and confirms blockers before switching', async () => {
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
  }, { masked: true });

  await h.show(false);
  assert.equal(h.calls.length, 0);
  await h.show();
  assert.equal(Boolean(h.action('capture')), false);
  assert.equal(Boolean(h.action('rename', orcaA.id)), false);
  assert.equal(Boolean(h.action('quota', orcaA.id)), false);
  assert.equal(Boolean(h.action('remove', orcaA.id)), false);
  assert.equal(Boolean(h.action('switch', orcaA.id)), false);
  assert.equal(h.action('switch', orcaB.id).disabled, false);
  assert.doesNotMatch(h.container.textContent, /a@example\.test|b@example\.test/);
  assert.equal(h.switcher.inlineAction({ accountEmail: orcaA.email, source: 'orca' }, 'A').current, true);
  assert.equal(h.switcher.inlineAction({ accountEmail: orcaB.email, source: 'orca' }, 'B').disabled, undefined);
  assert.equal(h.switcher.inlineAction({ accountEmail: orcaB.email, source: 'remote' }, 'B'), null);

  h.action('switch', orcaB.id).click();
  await flush();
  assert.match(h.container.textContent, /agy\.exe/);
  assert.equal(h.document.activeElement, h.action('cancel'));
  h.action('cancel').click();
  assert.equal(h.calls.length, 2);

  h.action('switch', orcaB.id).click();
  await flush();
  await h.action('confirm').click();
  assert.deepEqual(h.calls.at(-1), ['switch', { id: orcaB.id, confirmationId: 'confirm-orca' }]);
  assert.equal(h.switcher.inlineAction({ accountEmail: orcaB.email, source: 'orca' }, 'B').current, true);
});

test('shows user-facing error and disables switching when Orca is unavailable', async () => {
  const h = harness(async command => {
    if (command === 'status') return { ok: false, code: 'orcaUnavailable' };
    return { ok: false, code: 'orcaUnavailable' };
  });

  await h.show();
  assert.match(h.container.textContent, /Orca is not running/);
  assert.equal(Boolean(h.action('switch')), false);
});

test('uses activeAccountId when two Orca accounts share an email and avoids ambiguous inline action', async () => {
  const sharedA = { id: 'orca-11111111-1111-4111-8111-111111111111', email: 'shared@example.test', label: 'shared@example.test', source: 'orca' };
  const sharedB = { id: 'orca-22222222-2222-4222-8222-222222222222', email: 'shared@example.test', label: 'shared@example.test', source: 'orca' };
  const h = harness(async () => ({
    ok: true,
    accounts: [sharedA, sharedB],
    liveEmail: 'shared@example.test',
    activeAccountId: sharedB.id
  }));

  await h.show();
  assert.equal(Boolean(h.action('switch', sharedA.id)), true);
  assert.equal(Boolean(h.action('switch', sharedB.id)), false);
  // Ambiguous email-only lookup returns null; explicit id lookup works.
  assert.equal(h.switcher.inlineAction({ accountEmail: 'shared@example.test' }, 'Shared'), null);
  assert.equal(h.switcher.inlineAction({ id: sharedA.id, accountEmail: 'shared@example.test' }, 'Shared A').label, 'Switch account');
  assert.equal(h.switcher.inlineAction({ id: sharedB.id, accountEmail: 'shared@example.test' }, 'Shared B').current, true);
});
