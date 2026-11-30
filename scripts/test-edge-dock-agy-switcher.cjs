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
    cell: { kind: 'provider', id: 'limit:antigravity', provider: 'antigravity', accounts: [], sessions: [], showSessions: false } };
  const push = () => webContents.send('edgeDock:render', payload);
  const heights = [];
  ipcMain.on('edgeDock:ready', push);
  ipcMain.on('edgeDock:bubbleSize', (_event, placed) => {
    heights.push(placed.height);
    if (heights.length > 20) throw new Error('Unbounded card measurements');
    payload.placed = placed;
    push();
  });

  let statusReads = 0;
  let active = 'alpha';
  const switches = [];
  const status = () => ({ ok: true, accounts: [
    { id: 'alpha', label: 'Alpha', active: active === 'alpha' },
    { id: 'beta', label: 'Beta', active: active === 'beta' }
  ] });
  ipcMain.handle('edgeDock:agySwitchStatus', () => { statusReads++; return status(); });
  ipcMain.handle('edgeDock:switchAgyAccount', (_event, id, confirmationId) => {
    switches.push([id, confirmationId]);
    if (!confirmationId) return { ok: false, code: 'blocked', blockers: [{ pid: 42, name: 'agy.exe' }], confirmationId: 'permit' };
    assert.equal(confirmationId, 'permit');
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

  await waitFor(find(action('toggle')) + '?.checkVisibility()', 'switcher on a card without quota records');
  const collapsedHeight = payload.placed.height;
  assert.equal(statusReads, 0);
  await click(action('toggle'));
  await waitFor(find(action('switch', 'beta')) + '?.checkVisibility()', 'account options');
  await waitFor('state.payload.placed?.height > ' + collapsedHeight, 'expanded card height');
  assert.match(await js(find('.edge-dock-agy-current') + '.parentElement.textContent'), /Alpha/);
  await click(action('switch', 'beta'));
  await waitFor(find(action('confirm')) + '?.checkVisibility()', 'process confirmation');
  assert.match(await js(find('.edge-dock-agy-blockers') + '.textContent'), /agy\.exe/);
  assert.equal(await js('document.activeElement === ' + find(action('cancel'))), true);
  await click(action('cancel'));
  assert.deepEqual(switches, [['beta', undefined]]);
  assert.equal(active, 'alpha');

  await click(action('switch', 'beta'));
  await click(action('confirm'));
  await waitFor(find(action('switch', 'alpha')) + '?.checkVisibility()', 'changed active account');
  assert.match(await js(find('.edge-dock-agy-current') + '.parentElement.textContent'), /Beta/);
  assert.deepEqual(switches, [['beta', undefined], ['beta', undefined], ['beta', 'permit']]);
  assert.equal(statusReads, 1);

  webContents.send('edgeDock:agySwitchDismissed');
  payload.reveal++;
  push();
  await waitFor(find(action('toggle')) + '?.getAttribute("aria-expanded") === "false"', 'collapsed switcher when reopened');
  const prior = payload.cell;
  payload.cell = { ...prior, id: 'limit:claude', provider: 'claude' };
  push();
  await waitFor(find('.edge-dock-card') + '?.dataset.cellId === "limit:claude"', 'a different provider card');
  assert.equal(await js(find(action('toggle')) + ' === null'), true);
  assert.deepEqual(messages, [], 'unexpected renderer errors');
  dock.destroy();
  console.log('PASS Edge Dock AGY switch without quota records, cancel/confirm, active marker, measured size, and reopen');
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
