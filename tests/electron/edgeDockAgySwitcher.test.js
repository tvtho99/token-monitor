'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { sameAccount } = require('../../src/electron/renderer/accountIdentity');
const { translate } = require('../../src/electron/renderer/i18n');
const { create } = require('../../src/electron/renderer/edgeDock/agySwitcher');

const alpha = { accountKey: 'key-alpha', id: 'save-alpha', accountDisplayName: 'Alpha', active: true };
const beta = { accountKey: 'key-beta', id: 'save-beta', accountDisplayName: 'Beta', active: false };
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
    sameAccount,
    readStatus: () => { statusCalls.push(true); return statusReply(); },
    switchAccount: (...args) => { switches.push(args); return switchReply(...args); },
    requestRender: render
  });
  let tree;
  function render() {
    const records = [];
    controller.addMissingAccounts(records);
    const accounts = records.map(record => {
      const row = document.createElement('section');
      row.append({ children: [], dataset: {}, textContent: record.accountDisplayName });
      const control = controller.renderAccountAction(record, record.accountDisplayName);
      if (control) row.append(control);
      return row;
    });
    tree = document.createElement('div');
    tree.append(controller.renderFeedback(), ...accounts);
  }
  async function visit(key, placed = true) {
    controller.setVisit(key, placed);
    render();
  }
  return { statusCalls, switches, action, text, visit, document };
}

test('reads once after placement and offers Switch on the inactive saved account', async () => {
  const view = fixture();
  await view.visit('antigravity:1', false);
  assert.deepEqual(view.statusCalls, []);
  await view.visit('antigravity:1');
  assert.equal(view.statusCalls.length, 1);
  assert.equal(view.action('toggle'), undefined);
  assert.ok(view.text().includes('Alpha ' + t('settings.agy.active')));
  assert.equal(view.action('switch', alpha.id), undefined);
  assert.equal(view.action('switch', beta.id).attributes['aria-label'],
    t('settings.agy.rowAction', { action: t('settings.agy.switch'), name: beta.accountDisplayName }));
  await view.visit('antigravity:1');
  assert.equal(view.statusCalls.length, 1);
});

test('a linked account without a saved native session has a label and no switch action', async () => {
  const unsaved = { ...alpha, id: null, active: false };
  const view = fixture({ statusReply: () => ({ ok: true, accounts: [unsaved] }) });
  await view.visit('antigravity:1');
  assert.ok(view.text().includes('Alpha ' + t('settings.agy.notSaved')));
  assert.equal(view.action('switch'), undefined);
});

test('blocker confirmation defaults to Cancel and resubmits the issued confirmation only on approval', async (context) => {
  context.mock.method(Date, 'now', () => 1000);
  const view = fixture({
    switchReply: (_id, confirmationId) => confirmationId
      ? { ok: true, accounts: [{ ...alpha, active: false }, { ...beta, active: true }] }
      : { ok: false, code: 'blocked', blockers: [{ name: 'agy.exe', pid: 12 }], confirmationId: 'permit' }
  });
  await view.visit('antigravity:1');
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
  await view.visit('antigravity:1');
  const pending = view.action('switch', beta.id).click();
  await view.visit(null);
  assert.equal(view.action('switch'), undefined);
  await view.visit('antigravity:2', false);
  await view.visit('antigravity-group:2');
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
    await view.visit('antigravity:1');
    await view.action('switch', beta.id).click();
    assert.equal(reads, 2);
    assert.ok(view.text().includes(t('settings.agy.' + expectedNotice)));
    assert.equal(view.text().includes('Alpha ' + t('settings.agy.active')), false);
    assert.equal(view.text().includes('Beta ' + t('settings.agy.active')), refreshed.ok);
  }
});
