'use strict';

const assert = require('node:assert/strict');
const { app, BrowserWindow, ipcMain, session } = require('electron');
const { mkdtempSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');

if (process.platform !== 'win32') throw new Error('Run the Edge Dock AGY smoke test on Windows.');

const root = path.join(__dirname, '..');
const scratch = mkdtempSync(path.join(os.tmpdir(), 'tm-edge-dock-agy-'));
app.setPath('userData', scratch);
app.setPath('sessionData', scratch);
app.disableHardwareAcceleration();

async function smoke() {
  const dock = new BrowserWindow({
    show: false, width: 320, height: 440,
    webPreferences: { preload: path.join(root, 'src/electron/edgeDock/preload.js'),
      sandbox: true, contextIsolation: true, offscreen: true, backgroundThrottling: false }
  });
  const { webContents } = dock;
  const messages = [];
  webContents.on('console-message', event => { if (event.level === 'error') messages.push(event.message); });
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (_details, callback) => callback({ cancel: true }));
  ipcMain.handle('plugins:contentSelections', () => ({}));
  ipcMain.handle('plugins:views', () => ({ surface: 'edgeDock', views: {} }));

  const payload = { surface: 'bubble', side: 'right', platform: 'win32', reveal: 1, zoom: 1, cardWidth: 280, maxCardHeight: 360,
    appearance: { locale: 'en', theme: 'obsidian', reduceMotion: 'on' },
    cell: { kind: 'provider', id: 'limit:antigravity', provider: 'antigravity', accounts: [
      { record: { provider: 'antigravity', accountKey: 'key-alpha', accountName: 'Alpha', status: 'ok', windows: [] } },
      { record: { provider: 'antigravity', accountKey: 'key-beta', accountName: 'Beta', status: 'ok', windows: [] } },
      { record: { provider: 'antigravity', accountKey: 'local-only', accountName: 'Local only', status: 'ok', windows: [] } }
    ], hiddenAccounts: ['key-hidden'], sessions: [], showSessions: false } };
  const push = () => webContents.send('edgeDock:render', payload);
  const heights = [];
  let holdPlacement = false;
  ipcMain.on('edgeDock:ready', push);
  ipcMain.on('edgeDock:bubbleSize', (_event, placed) => {
    heights.push(placed.height);
    if (heights.length > 20) throw new Error('Unbounded card measurements');
    payload.placed = placed;
    if (!holdPlacement) push();
  });

  let statusReads = 0;
  let active = 'alpha';
  let gammaId = null;
  const switches = [];
  let resolvePrompt;
  const status = () => ({ ok: true, accounts: [
    { accountKey: 'key-alpha', id: 'alpha', accountDisplayName: 'Alpha', active: active === 'alpha' },
    { accountKey: 'key-beta', id: 'beta', accountDisplayName: 'Beta', active: active === 'beta' },
    { accountKey: 'key-gamma', id: gammaId, accountDisplayName: payload.appearance.maskLimitAccountEmails ? 'G***' : 'Gamma', active: false },
    { accountKey: 'key-hidden', id: null, accountDisplayName: 'Hidden', active: false }
  ] });
  ipcMain.handle('edgeDock:agySwitchStatus', () => {
    assert.equal(payload.placed?.cellId, payload.cell.id, 'read status after the card has been placed');
    statusReads++;
    return status();
  });
  ipcMain.handle('edgeDock:switchAgyAccount', async (_event, ...args) => {
    assert.equal(args.length, 1, 'renderer sends the account ID only');
    const [id] = args;
    switches.push(id);
    const approved = await new Promise(resolve => { resolvePrompt = resolve; });
    if (!approved) return { ok: false, code: 'cancelled' };
    active = id;
    return status();
  });

  await dock.loadFile(path.join(root, 'src/electron/renderer/edgeDock/index.html'), { query: { surface: 'bubble' } });
  const js = source => webContents.executeJavaScript(source);
  const find = selector => 'document.querySelector(' + JSON.stringify('.edge-dock-content ' + selector) + ')';
  const action = (name, id) => '[data-agy-action="' + name + '"]' + (id ? '[data-agy-id="' + id + '"]' : '');
  async function waitFor(expression, label) {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await js(expression)) return;
      await pause(30);
    }
    throw new Error('Timed out waiting for ' + label + ': ' + messages.join('; '));
  }
  async function click(selector) {
    const expression = find(selector);
    await waitFor(expression + '?.checkVisibility()', selector);
    await js(expression + '.click()');
  }

  await waitFor(find(action('switch', 'beta')) + '?.checkVisibility()', 'Switch on the Beta account panel');
  const row = selector => find(selector) + '?.closest(".limit-account-row")';
  assert.match(await js(row(action('switch', 'beta')) + '.textContent'), /Beta.*Switch/);
  assert.match(await js(row('.edge-dock-agy-control.limit-account-active-zone') + '.textContent'), /Alpha/);
  assert.equal(await js(find('.edge-dock-agy-control.limit-account-active-zone .limit-live-badge') + '.textContent'), '✓');
  assert.equal(await js(find('.edge-dock-agy-control.limit-account-active-zone .limit-account-active-popover') + '.textContent'), 'In use');
  assert.match(await js(row('.edge-dock-agy-not-saved') + '.textContent'), /Gamma.*Not saved/);
  assert.equal(await js(row('.edge-dock-agy-not-saved') + '.querySelector("button") === null'), true);
  assert.equal(await js(find(action('toggle')) + ' === null'), true);
  assert.deepEqual(await js(`Array.from(document.querySelectorAll('.edge-dock-content .limit-account-row'), row => row.textContent)`).then(rows =>
    rows.map(text => text.match(/Alpha|Beta|Local only|Gamma|Hidden/)?.[0])), ['Alpha', 'Beta', 'Local only', 'Gamma']);
  assert.equal(statusReads, 1);
  await click(action('switch', 'beta'));
  await waitFor(find(action('switch', 'beta')) + '?.getAttribute("aria-disabled") === "true"', 'pending native popup');
  assert.equal(await js(find(action('confirm')) + ' === null'), true);
  resolvePrompt(false);
  await waitFor(find(action('switch', 'beta')) + '?.getAttribute("aria-disabled") === "false"', 'cancelled popup');
  assert.deepEqual(switches, ['beta']);
  assert.equal(active, 'alpha');
  assert.equal(await js('document.activeElement === ' + find(action('switch', 'beta'))), true);

  await click(action('switch', 'beta'));
  await waitFor(find(action('switch', 'beta')) + '?.getAttribute("aria-disabled") === "true"', 'pending approval');
  resolvePrompt(true);
  await waitFor(find(action('switch', 'alpha')) + '?.checkVisibility()', 'changed active account');
  assert.match(await js(row('.edge-dock-agy-control.limit-account-active-zone') + '.textContent'), /Beta/);
  assert.deepEqual(switches, ['beta', 'beta']);
  assert.equal(statusReads, 1);

  webContents.send('edgeDock:agySwitchDismissed');
  gammaId = 'gamma';
  payload.reveal++;
  push();
  await waitFor(find(action('switch', 'gamma')) + '?.checkVisibility()', 'newly saved session on the reopened card');
  assert.equal(await js(find('.edge-dock-agy-not-saved') + ' === null'), true);
  await click(action('switch', 'alpha'));
  await waitFor(find(action('switch', 'alpha')) + '?.getAttribute("aria-disabled") === "true"', 'pending switch back');
  resolvePrompt(true);
  await waitFor(find(action('switch', 'beta')) + '?.checkVisibility()', 'switched back to Alpha');
  assert.deepEqual(switches, ['beta', 'beta', 'alpha']);
  assert.equal(statusReads, 2);
  payload.appearance.maskLimitAccountEmails = true;
  push();
  await waitFor(row(action('switch', 'gamma')) + '?.textContent.includes("G***")', 'masked name on the open card');
  assert.equal(await js(row(action('switch', 'gamma')) + '.textContent.includes("Gamma")'), false);

  const prior = payload.cell;
  payload.cell = { ...prior, id: 'limit:claude', provider: 'claude', accounts: [
    { record: { provider: 'claude', accountKey: 'key-alpha', accountName: 'Claude', status: 'ok', windows: [] } }
  ] };
  const agyControls = '.edge-dock-agy-control > :is(.limit-live-badge, .limit-account-active-popover, .limit-account-switch-popover), .edge-dock-agy-not-saved, .edge-dock-agy-message';
  holdPlacement = true;
  push();
  await waitFor('document.querySelector(\'.edge-dock-staging [data-cell-id="limit:claude"]\')', 'the hovered Claude card to stage');
  assert.equal(await js(find('.edge-dock-card') + '?.dataset.cellId'), 'limit:antigravity');
  assert.equal(await js(`Array.from(document.querySelectorAll(${JSON.stringify(agyControls)}))
    .some(node => node.checkVisibility({ visibilityProperty: true }))`), false, 'AGY controls hide as soon as the next provider is hovered');
  holdPlacement = false;
  push();
  await waitFor(find('.edge-dock-card') + '?.dataset.cellId === "limit:claude"', 'a different provider card');
  assert.equal(await js(`document.querySelectorAll(${JSON.stringify(agyControls)}).length`), 0);
  assert.deepEqual(messages, [], 'unexpected renderer errors');
  dock.destroy();
  console.log('PASS Edge Dock AGY switching, active marker, missing quota, Not saved, popup cancel/confirm, reopen, and provider isolation');
}

const deadline = setTimeout(() => { console.error('Edge Dock AGY smoke deadline'); app.exit(1); }, 30_000);
app.whenReady().then(smoke).then(() => {
  clearTimeout(deadline);
  app.exit(0);
}, error => {
  clearTimeout(deadline);
  console.error(error);
  app.exit(1);
});
