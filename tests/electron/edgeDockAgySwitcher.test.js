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

test('an Orca account without an id is not rendered with a switch action', async () => {
  const unsaved = { ...alpha, id: null, active: false };
  const view = fixture({ statusReply: () => ({ ok: true, accounts: [unsaved] }) });
  await view.visit('antigravity:1');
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


test('clears active accounts and displays error when Orca is unavailable', async () => {
  let reads = 0;
  const view = fixture({
    statusReply: () => reads++ === 0 ? status : { ok: false, code: 'orcaUnavailable' },
    switchReply: () => ({ ok: false, code: 'orcaUnavailable' })
  });
  await view.visit('antigravity:1');
  await view.action('switch', beta.id).click();
  assert.equal(reads, 1);
  assert.ok(view.text().includes(t('settings.agy.orcaUnavailable')));
  assert.equal(view.text().includes('Alpha ✓ ' + t('settings.agy.active')), false);
});

test('marks switching/error row zones, stops click propagation, and defers renders while hovered', async () => {
  let finish;
  let tree;
  let renders = 0;
  let hovered = false;
  let deferredFrame = null;
  let stopped = false;
  const localDoc = {
    createElement(tag) {
      return {
        tag, dataset: {}, attributes: {}, children: [],
        append(...children) { this.children.push(...children); },
        setAttribute(name, value) { this.attributes[name] = value; },
        addEventListener(name, callback) { this[name] = callback; },
        matches() { return hovered; },
        focus() { localDoc.activeElement = this; }
      };
    },
    getElementById(id) { return flatten(tree).find(node => node.id === id); }
  };
  const flatten = node => node ? [node, ...node.children.flatMap(flatten)] : [];
  const controller = create({
    document: localDoc,
    t,
    sameAccount,
    readStatus: () => status,
    switchAccount: () => new Promise(resolve => { finish = resolve; }),
    requestRender: () => { renders += 1; render(); },
    requestAnimationFrame: callback => { deferredFrame = callback; }
  });
  const render = () => {
    const records = [];
    controller.addMissingAccounts(records);
    tree = localDoc.createElement('div');
    tree.append(controller.renderFeedback(), ...records.map(record => {
      const title = localDoc.createElement('span');
      title.className = 'limit-name-title';
      title.textContent = record.accountDisplayName;
      const section = localDoc.createElement('section');
      section.append(...(controller.renderAccountTitle(record, title, record.accountDisplayName) || [title]));
      return section;
    }));
  };
  const betaZone = () => flatten(tree).find(node => node.className?.includes('limit-account-switch-zone'));
  const betaButton = () => flatten(tree).find(node => node.dataset.agyId === beta.id);

  controller.setVisit('antigravity:1', true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(betaZone().className, 'edge-dock-agy-control limit-account-switch-zone');

  // Hover defers background renders until pointer leaves.
  const container = { querySelector: () => (hovered ? betaZone() : null) };
  hovered = true;
  betaZone().pointerenter();
  assert.equal(controller.deferRender(container), true);
  const rendersBeforeLeave = renders;
  hovered = false;
  betaZone().pointerleave();
  assert.equal(renders, rendersBeforeLeave);
  deferredFrame();
  assert.equal(renders, rendersBeforeLeave + 1);
  assert.equal(controller.deferRender(container), false);

  // Clicking Switch stops propagation and marks the zone is-switching, then is-error on failure.
  const pending = betaButton().click({ stopPropagation() { stopped = true; } });
  assert.equal(stopped, true);
  assert.match(betaZone().className, /\bis-switching\b/);
  finish({ ok: false, code: 'credential' });
  await pending;
  assert.doesNotMatch(betaZone().className, /\bis-switching\b/);
  assert.match(betaZone().className, /\bis-error\b/);

  // Changing visit clears popover deferral and error state.
  hovered = true;
  betaZone().pointerenter();
  controller.setVisit(null, false);
  assert.equal(controller.deferRender(container), false);
});

test('keeps distinct Orca accounts sharing an email separate and matches by id', async () => {
  const sharedA = { accountKey: 'key-shared', id: 'orca-11111111-1111-4111-8111-111111111111', accountDisplayName: 'Shared A', active: false };
  const sharedB = { accountKey: 'key-shared', id: 'orca-22222222-2222-4222-8222-222222222222', accountDisplayName: 'Shared B', active: true };
  const view = fixture({ statusReply: () => ({ ok: true, accounts: [sharedA, sharedB] }) });
  await view.visit('antigravity:1');
  assert.equal(view.action('switch', sharedA.id)?.dataset.agyId, sharedA.id);
  assert.equal(view.action('switch', sharedB.id), undefined);
});

test('does not duplicate limit rows that lack an Orca id when identity is unique', async () => {
  const orcaAlpha = { accountKey: 'key-alpha', id: 'orca-11111111-1111-4111-8111-111111111111', accountDisplayName: 'Alpha', active: true };
  const orcaBeta = { accountKey: 'key-beta', id: 'orca-22222222-2222-4222-8222-222222222222', accountDisplayName: 'Beta', active: false };
  const controller = create({
    document: { createElement: () => ({ dataset: {}, attributes: {}, children: [], append() {}, setAttribute() {}, addEventListener() {} }), getElementById: () => null },
    t,
    sameAccount,
    readStatus: () => ({ ok: true, accounts: [orcaAlpha, orcaBeta] }),
    switchAccount: () => ({ ok: true, accounts: [orcaAlpha, orcaBeta] }),
    requestRender() {}
  });
  controller.setVisit('antigravity:1', true);
  await new Promise(resolve => setImmediate(resolve));

  const records = [
    { provider: 'antigravity', accountKey: 'key-alpha', accountEmail: 'alpha@example.test', status: 'ok', windows: [] }
  ];
  controller.addMissingAccounts(records);

  assert.equal(records.length, 2);
  assert.equal(records[0].status, 'ok');
  assert.equal(records[1].id, orcaBeta.id);
  assert.equal(controller.matchAccount(records[0])?.id, orcaAlpha.id);
});
