'use strict';

(function expose(root, factory) {
  const api = { create: factory };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorEdgeDockAgySwitcher = api;
})(typeof window !== 'undefined' ? window : null, function create({ document, t, sameAccount, readStatus, switchAccount, requestRender }) {
  let visit = null;
  let revision = 0;
  let statusRequested = false;
  let pending = '';
  let accounts = [];
  let notice = '';

  const tr = (key, values) => t('settings.agy.' + key, values);
  function setVisit(key, placed) {
    if (visit !== key) {
      visit = key;
      revision++;
      statusRequested = false;
      pending = '';
      accounts = [];
      notice = '';
    }
    // Main authorizes status only once the detail is visible.
    if (visit && placed && !statusRequested) {
      statusRequested = true;
      void operate('status', readStatus);
    }
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function button(action, text, click) {
    const node = el('button', 'edge-dock-agy-button', text);
    node.type = 'button';
    node.dataset.agyAction = action;
    node.addEventListener('click', click);
    return node;
  }

  function focus(id) {
    document.getElementById(id)?.focus({ preventScroll: true });
  }

  function errorMessage(result) {
    const code = result?.code === 'switchFailed' ? (result.rolledBack ? 'restored' : 'recoveryFailed') : result?.code;
    const message = code ? tr(code) : '';
    return !message || message === 'settings.agy.' + code ? tr('unexpected') : message;
  }

  async function operate(kind, run, accountId) {
    const operation = revision;
    notice = '';
    pending = kind;
    if (kind === 'switch') requestRender();
    let result;
    try { result = await run(); } catch { /* Render the standard error without exposing IPC details. */ }
    if (operation !== revision) return;
    if (kind === 'switch' && ['metadataAfterSwitch', 'switchFailed'].includes(result?.code)) {
      let live;
      try { live = await readStatus(); } catch { /* The original switch error remains visible. */ }
      if (operation !== revision) return;
      accounts = live?.ok === true ? dockRecords(live.accounts) : [];
    }
    pending = '';
    if (result?.ok === true) {
      accounts = dockRecords(result.accounts);
      notice = kind === 'switch' ? tr('switched') : '';
    } else if (result?.code !== 'cancelled') {
      notice = errorMessage(result);
    }
    requestRender();
    if (kind === 'switch') focus('edgeDockAgyAccount-' + accountId);
  }

  function switchTo(accountId) {
    if (!visit || pending) return;
    return operate('switch', () => switchAccount(accountId), accountId);
  }

  function dockRecords(linkedAccounts) {
    return linkedAccounts.map(account => ({ ...account, provider: 'antigravity', status: 'unavailable', windows: [] }));
  }

  function matchAccount(record) {
    return accounts.find(account => sameAccount(account, record));
  }

  function addMissingAccounts(records, hiddenAccounts) {
    const hidden = new Set(hiddenAccounts);
    for (const account of accounts) {
      if (hidden.has(account.accountKey) || account.accountKeyAliases?.some(key => hidden.has(key))) continue;
      if (!records.some(record => sameAccount(account, record))) records.push(account);
    }
  }

  function renderAccountAction(record, label) {
    const account = matchAccount(record);
    if (!account) return null;
    if (!account.id) return el('span', 'edge-dock-agy-not-saved', tr('notSaved'));
    const id = 'edgeDockAgyAccount-' + account.id;
    if (account.active) {
      const active = el('span', 'edge-dock-agy-current', tr('active'));
      active.id = id;
      active.tabIndex = -1;
      return active;
    }
    const action = button('switch', tr('switchShort'), () => switchTo(account.id));
    action.id = id;
    action.dataset.agyId = account.id;
    action.setAttribute('aria-label', tr('rowAction', { action: tr('switch'), name: label || account.accountDisplayName }));
    action.setAttribute('aria-disabled', String(Boolean(pending)));
    return action;
  }

  function renderFeedback() {
    if (!visit) return null;
    const status = el('p', 'edge-dock-agy-message', pending === 'switch' ? tr('working') : notice);
    status.setAttribute('role', 'status');
    return status;
  }

  return { setVisit, matchAccount, addMissingAccounts, renderAccountAction, renderFeedback };
});
