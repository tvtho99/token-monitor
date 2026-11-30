'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { translate } = require('../../src/electron/renderer/i18n');
const { create } = require('../../src/electron/renderer/edgeDock/agySwitcher');

const alpha = { id: 'oauth-alpha', label: 'Alpha', active: true };
const beta = { id: 'oauth-beta', label: 'Beta', active: false };
const status = { ok: true, accounts: [alpha, beta] };
const t = (key, values) => translate('en', key, values);

function fixture({ statusReply = () => status, switchReply = () => status } = {}) {
  const statusCalls = [], switches = [];
  const document = {
    createElement(tag) {
      return {
        tag, dataset: {}, attributes: {}, children: [],
        append(...children) { this.children.push(...children); },
        setAttribute(name, value) { this.attributes[name] = value; },
        addEventListener(name, callback) { this[name] = callback; },
        focus() { document.activeElement = this; }
      };
    },
    getElementById(id) { return nodes().find(node => node.id === id); }
  };
  function flatten(node) { return node ? [node, ...node.children.flatMap(flatten)] : []; }
  const nodes = () => flatten(tree);
  const action = (name, id) => nodes().find(node => node.dataset.agyAction === name && (id === undefined || id === node.dataset.agyId));
  const text = () => nodes().map(node => node.textContent).filter(Boolean).join(' ');
  const controller = create({
    document,
    t,
    readStatus: () => { statusCalls.push(true); return statusReply(); },
    switchAccount: (...args) => { switches.push(args); return switchReply(...args); },
    requestRender: () => { tree = controller.render(); }
  });
  let tree;
  const visit = key => { controller.setVisit(key); tree = controller.render(); };
  return { statusCalls, switches, action, text, visit, document };
}

test('reads only when opened and offers switch only for inactive accounts', async () => {
  const view = fixture();
  view.visit('antigravity:1');
  assert.deepEqual(view.statusCalls, []);
  assert.equal(view.action('toggle').attributes['aria-expanded'], 'false');
  await view.action('toggle').click();
  assert.equal(view.statusCalls.length, 1);
  assert.equal(view.action('toggle').attributes['aria-expanded'], 'true');
  assert.ok(view.text().includes('Alpha ' + t('settings.agy.active')));
  assert.equal(view.action('switch', alpha.id), undefined);
  assert.equal(view.action('switch', beta.id).attributes['aria-label'], t('settings.agy.rowAction', { action: t('settings.agy.switch'), name: beta.label }));
  view.visit('antigravity:1');
  assert.equal(view.statusCalls.length, 1);
});

test('offers save guidance when linked sessions are unavailable', async () => {
  const view = fixture({ statusReply: () => ({ ok: true, accounts: [] }) });
  view.visit('antigravity:1');
  await view.action('toggle').click();
  assert.ok(view.text().includes(t('settings.agy.missingSnapshot')));
  assert.equal(view.action('switch'), undefined);
});

test('blocker confirmation defaults to Cancel and resubmits the issued confirmation only on approval', async (context) => {
  context.mock.method(Date, 'now', () => 1000);
  const view = fixture({
    switchReply: (_id, confirmationId) => confirmationId
      ? { ok: true, accounts: [{ ...alpha, active: false }, { ...beta, active: true }] }
      : { ok: false, code: 'blocked', blockers: [{ name: 'agy.exe', pid: 12 }], confirmationId: 'permit' }
  });
  view.visit('antigravity:1');
  await view.action('toggle').click();
  await view.action('switch', beta.id).click();
  assert.ok(view.text().includes(t('settings.agy.blockDescription')));
  assert.ok(view.text().includes(t('settings.agy.process', { name: 'agy.exe', pid: 12 })));
  assert.equal(view.document.activeElement, view.action('cancel'));
  await view.action('confirm').click({ detail: 2 });
  assert.deepEqual(view.switches, [[beta.id]]);
  await view.action('cancel').click();
  assert.equal(view.action('confirm'), undefined);
  assert.equal(view.switches.length, 1);

  await view.action('switch', beta.id).click();
  await view.action('confirm').click({ detail: 0 });
  assert.deepEqual(view.switches, [[beta.id], [beta.id], [beta.id, 'permit']]);
  assert.equal(view.action('switch', beta.id), undefined);
  assert.ok(view.text().includes('Beta ' + t('settings.agy.active')));
  assert.ok(view.text().includes(t('settings.agy.switched')));
});

test('ignores completions from a hidden card or an older cell visit', async () => {
  let finish;
  const view = fixture({ switchReply: () => new Promise(resolve => { finish = resolve; }) });
  view.visit('antigravity:1');
  await view.action('toggle').click();
  const pending = view.action('switch', beta.id).click();
  view.visit(null);
  assert.equal(view.action('toggle'), undefined);
  view.visit('antigravity:2');
  view.visit('antigravity-group:2');
  await view.action('toggle').click();
  finish({ ok: false, code: 'blocked', blockers: [{ name: 'agy.exe', pid: 12 }], confirmationId: 'old' });
  await pending;
  assert.equal(view.action('confirm'), undefined);
  assert.equal(view.statusCalls.length, 2);
});


test('refreshes the active marker after a switch may have changed the live session', async () => {
  for (const [error, refreshed, expectedNotice] of [
    [{ ok: false, code: 'metadataAfterSwitch' }, { ok: true, accounts: [{ ...alpha, active: false }, { ...beta, active: true }] }, 'metadataAfterSwitch'],
    [{ ok: false, code: 'switchFailed', rolledBack: false }, { ok: false, code: 'credential' }, 'recoveryFailed']
  ]) {
    let reads = 0;
    const view = fixture({ statusReply: () => reads++ === 0 ? status : refreshed, switchReply: () => error });
    view.visit('antigravity:1');
    await view.action('toggle').click();
    await view.action('switch', beta.id).click();
    assert.equal(reads, 2);
    assert.ok(view.text().includes(t('settings.agy.' + expectedNotice)));
    assert.equal(view.text().includes('Alpha ' + t('settings.agy.active')), false);
    assert.equal(view.text().includes('Beta ' + t('settings.agy.active')), refreshed.ok);
  }
});
