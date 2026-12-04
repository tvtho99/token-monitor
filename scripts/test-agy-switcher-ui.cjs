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
    ...require('../src/electron/macBackdropMode'),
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
const savedAccounts = [];
const commands = [];

function runAgySwitcher(_event, command, input) {
  commands.push({ command, input });
  const status = () => ({ ok: true, accounts: [...savedAccounts], liveEmail: activeEmail });
  if (command === 'status') return status();
  if (command === 'capture') {
    const account = fakeAccounts.find(entry => entry.email === activeEmail);
    assert.deepEqual(input, {});
    assert.equal(savedAccounts.some(entry => entry.id === account.id), false);
    savedAccounts.push({ ...account, label: account.email, plan: null });
    return status();
  }
  if (command === 'switch') {
    const target = savedAccounts.find(account => account.id === input.id);
    assert.ok(target, 'switch target is a saved session');
    if (target.id === 'alpha') {
      if (!input.confirmationId) {
        return {
          ok: false, code: 'blocked', blockers: [{ pid: 1234, name: 'agy.exe' }],
          confirmationId: 'close-agy-for-alpha'
        };
      }
      assert.equal(input.confirmationId, 'close-agy-for-alpha');
    } else {
      assert.equal(input.confirmationId, undefined);
    }
    activeEmail = target.email;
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
  const button = action => '#agySwitcherPanel [data-agy-action="' + action + '"]';
  const slot = id => '.slot-row[data-slot-id="oauth-' + id + '"]';
  const active = id => slot(id) + ' .slot-current-label';
  const switchButton = id => slot(id) + ' .slot-inline-action';
  const dialog = '#agySwitcherPanel dialog[open]';

  async function saveSession(account) {
    await click(button('capture'));
    assert.equal(await js('Boolean(' + find(dialog) + ')'), false, 'capture opens no dialog');
    await waitFor('Boolean(' + find(button('rename') + '[data-agy-id="' + account.id + '"]') + ')', 'saved session for ' + account.id);
    assert.equal(await js('Boolean(' + find(dialog) + ')'), false, 'capture leaves no dialog open');
  }

  await waitFor('state.stats?.periods?.today?.totalTokens === 42', 'app initialization');
  await click('#settingsButton');
  await click('[data-settings-section="limits"]');
  await click('.limit-provider-row[data-provider="antigravity"] .limit-provider-main');
  await waitFor(available(button('capture')), 'AGY management actions');
  assert.equal(await js(available(switchButton('beta'))), false, 'switch requires a saved session');
  assert.equal(await js('Boolean(' + find(button('import')) + ')'), false, 'AGY has no import action');

  await saveSession(fakeAccounts[0]);
  activeEmail = fakeAccounts[1].email; // Model a native sign-in while Settings still displays the first account.
  assert.equal(await js(available(active('alpha'))), true);
  await saveSession(fakeAccounts[1]);
  await waitFor(available(active('beta')) + ' && ' + available(switchButton('alpha')), 'second native sign-in');
  assert.deepEqual(commands.filter(call => call.command === 'capture').map(call => call.input), [{}, {}]);
  assert.deepEqual(savedAccounts.map(account => account.email), fakeAccounts.map(account => account.email));
  assert.doesNotMatch(await js(find('#agySwitcherPanel') + '.textContent'), /Google AI Pro|Google AI Ultra/);
  assert.equal(await js('document.querySelectorAll("#antigravityAccountList .slot-row").length'), 2);
  assert.equal(await js('document.querySelectorAll("#agySwitcherPanel .agy-session-row").length'), 2);
  assert.equal(await js('(() => { const panel = document.querySelector("#agySwitcherPanel"); return panel.scrollWidth <= panel.clientWidth + 1; })()'), true, 'AGY panel fits the widget');

  await click(switchButton('alpha'));
  await waitFor('Boolean(' + find(dialog) + '?.textContent?.includes("agy.exe"))', 'process warning');
  assert.equal(await js('document.activeElement === ' + find(button('cancel'))), true, 'process warning initially focuses Cancel');
  await click(button('cancel'));
  await waitFor('!' + find(dialog), 'confirmation dismissed');
  assert.equal(commands.filter(call => call.command === 'switch').length, 1);
  assert.equal(activeEmail, fakeAccounts[1].email);
  assert.equal(await js(available(active('beta'))), true);

  await click(switchButton('alpha'));
  await waitFor('Boolean(' + find(dialog) + ')', 'second process warning');
  await pause(400);
  await click(button('confirm'));
  await waitFor(available(active('alpha')), 'switched to the first account');
  assert.equal(activeEmail, fakeAccounts[0].email);
  await click(switchButton('beta'));
  await waitFor(available(active('beta')), 'switched back to the second account');
  assert.deepEqual(commands.filter(call => call.command === 'switch').map(call => call.input.id), ['alpha', 'alpha', 'alpha', 'beta']);
  assert.equal(activeEmail, fakeAccounts[1].email);
  assert.deepEqual(errors, [], 'unexpected renderer console errors');
  win.destroy();
  console.log('PASS AGY one-click capture without refresh or a dialog, process-warning cancel and confirm, switching both directions, and panel fit');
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
