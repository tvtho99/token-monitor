'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { desktopSettings } = require('../fixtures/desktopSettings');

function readAccountOwnersAndMain() {
  const owners = ['codex', 'antigravity', 'mimo', 'cursor', 'opencode', 'thirdparty'];
  return owners.map(id => fs.readFileSync(path.join(__dirname, '../../src/electron/providers', id, 'accountService.js'), 'utf8')).join('\n')
    + '\n' + fs.readFileSync(path.join(__dirname, '../../src/electron/main.js'), 'utf8');
}


const root = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');

test('Antigravity settings keep quota account IPC separate from local AGY switching', () => {
  const html = read('src/electron/renderer/index.html');
  const app = read('src/electron/renderer/limits/providerOwners/antigravity.js') + '\n' + read('src/electron/renderer/app.js');
  const preload = read('src/electron/preload.js');
  const antigravityRenderer = app.slice(
    app.indexOf('function renderAntigravityStatus()'),
    app.indexOf('function setup()')
  );
  const antigravitySetup = app.slice(
    app.indexOf('async function startAntigravityLogin()'),
    app.indexOf(' return { state')
  );

  assert.match(html, /id="antigravityAccountGroup"/);
  assert.match(html, /id="antigravityAccountList" class="managed-account-list"/);
  assert.doesNotMatch(html, /id="antigravityAccountEmpty"/);
  assert.match(html, /id="antigravityAddAccountButton"/);
  assert.match(html, /id="antigravityCancelLoginButton"/);
  assert.match(html, /id="antigravityLoginUrlRow"/);
  assert.match(html, /id="antigravityLoginUrlInput"[^>]*readonly/);
  assert.match(html, /id="antigravityLoginUrlActions"/);
  assert.match(html, /id="antigravityOpenLoginUrlButton"/);
  assert.match(html, /id="antigravityCopyLoginUrlButton"/);
  assert.doesNotMatch(html, /settings\.antigravity\.(?:description|localAccountNote)/);
  assert.match(app, /function renderAntigravityStatus\(\)/);
  assert.match(app, /t\('settings\.antigravity\.notConfigured'\)/);
  assert.match(app, /if \(sources.length\) connection = limitProviderConnectionDetail\(/);
  assert.match(app, /moveLimitProviderLiveNode\(optionsInner, connection\)/);
  assert.match(app, /window\.tokenMonitor\.antigravity\.setAccountEnabled/);
  assert.match(app, /window\.tokenMonitor\.antigravity\.removeAccount/);
  // Several Antigravity accounts render as the shared group, by account count
  // rather than by a wrapper of their own — the page has no per-provider group
  // builders left, so the count phrase is the catalog's own.
  assert.match(app, /nodes\.push\(renderLimitProviderGroup\(id, label, visibleProviders, color\)\)/);
  assert.equal(require('../../src/electron/renderer/providers/volcengine/windows')({}).groupCountKey, 'settings.volcengine.nPlans');
  assert.match(antigravityRenderer, /TokenMonitorLegacyAccountList\.create/);
  assert.match(antigravityRenderer, /accountList\.update\(accounts, host\.localProviderStatuses\('antigravity'\)\)/);
  assert.match(antigravityRenderer, /remove: account => window\.tokenMonitor\.antigravity\.removeAccount\(account\.id\)/);
  const panel = read('src/electron/renderer/limits/accountSlotsPanel.js');
  assert.match(panel, /let confirmingRemove = false/);
  assert.match(panel, /if \(!confirmingRemove\)/);
  assert.match(antigravitySetup, /refreshStats\(\{ force: true \}\)\.catch\(\(\) => \{\}\)/);
  assert.doesNotMatch(antigravitySetup, /await refreshStats\(\{ force: true \}\);/);
  assert.doesNotMatch(antigravityRenderer, /managed-account-remove-label/);
  assert.match(html, /id="agySwitcherPanel"/);
  assert.match(preload, /ipcRenderer\.invoke\('agy-switcher:run', command, input\)/);
  assert.match(preload, /addAccount: \(\) => ipcRenderer\.invoke\('antigravity:addAccount'\)/);
  assert.match(preload, /openLoginUrl: \(\) => ipcRenderer\.invoke\('antigravity:openLoginUrl'\)/);
  assert.match(preload, /cancelLogin: \(\) => ipcRenderer\.invoke\('antigravity:cancelLogin'\)/);
  assert.match(preload, /ipcRenderer\.on\('antigravity:loginStatus', handler\)/);
});

test('Antigravity OAuth credentials remain in the main-process credential store', () => {
  const main = readAccountOwnersAndMain();
  const credentials = read('src/shared/credentialStore.js');

  assert.match(credentials, /readAntigravityCredential\(id/);
  assert.match(credentials, /\['providers', 'antigravity', 'accounts', accountId, 'credentials'\]/);
  assert.match(main, /antigravityManagedAccountsForCollector\(\)/);
  assert.match(main, /antigravityOAuth\.managedAccountsForCollector/);
  assert.match(main, /antigravityManagedAccounts: antigravityAccountsForRenderer\(\)/);
  assert.match(main, /normalizeAccountPatch\(patch, normalizedPatch\)/);
  const { normalizeAccountPatch } = require('../../src/electron/limits/accountSettings');
  const patch = { antigravityManagedAccounts: [{ id: 'private' }] };
  normalizeAccountPatch(patch, patch);
  assert.equal(Object.hasOwn(patch, 'antigravityManagedAccounts'), false);
  const app = read('src/electron/renderer/limits/providerOwners/antigravity.js') + '\n' + read('src/electron/renderer/app.js');
  const antigravityRenderer = app.slice(
    app.indexOf('function renderAntigravityStatus()'),
    app.indexOf('function setup()')
  );
  assert.doesNotMatch(antigravityRenderer, /accessToken|refreshToken|clientSecret|credentials/);
});

test('Antigravity account mutations rely on centralized settings rollback', () => {
  const main = readAccountOwnersAndMain();
  const antigravityHandlers = main.slice(
    main.indexOf('async function addAntigravityManagedAccount('),
    main.indexOf('function normalizeMimoManagedAccounts(value)')
  );

  assert.doesNotMatch(antigravityHandlers, /previousAccounts/);
  assert.match(main, /catch \(error\) \{\s+settings = previousSettings;/);
  assert.match(antigravityHandlers, /if \(previousCredential\) writeAntigravityCredential/);
  assert.match(antigravityHandlers, /else removeAntigravityCredential/);
});

test('Antigravity account copy is complete in every locale', () => {
  const i18n = read('src/electron/renderer/i18n.js');
  const { MESSAGES } = require('../../src/electron/renderer/i18n');
  for (const key of [
    'settings.antigravity.title',
    'settings.antigravity.notConfigured',
    'settings.antigravity.addAccount',
    'settings.antigravity.loginFailed',
    'settings.antigravity.verificationRequired',
    'settings.antigravity.verificationRequiredDetail'
  ]) {
    assert.equal(i18n.split(`'${key}'`).length - 1, 6, `${key} should exist in all bundled locales`);
  }
  for (const locale of Object.keys(MESSAGES)) {
    for (const suffix of ['auto', 'autoDesc', 'cli', 'cliDesc', 'oauth', 'oauthDesc', 'confirmAuto', 'confirmOauth', 'confirmAction']) {
      const key = `settings.limits.antigravityQuotaSource.${suffix}`;
      assert.ok(String(MESSAGES[locale][key] || '').trim(), `${locale} missing ${key}`);
    }
  }
});

test('Antigravity quota source defaults to CLI on fresh installs and upgrades', () => {
  const main = read('src/electron/main.js');
  const readFn = main.slice(main.indexOf('function readSettings('), main.indexOf('function writeSettingsToDisk('));
  const { normalizeAntigravityQuotaSource } = require('../../src/shared/providers/antigravity/quotaSource');

  assert.equal(desktopSettings().antigravityQuotaSource, 'cli');
  assert.match(readFn, /merged\.antigravityQuotaSource\s*=\s*normalizeAntigravityQuotaSource\(saved\.antigravityQuotaSource\);/);
  assert.match(readFn, /delete merged\.antigravityLocalLimitsEnabled;/);
  assert.doesNotMatch(readFn, /normalizeAntigravityQuotaSource\([^)]*,/);
  assert.equal(normalizeAntigravityQuotaSource(undefined), 'cli');
});

test('Antigravity Connection card embeds the quota source selector and confirms higher-risk switches inline', async () => {
  const vm = require('node:vm');
  const { LIMIT_PROVIDER_ACCOUNTS } = require('../../src/shared/limits/accounts');
  const { limitConnectionSourcesForRenderer } = require('../../src/electron/limits/accountSettings');
  const presentation = require('../../src/electron/renderer/limits/providerPresentation');
  const connectionPresentation = require('../../src/electron/renderer/limits/connectionPresentation');
  const { translate } = require('../../src/electron/renderer/i18n');
  const app = read('src/electron/renderer/app.js');
  const settingsDef = app.slice(
    app.indexOf('const LIMIT_PROVIDER_SETTINGS = {'),
    app.indexOf('function limitProviderSettingsRenderSignature(')
  );
  const connectionDef = app.slice(
    app.indexOf('function limitProviderConnectionDetail('),
    app.indexOf('// Single entry point for the provider options')
  );
  const byId = new Map();
  let focusedNode = null;
  const makeNode = (tag) => ({
    tag, className: '', children: [], dataset: {}, attributes: {}, textContent: '', value: '',
    listeners: {},
    set id(v) { this._id = v; if (v) byId.set(v, this); },
    get id() { return this._id || ''; },
    append(...children) { this.children.push(...children); },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    addEventListener(event, cb) { this.listeners[event] = cb; },
    querySelector(selector) {
      const cls = selector.startsWith('.') ? selector.slice(1) : '';
      const queue = [...this.children];
      while (queue.length) {
        const next = queue.shift();
        if (cls && String(next.className || '').split(/\s+/).includes(cls)) return next;
        if (Array.isArray(next.children)) queue.push(...next.children);
      }
      return null;
    },
    replaceWith() {},
    focus() { focusedNode = this; }
  });
  const saved = [];
  let localReadings = [];
  let liveLanes = new Set();
  let liveChangeHandler = null;
  let renderedPanel = null;
  const antigravitySources = LIMIT_PROVIDER_ACCOUNTS.find(entry => entry.id === 'antigravity').sources;
  const state = {
    settings: { limitConnectionSources: limitConnectionSourcesForRenderer() },
    antigravityQuotaSourcePending: ''
  };
  const renderCurrent = () => {
    byId.clear();
    renderedPanel = context.limitProviderConnectionDetail('antigravity', antigravitySources, localReadings);
    return renderedPanel;
  };
  const findNodes = (root, predicate) => {
    const out = [];
    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (predicate(node)) out.push(node);
      if (Array.isArray(node.children)) node.children.forEach(walk);
    };
    walk(root);
    return out;
  };
  const context = {
    state,
    currentLocale: () => 'en',
    t: (key, params) => translate('en', key, params),
    els: {
      limitProviderCheckboxes: {
        querySelector: (selector) => selector.includes('data-provider="antigravity"') ? renderedPanel : null
      }
    },
    enabledLimitProviderSet: () => new Set(['antigravity']),
    strictLocalProviderStatuses: () => localReadings,
    limitProviderPresentationApi: presentation,
    document: {
      body: { id: 'body' },
      get activeElement() { return focusedNode || this.body; },
      getElementById: (id) => byId.get(id) || null,
      createElement: makeNode
    },
    window: {
      TokenMonitorConnectionPresentation: connectionPresentation,
      TokenMonitorAccountSlotsPanel: {
        liveSourceIds: () => liveLanes,
        onLiveSourcesChange: (fn) => { liveChangeHandler = fn; }
      }
    },
    saveSettings: async (patch) => {
      saved.push({ ...patch });
      Object.assign(state.settings, patch);
      renderCurrent();
    },
    renderLimitProviderCheckboxes: () => renderCurrent()
  };
  vm.runInNewContext(`${settingsDef}\n${connectionDef}\nthis.LIMIT_PROVIDER_SETTINGS = LIMIT_PROVIDER_SETTINGS;\nthis.limitProviderConnectionDetail = limitProviderConnectionDetail;`, context);
  assert.equal(context.LIMIT_PROVIDER_SETTINGS.antigravity, undefined);

  // Initial unset card defaults to CLI only inside the Connection card with no duplicate description.
  renderCurrent();
  const initialSelect = byId.get('antigravityQuotaSourceSelect');
  assert.ok(initialSelect);
  assert.equal(initialSelect.value, 'cli');
  assert.deepEqual(initialSelect.children.map(o => o.value), ['cli', 'auto', 'oauth']);
  assert.deepEqual(initialSelect.children.map(o => o.dataset.selectDescription), [
    'settings.limits.antigravityQuotaSource.cliDesc',
    'settings.limits.antigravityQuotaSource.autoDesc',
    'settings.limits.antigravityQuotaSource.oauthDesc'
  ]);
  assert.equal(findNodes(renderedPanel, node => node.className === 'settings-item-desc').length, 0);
  assert.equal(byId.get('antigravityQuotaSourceConfirmButton'), undefined);

  // CLI -> Auto does not save yet; opens inline confirmation and Cancel reverts cleanly.
  initialSelect.value = 'auto';
  initialSelect.listeners.change();
  assert.equal(saved.length, 0);
  assert.equal(state.antigravityQuotaSourcePending, 'auto');
  assert.equal(byId.get('antigravityQuotaSourceSelect').value, 'cli');
  assert.ok(byId.get('antigravityQuotaSourceConfirmButton'));
  assert.ok(byId.get('antigravityQuotaSourceCancelButton'));
  assert.equal(findNodes(renderedPanel, node => node.className === 'limit-provider-confirm-notice')[0]?.attributes.role, 'alert');

  byId.get('antigravityQuotaSourceCancelButton').listeners.click();
  assert.equal(saved.length, 0);
  assert.equal(state.antigravityQuotaSourcePending, '');
  assert.equal(byId.get('antigravityQuotaSourceConfirmButton'), undefined);
  assert.equal(focusedNode, byId.get('antigravityQuotaSourceSelect'));

  // CLI -> Linked accounts only requires confirmation, and Confirm persists it.
  byId.get('antigravityQuotaSourceSelect').value = 'oauth';
  byId.get('antigravityQuotaSourceSelect').listeners.change();
  assert.equal(state.antigravityQuotaSourcePending, 'oauth');
  assert.equal(saved.length, 0);
  const confirmBtn = byId.get('antigravityQuotaSourceConfirmButton');
  focusedNode = confirmBtn;
  confirmBtn.listeners.click();
  await new Promise(setImmediate);
  assert.deepEqual(saved, [{ antigravityQuotaSource: 'oauth' }]);
  assert.equal(state.antigravityQuotaSourcePending, '');
  assert.equal(byId.get('antigravityQuotaSourceSelect').value, 'oauth');

  // OAuth -> Auto saves immediately without confirmation.
  byId.get('antigravityQuotaSourceSelect').value = 'auto';
  byId.get('antigravityQuotaSourceSelect').listeners.change();
  await new Promise(setImmediate);
  assert.deepEqual(saved.at(-1), { antigravityQuotaSource: 'auto' });

  // Auto -> OAuth requires confirmation before persisting, and live source updates
  // keep the selector and confirmation notice intact while swapping only the badge list.
  byId.get('antigravityQuotaSourceSelect').value = 'oauth';
  byId.get('antigravityQuotaSourceSelect').listeners.change();
  assert.equal(state.antigravityQuotaSourcePending, 'oauth');
  assert.equal(saved.length, 2);
  const noticeBefore = findNodes(renderedPanel, node => node.className === 'limit-provider-confirm-notice')[0];
  const selectBefore = byId.get('antigravityQuotaSourceSelect');
  let replacedListWith = null;
  const oldList = renderedPanel.querySelector('.connection-source-list');
  oldList.replaceWith = (nextList) => { replacedListWith = nextList; };
  liveLanes = new Set(['oauth']);
  liveChangeHandler('antigravity');
  assert.ok(replacedListWith);
  assert.equal(byId.get('antigravityQuotaSourceConfirmButton')?.textContent, translate('en', 'settings.limits.antigravityQuotaSource.confirmAction'));
  assert.equal(findNodes(renderedPanel, node => node.className === 'limit-provider-confirm-notice')[0], noticeBefore);
  assert.equal(findNodes(renderedPanel, node => node.id === 'antigravityQuotaSourceSelect')[0], selectBefore);
  assert.equal(context.limitProviderConnectionDetail('antigravity', antigravitySources, localReadings, renderedPanel), renderedPanel);

  // Auto -> CLI saves immediately without confirmation and clears pending confirmation.
  selectBefore.value = 'cli';
  selectBefore.listeners.change();
  await new Promise(setImmediate);
  assert.deepEqual(saved.at(-1), { antigravityQuotaSource: 'cli' });
  assert.equal(state.antigravityQuotaSourcePending, '');
  assert.equal(byId.get('antigravityQuotaSourceConfirmButton'), undefined);
  assert.equal(byId.get('antigravityQuotaSourceSelect').value, 'cli');
  assert.equal(findNodes(renderedPanel, node => node.className === 'settings-item-desc').length, 0);
});

test('leaving Antigravity disarms confirmation and reselecting the same mode restores it', async () => {
  const vm = require('node:vm');
  const { LIMIT_PROVIDER_ACCOUNTS } = require('../../src/shared/limits/accounts');
  const { limitConnectionSourcesForRenderer } = require('../../src/electron/limits/accountSettings');
  const connectionPresentation = require('../../src/electron/renderer/limits/connectionPresentation');
  const { translate } = require('../../src/electron/renderer/i18n');
  const app = read('src/electron/renderer/app.js');
  const expandDef = app.slice(
    app.indexOf('function setLimitProviderSettingsExpanded('),
    app.indexOf('// Provider-scoped options, rendered under their own row')
  );
  const connectionDef = app.slice(
    app.indexOf('function limitProviderConnectionDetail('),
    app.indexOf('// Single entry point for the provider options')
  );
  const signatureDef = app.slice(
    app.indexOf('const LIMIT_PROVIDER_SETTINGS = {'),
    app.indexOf('function limitProviderSettingsList(')
  );
  const byId = new Map();
  let removedNodes = 0;
  let renderedPanel = null;
  const antigravitySources = LIMIT_PROVIDER_ACCOUNTS.find(entry => entry.id === 'antigravity').sources;
  const makeNode = (tag) => ({
    tag, className: '', children: [], dataset: {}, attributes: {}, textContent: '', value: '',
    listeners: {},
    set id(v) { this._id = v; if (v) byId.set(v, this); },
    get id() { return this._id || ''; },
    append(...children) { this.children.push(...children); },
    setAttribute(k, v) { this.attributes[k] = String(v); },
    addEventListener(event, cb) { this.listeners[event] = cb; },
    querySelector(selector) { return findNode(this, selector); },
    replaceWith() {},
    remove() { this.removed = true; removedNodes++; },
    focus() {}
  });
  const saved = [];
  const state = {
    settings: { limitConnectionSources: limitConnectionSourcesForRenderer() },
    antigravityQuotaSourcePending: '',
    limitProviderSettingsExpanded: 'antigravity'
  };
  const findNode = (root, selector) => {
    const queue = root ? [root] : [];
    while (queue.length) {
      const node = queue.shift();
      if (node.removed) continue;
      if (node.className.split(' ').includes(selector.slice(1))) return node;
      if (Array.isArray(node.children)) queue.push(...node.children);
    }
    return null;
  };
  const context = {
    state,
    currentLocale: () => 'en',
    t: (key, params) => translate('en', key, params),
    els: {
      limitProviderCheckboxes: {
        querySelector: (selector) => selector.endsWith('.limit-provider-confirm-notice')
          ? findNode(renderedPanel, '.limit-provider-confirm-notice') : renderedPanel,
        querySelectorAll: () => []
      }
    },
    accountShellApi: { setDisclosureBody() {} },
    legacyAccountOwners: { antigravity: { syncSwitcherVisibility() {} } },
    enabledLimitProviderSet: () => new Set(['antigravity']),
    desktopLimitProviders: () => [{ id: 'antigravity' }],
    limitProviderOrderApi: { orderedLimitProviders: providers => providers },
    limitProviderUsageItemRows: () => [],
    strictLocalProviderStatuses: () => [],
    limitProviderQuery: () => '',
    document: {
      body: { id: 'body' },
      activeElement: null,
      getElementById: (id) => byId.get(id) || null,
      createElement: makeNode
    },
    window: {
      TokenMonitorConnectionPresentation: connectionPresentation,
      TokenMonitorAccountSlotsPanel: { liveSourceIds: () => new Set(), onLiveSourcesChange() {} }
    },
    saveSettings: async (patch) => {
      saved.push({ ...patch });
      Object.assign(state.settings, patch);
    },
    renderLimitProviderCheckboxes: () => {
      const signature = context.limitProviderSettingsRenderSignature({});
      if (state.limitProviderRenderSignature === signature) return;
      renderedPanel = context.limitProviderConnectionDetail('antigravity', antigravitySources, [], renderedPanel);
      state.limitProviderRenderSignature = signature;
    }
  };
  vm.runInNewContext(
    `${expandDef}\n${connectionDef}\n${signatureDef}`,
    context
  );

  for (const [nextTarget, pendingMode] of [['', 'auto'], ['codex', 'oauth']]) {
    state.limitProviderSettingsExpanded = 'antigravity';
    context.renderLimitProviderCheckboxes();
    byId.get('antigravityQuotaSourceSelect').value = pendingMode;
    byId.get('antigravityQuotaSourceSelect').listeners.change();
    assert.equal(state.antigravityQuotaSourcePending, pendingMode);
    const staleConfirm = byId.get('antigravityQuotaSourceConfirmButton');
    assert.ok(staleConfirm);
    const priorRemovals = removedNodes;

    context.setLimitProviderSettingsExpanded(nextTarget);
    assert.equal(state.antigravityQuotaSourcePending, '');
    assert.equal(removedNodes, priorRemovals + 1);

    staleConfirm.listeners.click();
    await new Promise(setImmediate);
    assert.equal(saved.length, 0);

    context.setLimitProviderSettingsExpanded('antigravity');
    byId.get('antigravityQuotaSourceSelect').value = pendingMode;
    byId.get('antigravityQuotaSourceSelect').listeners.change();
    const notice = findNode(renderedPanel, '.limit-provider-confirm-notice');
    assert.ok(notice, 'the confirmation should reappear without a readings update');
    assert.notEqual(byId.get('antigravityQuotaSourceConfirmButton'), staleConfirm);
    byId.get('antigravityQuotaSourceCancelButton').listeners.click();
  }
});

test('Antigravity settings use the device-specific key to rename and reorder the local CLI row', () => {
  const { create } = require('../../src/electron/renderer/limits/providerOwners/antigravity');
  const node = { classList: { add() {}, toggle() {} } };
  const settings = {};
  const cli = { source: 'cli', accountKey: 'cli-key', status: 'ok' };
  let local = [];
  let list, rows;
  const owner = create({
    initial: {}, document: { getElementById: () => node },
    window: { tokenMonitor: {}, TokenMonitorLegacyAccountList: {
      create(options) {
        list = options;
        return { update(accounts) { rows = accounts; } };
      }
    } },
    getSettings: () => settings, isSettingsSurfaceVisible: () => true,
    getAccountContext: () => ({}),
    accountShellApi: { render() {} }, renderSettingsSummaries() {},
    localProviderStatuses: () => [cli], strictLocalProviderStatuses: () => local,
    t: key => key
  });
  owner.renderAntigravityStatus();
  owner.refreshReadings();
  assert.deepEqual(rows, []);
  local = [cli];
  owner.refreshReadings();
  const [row] = rows;
  assert.equal(row.accountKey, cli.accountKey);
  assert.equal(row.canPause, false);
  assert.equal(list.sourceLabel(row), 'settings.limits.sources.cli');

  assert.deepEqual(list.statusReading({ id: 'a', source: 'oauth' }, { status: 'ok' }), { status: 'disabled' });
  assert.deepEqual(list.statusReading({ id: 'local-cli', source: 'local-cli' }, { status: 'ok' }), { status: 'ok' });
  assert.deepEqual(list.statusReading({ id: 'r', source: 'remote' }, { status: 'ok' }), { status: 'ok' });

  settings.antigravityQuotaSource = 'cli';
  assert.deepEqual(list.statusReading({ id: 'a', source: 'oauth' }, undefined), { status: 'disabled' });
  assert.deepEqual(list.statusReading({ id: 'local-cli', source: 'local-cli' }, { status: 'ok' }), { status: 'ok' });
  assert.deepEqual(list.statusReading({ id: 'r', source: 'remote' }, { status: 'ok' }), { status: 'ok' });

  for (const mode of ['auto', 'oauth']) {
    settings.antigravityQuotaSource = mode;
    assert.equal(list.statusReading({ id: 'a', source: 'oauth' }, undefined), undefined);
    const unavailable = { status: 'unavailable' };
    assert.equal(list.statusReading({ id: 'a', source: 'oauth' }, unavailable), unavailable);
  }

  settings.antigravityQuotaSource = 'oauth';
  owner.refreshReadings();
  assert.deepEqual(rows, []);
});

test('Antigravity account service exposes transient login status and opens only the active login URL', async () => {
  const { createAntigravityAccountService } = require('../../src/electron/providers/antigravity/accountService');
  const opened = [];
  const statuses = [];
  let release;
  let hooks;
  let accounts = [];
  let savedCredential = null;
  const service = createAntigravityAccountService({
    getAntigravityManagedAccounts: () => accounts,
    setAntigravityManagedAccounts: (value) => { accounts = value; },
    getCredentialStore: () => ({
      readAntigravityCredential: () => savedCredential,
      writeAntigravityCredential: (_id, value) => { savedCredential = value; return true; }
    }),
    electronLimitsFetch: () => async () => {},
    openExternal: async (url) => { opened.push(url); },
    oauthLogin: async (options) => {
      hooks = options;
      options.onAuthUrl('https://accounts.google.com/o/oauth2/v2/auth?state=fixture');
      options.onBrowserOpenError(new Error('no browser'));
      await new Promise((resolve) => { release = resolve; });
      options.onAuthorized();
      return {
        identity: { email: 'user@example.com', name: 'User' },
        credential: { accessToken: 'a', refreshToken: 'r' }
      };
    },
    saveSettings() {},
    pushSettingsToRenderer() {},
    sendAntigravityAccountsPush() {},
    queueLimitInvalidation: async () => {}
  });
  assert.deepEqual(await service.openAntigravityLoginUrl(), { ok: false, errorCode: 'noActiveLogin' });
  const pending = service.addAntigravityManagedAccount({ onStatus: (payload) => statuses.push(payload) });
  await new Promise(setImmediate);
  assert.ok(hooks);
  assert.deepEqual(statuses, [
    { phase: 'authorize', loginUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=fixture' },
    { phase: 'authorize', loginUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=fixture', browserOpenFailed: true }
  ]);
  assert.deepEqual(await service.openAntigravityLoginUrl(), { ok: true });
  assert.deepEqual(opened, ['https://accounts.google.com/o/oauth2/v2/auth?state=fixture']);
  release();
  const result = await pending;
  assert.equal(result.ok, true);
  assert.deepEqual(statuses.at(-1), { phase: 'exchanging' });
  assert.deepEqual(await service.openAntigravityLoginUrl(), { ok: false, errorCode: 'noActiveLogin' });
});

test('Antigravity owner renders copyable OAuth URL, handles open/copy actions, and clears on exchanging', async () => {
  const { createDocument } = require('./accountOwnerDom.fixture.cjs');
  const { create } = require('../../src/electron/renderer/limits/providerOwners/antigravity');
  const legacyList = require('../../src/electron/renderer/limits/legacyAccountList');
  const accountShellApi = require('../../src/electron/renderer/limits/accountShell');
  const document = createDocument();
  const ids = [
    'antigravitySettingsToggle', 'antigravityAccountStatus', 'antigravityAccountList',
    'antigravityAccountErrorMessage', 'antigravityLoginStatus', 'antigravityAddAccountButton',
    'antigravityCancelLoginButton', 'antigravityLoginUrlRow', 'antigravityLoginUrlInput',
    'antigravityLoginUrlActions', 'antigravityOpenLoginUrlButton', 'antigravityCopyLoginUrlButton'
  ];
  const nodes = Object.fromEntries(ids.map((id) => {
    const node = document.createElement(id.endsWith('Input') ? 'input' : id.endsWith('Button') ? 'button' : 'div');
    node.id = id;
    document.root.append(node);
    return [id, node];
  }));
  let statusListener;
  let finishAdd;
  const copied = [];
  let openCalls = 0;
  let openResult = { ok: false, error: 'open failed' };
  const settings = { antigravityQuotaSource: 'auto', antigravityManagedAccounts: [] };
  const owner = create({
    document,
    initial: {},
    getSettings: () => settings,
    getAccountContext: () => ({ settings }),
    preserveScroll: fn => fn(),
    localProviderStatuses: () => [],
    strictLocalProviderStatuses: () => [],
    setAccountGroupExpanded() {},
    isSettingsSurfaceVisible: () => true,
    accountShellApi,
    t: key => key,
    renderSettingsSummaries() {},
    refreshStats: async () => {},
    copyToClipboard: (text, button) => { copied.push([text, button.id]); return true; },
    window: {
      TokenMonitorLegacyAccountList: legacyList,
      tokenMonitor: {
        antigravity: {
          accounts: async () => [],
          onAccounts() {},
          onLoginStatus: (cb) => { statusListener = cb; },
          addAccount: () => new Promise((resolve) => { finishAdd = resolve; }),
          openLoginUrl: async () => { openCalls += 1; return openResult; },
          cancelLogin: async () => true
        }
      }
    }
  });
  owner.setup();
  await new Promise(setImmediate);

  // Stale status while idle is ignored.
  statusListener({ phase: 'authorize', loginUrl: 'https://accounts.google.com/o/oauth2/v2/auth?state=stale' });
  assert.equal(nodes.antigravityLoginUrlInput.value, '');
  assert.equal(nodes.antigravityLoginUrlRow.classList.contains('hidden'), true);

  const pending = owner.startAntigravityLogin();
  const activeUrl = 'https://accounts.google.com/o/oauth2/v2/auth?state=live';
  statusListener({ phase: 'authorize', loginUrl: activeUrl, browserOpenFailed: true });
  assert.equal(nodes.antigravityLoginUrlRow.classList.contains('hidden'), false);
  assert.equal(nodes.antigravityLoginUrlActions.classList.contains('hidden'), false);
  assert.equal(nodes.antigravityLoginUrlInput.value, activeUrl);
  assert.equal(nodes.antigravityAccountErrorMessage.textContent, 'settings.common.openLoginUrlFailed');

  nodes.antigravityLoginUrlInput.click();
  assert.equal(nodes.antigravityLoginUrlInput.selectionStart, 0);
  assert.equal(nodes.antigravityLoginUrlInput.selectionEnd, activeUrl.length);

  await nodes.antigravityCopyLoginUrlButton.click();
  assert.deepEqual(copied, [[activeUrl, 'antigravityCopyLoginUrlButton']]);

  await nodes.antigravityOpenLoginUrlButton.click();
  assert.equal(openCalls, 1);
  assert.equal(nodes.antigravityAccountErrorMessage.textContent, 'open failed');

  openResult = { ok: true };
  owner.state.antigravityAccountError = 'settings.common.openLoginUrlFailed';
  await nodes.antigravityOpenLoginUrlButton.click();
  assert.equal(openCalls, 2);
  assert.equal(nodes.antigravityAccountErrorMessage.textContent, '');

  statusListener({ phase: 'authorize', loginUrl: activeUrl, browserOpenFailed: true });
  statusListener({ phase: 'exchanging' });
  assert.equal(nodes.antigravityLoginUrlRow.classList.contains('hidden'), true);
  assert.equal(nodes.antigravityLoginUrlInput.value, '');
  assert.equal(nodes.antigravityAccountErrorMessage.textContent, '');

  finishAdd({ ok: true, accounts: [] });
  await pending;
  assert.equal(owner.state.antigravityLoginUrl, '');
});

test('Antigravity rows redraw their switch action when the AGY switcher state changes', () => {
  const { createDocument } = require('./accountOwnerDom.fixture.cjs');
  const { create } = require('../../src/electron/renderer/limits/providerOwners/antigravity');
  const document = createDocument();
  for (const id of ['agySwitcherPanel', 'antigravityAccountStatus', 'antigravityAccountList',
    'antigravityAccountErrorMessage', 'antigravityLoginStatus', 'antigravityAddAccountButton', 'antigravityCancelLoginButton']) {
    const node = document.createElement('div');
    node.id = id;
    document.root.append(node);
  }
  const settings = {
    antigravityQuotaSource: 'auto',
    antigravityManagedAccounts: [{ id: 'a', accountKey: 'key-a', accountEmail: 'a@example.test', enabled: true }]
  };
  let switcherOptions;
  let active = false;
  const owner = create({
    document, initial: {}, getSettings: () => settings, getAccountContext: () => ({ settings }), preserveScroll: fn => fn(),
    localProviderStatuses: () => [], strictLocalProviderStatuses: () => [], setAccountGroupExpanded() {},
    isSettingsSurfaceVisible: () => true, accountShellApi: require('../../src/electron/renderer/limits/accountShell'),
    t: key => key, renderSettingsSummaries() {},
    window: {
      TokenMonitorLegacyAccountList: require('../../src/electron/renderer/limits/legacyAccountList'),
      TokenMonitorAgySwitcher: { create(options) {
        switcherOptions = options;
        return { sync() {}, busy: () => false, inlineAction: () => (active ? { current: true, label: 'active' } : null) };
      } },
      tokenMonitor: { agySwitcher: { run() {} }, antigravity: {} }
    }
  });
  owner.renderAntigravityStatus();
  const row = () => document.getElementById('antigravityAccountList').querySelector('.slot-row');
  assert.equal(row().classList.contains('is-current'), false);
  active = true;
  switcherOptions.onChange();
  assert.equal(row().classList.contains('is-current'), true);
});
