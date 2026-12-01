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
      const title = document.createElement('span');
      title.className = 'limit-name-title';
      title.textContent = record.accountDisplayName;
      row.append(...(controller.renderAccountTitle(record, title, record.accountDisplayName) || [title]));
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
  const active = view.document.getElementById('edgeDockAgyAccount-' + alpha.id);
  assert.match(active.className, /\blimit-account-active-zone\b/);
  assert.equal(active.attributes['aria-label'], `Alpha · ${t('settings.agy.active')}`);
  assert.deepEqual(active.children.map(node => [node.className, node.textContent]), [
    ['limit-name-title', 'Alpha'],
    ['limit-live-badge', '✓'],
    ['limit-account-active-popover', t('settings.agy.active')]
  ]);
  assert.equal(view.action('switch', alpha.id), undefined);
  const button = view.action('switch', beta.id);
  assert.equal(button.className, 'limit-account-switch-button');
  assert.equal(button.attributes['aria-label'],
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

test('native popup cancellation leaves the current account and restores the Switch button', async () => {
  let finish;
  const view = fixture({ switchReply: () => new Promise(resolve => { finish = resolve; }) });
  await view.visit('antigravity:1');
  const pending = view.action('switch', beta.id).click();
  assert.equal(view.action('switch', beta.id).attributes['aria-disabled'], 'true');
  await view.action('switch', beta.id).click();
  assert.deepEqual(view.switches, [[beta.id]]);
  finish({ ok: false, code: 'cancelled' });
  await pending;
  assert.equal(view.action('switch', beta.id).attributes['aria-disabled'], 'false');
  assert.equal(view.document.activeElement, view.action('switch', beta.id));
  assert.ok(view.text().includes('Alpha ✓ ' + t('settings.agy.active')));
  assert.equal(view.text().includes(t('settings.agy.unexpected')), false);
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
  finish({ ok: true, accounts: [{ ...alpha, active: false }, { ...beta, active: true }] });
  await pending;
  assert.ok(view.text().includes('Alpha ✓ ' + t('settings.agy.active')));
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
    assert.equal(view.text().includes('Alpha ✓ ' + t('settings.agy.active')), false);
    assert.equal(view.text().includes('Beta ✓ ' + t('settings.agy.active')), refreshed.ok);
  }
});
