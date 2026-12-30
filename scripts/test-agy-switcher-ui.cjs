'use strict';

// Real Electron renderer and preload, with a disposable profile and synthetic IPC.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const { contentSecurityPolicyForRequest } = require('../src/electron/contentSecurityPolicy');
const { createDefaultSettings } = require('../src/electron/settings/defaults.mts');

if (process.platform !== 'win32') throw new Error('Run the AGY Switcher smoke test on Windows.');

const root = path.join(__dirname, '..');
const scratch = mkdtempSync(path.join(os.tmpdir(), 'tm-agy-ui-'));
app.setPath('userData', scratch);
app.setPath('sessionData', scratch);
app.disableHardwareAcceleration();

function settingsDefaults() {
  return createDefaultSettings({ env: {}, platform: 'win32', getDefaultDeviceId: () => 'fixture' });
}

const fakeAccounts = Array.from({ length: 9 }, (_, index) => {
  const n = index + 1;
  const email = `acct${n}@example.test`;
  return {
    id: `orca-${String(n).repeat(8)}-1111-4111-8111-111111111111`,
    email,
    label: email,
    source: 'orca'
  };
});

let activeId = fakeAccounts[0].id;
let orcaMode = 'running';
const commands = [];

function runAgySwitcher(_event, command, input) {
  commands.push({ command, input });
  if (orcaMode === 'notInstalled') return { ok: false, code: 'orcaNotInstalled' };
  if (orcaMode === 'stopped') return { ok: false, code: 'orcaUnavailable' };
  const status = () => {
    const active = fakeAccounts.find(account => account.id === activeId);
    return {
      ok: true,
      accounts: [...fakeAccounts],
      liveEmail: active?.email || null,
      activeAccountId: activeId
    };
  };
  if (command === 'status') return status();
  if (command === 'switch') {
    const target = fakeAccounts.find(account => account.id === input.id);
    assert.ok(target, 'switch target is an Orca account');
    if (target.id === fakeAccounts[1].id) {
      if (!input.confirmationId) {
        return {
          ok: false, code: 'blocked', blockers: [{ pid: 1234, name: 'agy.exe' }],
          confirmationId: 'close-agy-for-second'
        };
      }
      assert.equal(input.confirmationId, 'close-agy-for-second');
    }
    activeId = target.id;
    return status();
  }
  throw new Error('Unexpected AGY command ' + command);
}

