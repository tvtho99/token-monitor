'use strict';
(function expose(root, factory) {
 if (typeof module === 'object' && module.exports) module.exports = { create: factory };
 if (root) root.TokenMonitorAntigravityAccountOwner = { create: factory };
})(typeof window !== 'undefined' ? window : null, /**
 * @param {{document: Document, window: Window & any, initial: object,
 * getSettings: () => object, getAccountContext: () => object,
 * preserveScroll: Function, localProviderStatuses: Function, [capability: string]: any}} host
 * Named host callbacks compose provider state with shared settings publication.
 * The owner retains login/cancellation and editor generations across repaints.
 */ function create(host) {
 let accountList;
 // Host exposes named capabilities, never the application state object.
 const { document, window, setAccountGroupExpanded, isSettingsSurfaceVisible, accountShellApi, t, renderSettingsSummaries, refreshStats, copyToClipboard } = host;
 const state = {antigravityAccountError: host.initial.antigravityAccountError, antigravitySignInBusy: host.initial.antigravitySignInBusy, antigravityLoginUrl: host.initial.antigravityLoginUrl || '', antigravityAccountExpanded: host.initial.antigravityAccountExpanded};
 async function copyLoginUrl(url, button) {
   if (!url) return false;
   if (typeof copyToClipboard === 'function') return Boolean(await copyToClipboard(url, button));
   try {
     if (window.tokenMonitor.copyText) await window.tokenMonitor.copyText(url);
     else if (window.navigator?.clipboard?.writeText) await window.navigator.clipboard.writeText(url);
     else return false;
     return true;
   } catch (_) {
     return false;
   }
 }
 Object.defineProperty(state, 'settings', { get: host.getSettings });
 const isCliOnly = () => (state.settings?.antigravityQuotaSource || 'cli') === 'cli';
 const agyPanel = document.getElementById('agySwitcherPanel');
 const switcher = agyPanel && window.tokenMonitor.agySwitcher && window.TokenMonitorAgySwitcher?.create({
   document, container: agyPanel, t, getLocale: host.getLocale, getSettings: host.getSettings,
   run: (command, input) => window.tokenMonitor.agySwitcher.run(command, input),
   isVisible: () => isSettingsSurfaceVisible() && agyPanel.isConnected && !agyPanel.closest('.hidden'),
   onChange: () => refreshReadings()
 });
function setAntigravityAccountExpanded(expanded) {
  setAccountGroupExpanded('antigravity', expanded, 'antigravityAccountExpanded');
  switcher?.sync();
}

function renderAntigravityStatus() {
  switcher?.sync();
  if (!isSettingsSurfaceVisible()) return;
  const statusEl = document.getElementById('antigravityAccountStatus');
  const listEl = document.getElementById('antigravityAccountList');
  const errorEl = document.getElementById('antigravityAccountErrorMessage');
  const statusMessage = document.getElementById('antigravityLoginStatus');
  const addButton = document.getElementById('antigravityAddAccountButton');
  const cancelButton = document.getElementById('antigravityCancelLoginButton');
  if (!statusEl || !listEl || !errorEl || !addButton || !cancelButton) return;
  accountShellApi.render({
    error: errorEl,
    errorText: state.antigravityAccountError,
    progress: statusMessage,
    progressText: state.antigravitySignInBusy ? t('settings.antigravity.loginStatus') : ''
  });
  addButton.classList.add('hidden');
  addButton.disabled = state.antigravitySignInBusy;
  addButton.textContent = t(state.antigravitySignInBusy
    ? 'settings.antigravity.waitingForGoogle'
    : 'settings.antigravity.addAccount');
  cancelButton.classList.toggle('hidden', !state.antigravitySignInBusy);
  const urlRow = document.getElementById('antigravityLoginUrlRow');
  const urlInput = document.getElementById('antigravityLoginUrlInput');
  const urlActions = document.getElementById('antigravityLoginUrlActions');
  const openUrlButton = document.getElementById('antigravityOpenLoginUrlButton');
  const copyUrlButton = document.getElementById('antigravityCopyLoginUrlButton');
  const hasLoginUrl = Boolean(state.antigravitySignInBusy && state.antigravityLoginUrl);
  const nextLoginUrl = hasLoginUrl ? state.antigravityLoginUrl : '';
  if (urlRow) urlRow.classList.toggle('hidden', !hasLoginUrl);
  if (urlInput && urlInput.value !== nextLoginUrl) urlInput.value = nextLoginUrl;
  if (urlActions) urlActions.classList.toggle('hidden', !hasLoginUrl);
  if (openUrlButton) openUrlButton.classList.toggle('hidden', !hasLoginUrl);
  if (copyUrlButton) copyUrlButton.classList.toggle('hidden', !hasLoginUrl);

  if (!accountList) accountList = window.TokenMonitorLegacyAccountList.create({
      sourceLabel: account => t(['orca', 'opencode', 'pi'].includes(account.source)
        ? `settings.limits.sources.${account.source}`
        : account.source === 'local-cli' ? 'settings.limits.sources.cli' : 'settings.limits.sources.oauth'),
      editor: { retryAvailable: () => Boolean(state.antigravityAccountError), isOpen: () => state.antigravitySignInBusy || Boolean(state.antigravityAccountError), allowBusyCancel: true, nodes: ['antigravityLoginStatus', 'antigravityLoginUrlRow', 'antigravityLoginUrlActions', 'antigravityAccountErrorMessage', 'antigravityCancelLoginButton'], cancel: () => { if (state.antigravitySignInBusy) document.getElementById('antigravityCancelLoginButton')?.click(); else { state.antigravityAccountError = ''; renderAntigravityStatus(); } } },
    document, provider: 'antigravity', label: host.providerLabel || 'Antigravity', add: startAntigravityLogin, hideAdd: isCliOnly, container: listEl, t, bridge: window.tokenMonitor,
    getContext: host.getAccountContext, preserveScroll: host.preserveScroll,
    enabled: (account, value) => window.tokenMonitor.antigravity.setAccountEnabled(account.id, value),
    remove: account => window.tokenMonitor.antigravity.removeAccount(account.id),
    inlineAction: switcher?.inlineAction ? ((account, name) => ['orca', 'opencode', 'pi'].includes(account.source) ? null : switcher.inlineAction(account, name)) : undefined,
    detailText: account => ['orca', 'opencode', 'pi'].includes(account.source) ? t(`settings.limits.sources.${account.source}`) : '',
    setTooltip: host.setDetailTooltip && ((element, entries) => host.setDetailTooltip(element, entries, { centered: true })),
    changed: result => { if (result.accounts) state.settings.antigravityManagedAccounts = result.accounts; },
    refresh: renderAntigravityStatus, busy: () => state.antigravitySignInBusy || switcher?.busy(),
    statusReading: (account, reading) => (
      account.source !== 'local-cli' && !['orca', 'opencode', 'pi'].includes(account.source) && account.source !== 'remote'
        && isCliOnly()
        ? { status: 'disabled' }
        : reading
    ),
    status: { element: () => document.getElementById('antigravityAccountStatus'), empty: () => t('settings.antigravity.notConfigured') }
  });
  refreshReadings();
  renderSettingsSummaries();
}

function refreshReadings() {
  if (!accountList) return;
  const accounts = [...(state.settings?.antigravityManagedAccounts || [])];
  const localReadings = host.strictLocalProviderStatuses('antigravity');
  const cli = state.settings?.antigravityQuotaSource !== 'oauth'
    && localReadings.find(row => row.source === 'cli' && row.accountKey);
  if (cli) {
    const index = accounts.findIndex(account => account.accountKey === cli.accountKey);
    if (index >= 0) {
      // The CLI is live even when polling the saved OAuth credential is paused.
      const saved = accounts[index];
      accounts[index] = { ...saved, source: 'local-cli', enabled: true, managedEnabled: saved.enabled !== false };
    } else {
      accounts.push({
        id: 'local-cli', source: 'local-cli', accountKey: cli.accountKey, enabled: true,
        accountName: t('settings.sync.panel.thisDevice'), canPause: false, removable: false
      });
    }
  }
  const representedKeys = new Set(accounts.map(account => account.accountKey).filter(Boolean));
  for (const row of localReadings) {
    if (!['orca', 'opencode', 'pi'].includes(row.sourceDetail) || !row.accountKey || representedKeys.has(row.accountKey)) continue;
    representedKeys.add(row.accountKey);
    accounts.push({
      id: `${row.sourceDetail}:${row.accountKey}`,
      source: row.sourceDetail,
      sourceName: t(`settings.limits.sources.${row.sourceDetail}`),
      accountKey: row.accountKey,
      accountEmail: row.accountEmail || '',
      enabled: true,
      canPause: false,
      removable: false
    });
  }
  accountList.update(accounts, host.localProviderStatuses('antigravity'));
}
async function startAntigravityLogin() {
  if (state.antigravitySignInBusy || isCliOnly()) return;
  state.antigravitySignInBusy = true;
  state.antigravityLoginUrl = '';
  state.antigravityAccountError = '';
  renderAntigravityStatus();
  let result;
  try {
    result = await window.tokenMonitor.antigravity.addAccount();
  } catch (error) {
    result = { ok: false, error: error.message };
  } finally {
    state.antigravitySignInBusy = false;
    state.antigravityLoginUrl = '';
  }
  if (!result?.ok && result?.errorCode !== 'cancelled') {
    const errorKeys = {
      OAUTH_CLIENT_NOT_FOUND: 'settings.antigravity.oauthClientMissing',
      TIMEOUT: 'settings.antigravity.loginTimeout',
      STATE_MISMATCH: 'settings.antigravity.loginStateMismatch',
      credentialStorageUnavailable: 'settings.antigravity.credentialStorageUnavailable',
      loginInProgress: 'settings.antigravity.loginInProgress'
    };
    state.antigravityAccountError = errorKeys[result?.errorCode]
      ? t(errorKeys[result.errorCode])
      : result?.error || t('settings.antigravity.loginFailed');
  } else if (result?.ok) {
    state.antigravityAccountError = '';
    state.settings.antigravityManagedAccounts = result.accounts || [];
    // Match the Codex account flow: the account is connected as soon as its
    // credential is stored. Quota onboarding and refresh continue in the
    // background instead of leaving the login button visually busy.
    refreshStats({ force: true }).catch(() => {});
  }
  renderAntigravityStatus();

}
function setup() {
  const antigravityToggle = document.getElementById('antigravitySettingsToggle');
  if (antigravityToggle && window.tokenMonitor.antigravity) {
    antigravityToggle.addEventListener('click', () => {
      setAntigravityAccountExpanded(!state.antigravityAccountExpanded);
    });
    setAntigravityAccountExpanded(false);
    renderAntigravityStatus();

    window.tokenMonitor.antigravity.onAccounts((accounts) => {
      state.settings.antigravityManagedAccounts = accounts || [];
      renderAntigravityStatus();
      void switcher?.refresh();
    });
    window.tokenMonitor.antigravity.accounts().then((accounts) => {
      state.settings.antigravityManagedAccounts = accounts || [];
      renderAntigravityStatus();
    }).catch(() => {});


    window.tokenMonitor.antigravity.onLoginStatus?.((status) => {
      if (!status || !state.antigravitySignInBusy) return;
      if (status.phase === 'exchanging') {
        state.antigravityLoginUrl = '';
        if (state.antigravityAccountError === t('settings.common.openLoginUrlFailed')) {
          state.antigravityAccountError = '';
        }
        renderAntigravityStatus();
        return;
      }
      if (status.phase !== 'authorize') return;
      state.antigravityLoginUrl = String(status.loginUrl || '');
      if (status.browserOpenFailed) {
        state.antigravityAccountError = t('settings.common.openLoginUrlFailed');
      }
      renderAntigravityStatus();
    });

    const loginUrlInput = document.getElementById('antigravityLoginUrlInput');
    loginUrlInput?.addEventListener('focus', () => loginUrlInput.select?.());
    loginUrlInput?.addEventListener('click', () => loginUrlInput.select?.());

    document.getElementById('antigravityOpenLoginUrlButton')?.addEventListener('click', async () => {
      if (!state.antigravitySignInBusy || !state.antigravityLoginUrl) return;
      let result;
      try {
        result = await window.tokenMonitor.antigravity.openLoginUrl?.();
      } catch (error) {
        result = { ok: false, error: error?.message };
      }
      if (!state.antigravitySignInBusy) return;
      if (!result?.ok) {
        state.antigravityAccountError = result?.error || t('settings.common.openLoginUrlFailed');
        renderAntigravityStatus();
      } else if (state.antigravityAccountError === t('settings.common.openLoginUrlFailed')) {
        state.antigravityAccountError = '';
        renderAntigravityStatus();
      }
    });

    const copyUrlButton = document.getElementById('antigravityCopyLoginUrlButton');
    copyUrlButton?.addEventListener('click', () => {
      if (state.antigravityLoginUrl) void copyLoginUrl(state.antigravityLoginUrl, copyUrlButton);
    });

    document.getElementById('antigravityCancelLoginButton').addEventListener('click', async () => {
      await window.tokenMonitor.antigravity.cancelLogin();
      // The add request owns busy until its cancellation and cleanup settle.
      renderAntigravityStatus();
    });
  }


}
 return { state, setAntigravityAccountExpanded, renderAntigravityStatus, refreshReadings, syncSwitcherVisibility: () => switcher?.sync(), startAntigravityLogin, setup };
});
