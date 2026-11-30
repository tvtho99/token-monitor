'use strict';

// Real Electron renderer and preload, with a disposable profile and synthetic IPC.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { setTimeout: pause } = require('node:timers/promises');
const { contentSecurityPolicyForRequest } = require('../src/electron/contentSecurityPolicy');

if (process.platform !== 'win32') throw new Error('Run the AGY Switcher smoke test on Windows.');

const root = path.join(__dirname, '..');
const scratch = mkdtempSync(path.join(os.tmpdir(), 'tm-agy-ui-'));
app.setPath('userData', scratch);
app.setPath('sessionData', scratch);
app.disableHardwareAcceleration();

function settingsDefaults() {
  const source = readFileSync(path.join(root, 'src/electron/main.js'), 'utf8');
  const fn = source.slice(source.indexOf('function defaultSettings()'), source.indexOf('\nfunction normalizeCollectionMode('));
  return vm.runInNewContext(fn + ';defaultSettings()', {
    process: { env: {} }, HUB_DEFAULT_PORT: 17321, HOME_LIMIT_ACCOUNT_COUNT_DEFAULT: 3,
    ...require('../src/shared/limits/collector'), ...require('../src/shared/currency'),
    ...require('../src/shared/trayLayout'), ...require('../src/shared/clientTracking'),
    ...require('../src/electron/syncUploadScheduler'), ...require('../src/electron/syncContentRuntime'),
    ...require('../src/electron/renderer/viewDisplayPreferences'), ...require('../src/electron/renderer/homeModulePreferences'),
    ...require('../src/electron/limits/accountSettings'),
    fontSettingsApi: require('../src/shared/fontSettings'), pluginPlacements: require('../src/shared/plugins/placements'),
    normalizeHistoryIntervalMs: () => 60000, defaultDeviceId: () => 'fixture', defaultLimitProviderOrder: () => ''
  });
}

const fakeAccounts = [
  { id: 'alpha', email: 'alpha@example.test', label: 'Alpha', plan: 'pro', resetAt: null, lastUsedAt: null },
  { id: 'beta', email: 'beta@example.test', label: 'Beta', plan: 'ultra', resetAt: null, lastUsedAt: null }
];
const oauthAccounts = fakeAccounts.map(({ id, email, label }) => ({
  id: 'oauth-' + id, accountKey: 'antigravity:' + id, accountEmail: email, accountName: label, enabled: true
}));
let activeEmail = fakeAccounts[0].email;
let savedAccounts = [];
const commands = [];

function runAgySwitcher(_event, command, input) {
  commands.push({ command, input });
  const status = () => ({ ok: true, accounts: savedAccounts, liveEmail: activeEmail });
  if (command === 'status') return status();
  if (command === 'import') {
    const existing = savedAccounts.length;
    savedAccounts = fakeAccounts;
    return { ...status(), importSummary: { imported: 2 - existing, existing, skipped: 0 } };
  }
  if (command === 'switch') {
    assert.equal(input.id, 'beta');
    if (!input.confirmationId) {
      return {
        ok: false, code: 'blocked', blockers: [{ pid: 1234, name: 'agy.exe' }],
        confirmationId: 'close-agy-for-beta'
      };
    }
    assert.equal(input.confirmationId, 'close-agy-for-beta');
    activeEmail = fakeAccounts[1].email;
    return status();
  }
  throw new Error('Unexpected AGY command ' + command);
}

async function smoke() {
  let settings = {
    ...settingsDefaults(), language: 'en', systemGlass: false, reduceMotion: 'on',
    antigravityManagedAccounts: oauthAccounts, limitProviders: 'antigravity', limitProviderOrder: 'antigravity'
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
    'antigravity:accounts': () => oauthAccounts,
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
    const page = await js('({settings: isSettingsPanelOpen(), limits: state.settingsSections?.limits, provider: state.limitProviderSettingsExpanded, rows: Array.from(document.querySelectorAll(".limit-provider-row"), row => ({id: row.dataset.provider, visibility: row.checkVisibility(), class: row.className})), bridge: Boolean(window.tokenMonitor.agySwitcher)})');
    throw new Error('Timed out waiting for ' + label + ' ' + JSON.stringify(page) + (errors[0] ? ' (' + errors[0] + ')' : ''));
  }
  const click = async selector => {
    await waitFor(available(selector), selector);
    await js('(element => { element.focus({ preventScroll: true }); element.click(); })(' + find(selector) + ')');
  };
  const button = action => '[data-agy-action="' + action + '"]';
  const slot = id => '.slot-row[data-slot-id="oauth-' + id + '"]';
  const active = id => slot(id) + ' .slot-current-label';
  const betaSwitch = slot('beta') + ' .slot-inline-action';
  const dialog = 'dialog[open]';

  await waitFor('state.stats?.periods?.today?.totalTokens === 42', 'app initialization');
  await click('#settingsButton');
  await click('[data-settings-section="limits"]');
  await click('.limit-provider-row[data-provider="antigravity"] .limit-provider-main');
  await waitFor(available(button('import')), 'AGY management actions');
  assert.equal(await js(available(betaSwitch)), false, 'switch requires an imported session');

  await click(button('import'));
  await waitFor(available(betaSwitch) + ' && ' + available(active('alpha')), 'both imported accounts');
  assert.equal(await js('document.querySelectorAll("#antigravityAccountList .slot-row").length'), 2);
  assert.equal(commands.filter(call => call.command === 'import').length, 1);
  assert.equal(await js('(() => { const panel = document.querySelector("#agySwitcherPanel"); return panel.scrollWidth <= panel.clientWidth + 1; })()'), true, 'AGY panel fits the widget');

  await click(betaSwitch);
  await waitFor('Boolean(' + find(dialog) + '?.textContent?.includes("agy.exe"))', 'process warning');
  assert.equal(await js('document.activeElement === ' + find(button('cancel'))), true, 'process warning initially focuses Cancel');
  await click(button('cancel'));
  await waitFor('!' + find(dialog), 'confirmation dismissed');
  assert.equal(commands.filter(call => call.command === 'switch').length, 1);
  assert.equal(activeEmail, fakeAccounts[0].email);
  assert.equal(await js(available(active('alpha'))), true);

  await click(betaSwitch);
  await waitFor('Boolean(' + find(dialog) + ')', 'second process warning');
  await pause(400);
  await click(button('confirm'));
  await waitFor(available(active('beta')), 'updated active account');
  assert.equal(commands.filter(call => call.command === 'switch').length, 3);
  assert.equal(activeEmail, fakeAccounts[1].email);
  assert.equal(await js(available(active('alpha'))), false);
  assert.deepEqual(errors, [], 'unexpected renderer console errors');
  win.destroy();
  console.log('PASS AGY import, process-warning cancel and confirm, active account, and panel fit');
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