async function smoke() {
  let settings = {
    ...settingsDefaults(), language: 'en', systemGlass: false, reduceMotion: 'on',
    antigravityManagedAccounts: [], limitProviders: 'antigravity', limitProviderOrder: 'antigravity'
  };
  const period = { totalTokens: 42, costUsd: 0, sessions: [], devices: [] };
  const stats = { updatedAt: new Date().toISOString(), periods: { today: period, month: period, allTime: period }, devices: [], limits: { providers: [] } };
  const preload = path.join(root, 'src/electron/preload.js');
  const win = new BrowserWindow({
    show: false, width: 400, height: 780,
    webPreferences: { preload, sandbox: true, contextIsolation: true, offscreen: true, backgroundThrottling: false }
  });
  const errors = [];
  win.webContents.on('console-message', details => {
    if (details.level === 'error') errors.push(details.message);
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error('Renderer exited', details.reason);
    app.exit(1);
  });
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] },
    (_details, callback) => callback({ cancel: true }));
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => callback({
    responseHeaders: { ...details.responseHeaders, 'Content-Security-Policy': [contentSecurityPolicyForRequest(details)] }
  }));

  const handlers = {
    'settings:get': () => settings,
    'settings:update': (_event, patch) => (settings = { ...settings, ...patch }),
    'app:getInfo': () => ({ version: '0.0.0', platform: 'win32', systemUiTheme: 'dark' }),
    'stats:get': () => stats, 'stream:status': () => ({ connected: true, mode: 'local' }),
    'hub:getInfo': () => ({ mode: 'local', devices: [] }),
    'appearance:getBackgroundImage': () => null,
    'antigravity:accounts': () => [],
    'agy-switcher:run': runAgySwitcher
  };
  const channels = new Set([...readFileSync(preload, 'utf8').matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map(match => match[1]));
  for (const channel of channels) {
    ipcMain.handle(channel, handlers[channel] || (() => channel.endsWith(':accounts') ? [] : {}));
  }

  await win.loadFile(path.join(root, 'src/electron/renderer/index.html'));
  const js = source => win.webContents.executeJavaScript(source);
  const find = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const available = selector => '(element => Boolean(element?.checkVisibility() && !element.closest("[inert]") && !element.disabled && element.getAttribute("aria-disabled") !== "true"))(' + find(selector) + ')';
  async function waitFor(condition, label) {
    for (let i = 0; i < 100; i++) {
      if (await js(condition)) return;
      await pause(30);
    }
    const page = await js('({settings: isSettingsPanelOpen(), limits: state.settingsSections?.limits, provider: state.limitProviderSettingsExpanded, bridge: Boolean(window.tokenMonitor.agySwitcher)})');
    throw new Error('Timed out waiting for ' + label + ' ' + JSON.stringify(page) + (errors[0] ? ' (' + errors[0] + ')' : ''));
  }
  const click = async selector => {
    await waitFor(available(selector), selector);
    await js('(element => { element.focus({ preventScroll: true }); element.click(); })(' + find(selector) + ')');
  };
  const button = action => '#agySwitcherPanel [data-agy-action="' + action + '"]';
  const switchFor = id => button('switch') + '[data-agy-id="' + id + '"]';
  const dialog = '#agySwitcherPanel dialog[open]';

  await waitFor('state.stats?.periods?.today?.totalTokens === 42', 'app initialization');
  await click('#settingsButton');
  await click('[data-settings-section="limits"]');
  await click('.limit-provider-row[data-provider="antigravity"] .limit-provider-main');
  await waitFor('document.querySelectorAll("#agySwitcherPanel .agy-session-row").length === 9', '9 Orca account rows');

  // Verify no leftover saved-session controls exist.
  for (const removed of ['capture', 'rename', 'quota', 'clearQuota', 'remove', 'import']) {
    assert.equal(await js('Boolean(' + find(button(removed)) + ')'), false, 'no leftover ' + removed + ' control');
  }

  // Verify active marker only on first account and Switch on the other 8.
  assert.equal(await js('document.querySelectorAll("#agySwitcherPanel [data-agy-action=switch]").length'), 8);
  assert.equal(await js('Boolean(' + find(switchFor(fakeAccounts[0].id)) + ')'), false);
  assert.equal(await js(available(switchFor(fakeAccounts[1].id))), true);

  // Verify no horizontal overflow or clipped rows across all 9 accounts.
  const layout = await js(`(() => {
    const panel = document.querySelector('#agySwitcherPanel');
    const panelRect = panel.getBoundingClientRect();
    const rows = Array.from(panel.querySelectorAll('.agy-session-row'));
    const clipped = rows.filter(row => {
      const r = row.getBoundingClientRect();
      return r.height <= 0 || r.right > panelRect.right + 1 || row.scrollWidth > row.clientWidth + 1;
    }).length;
    return { rowCount: rows.length, scrollWidth: panel.scrollWidth, clientWidth: panel.clientWidth, clipped };
  })()`);
  assert.equal(layout.rowCount, 9);
  assert.equal(layout.scrollWidth <= layout.clientWidth + 1, true, 'AGY panel fits horizontally');
  assert.equal(layout.clipped, 0, 'no Orca account rows are clipped');

  // Verify process confirmation dialog: defaults to Cancel, Cancel keeps active unchanged, Confirm switches.
  await click(switchFor(fakeAccounts[1].id));
  await waitFor('Boolean(' + find(dialog) + '?.textContent?.includes("agy.exe"))', 'process warning');
  assert.equal(await js('document.activeElement === ' + find(button('cancel'))), true, 'process warning defaults focus to Cancel');
  await click(button('cancel'));
  await waitFor('!' + find(dialog), 'confirmation dismissed');
  assert.equal(activeId, fakeAccounts[0].id);

  await click(switchFor(fakeAccounts[1].id));
  await waitFor('Boolean(' + find(dialog) + ')', 'second process warning');
  await pause(400);
  await click(button('confirm'));
  await waitFor('!' + find(switchFor(fakeAccounts[1].id)) + ' && ' + available(switchFor(fakeAccounts[0].id)), 'second account active');
  assert.equal(activeId, fakeAccounts[1].id);

  // Verify Orca-unavailable state shows user-facing error and disables switching.
  orcaMode = 'stopped';
  await click(button('refresh'));
  await waitFor(find('#agySwitcherPanel') + '.textContent.includes("Orca is not running")', 'Orca unavailable message');
  assert.equal(await js('document.querySelectorAll("#agySwitcherPanel [data-agy-action=switch]").length'), 0);

  // Verify Orca-not-installed state hides the panel with no error text.
  orcaMode = 'notInstalled';
  await click(button('refresh'));
  await waitFor(find('#agySwitcherPanel') + '.hidden === true', 'AGY panel hidden when Orca not installed');

  assert.deepEqual(errors, [], 'unexpected renderer console errors');
  win.destroy();
  console.log('PASS AGY Orca UI smoke test (9 accounts, no clipped rows, no saved-session controls, process confirmation, Orca unavailable, Orca not installed)');
}

const deadline = setTimeout(() => {
  console.error('AGY renderer smoke test timed out');
  app.exit(1);
}, 35_000);
app.whenReady().then(smoke).then(() => {
  clearTimeout(deadline);
  app.exit(0);
}, error => {
  clearTimeout(deadline);
  console.error(error);
  app.exit(1);
});
