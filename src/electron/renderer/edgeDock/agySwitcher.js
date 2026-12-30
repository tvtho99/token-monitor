'use strict';

(function expose(root, factory) {
  const api = { create: factory };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorEdgeDockAgySwitcher = api;
})(typeof window !== 'undefined' ? window : null, function create({ document, t, sameAccount, readStatus, switchAccount, requestRender, requestAnimationFrame = callback => callback() }) {
  let visit = null;
  let revision = 0;
  let statusRequested = false;
  let pending = '';
  let pendingAccountId = '';
  let errorAccountId = '';
  let popoverActive = false;
  let renderPending = false;
  let accounts = [];
  let notice = '';

  const hoverSelector = [
    '.edge-dock-agy-control.limit-account-switch-zone:hover',
    '.edge-dock-agy-control.limit-account-switch-zone:focus-within',
    '.edge-dock-agy-control.limit-account-active-zone:hover',
    '.edge-dock-agy-control.limit-account-active-zone:focus-within'
  ].join(', ');

  const tr = (key, values) => t('settings.agy.' + key, values);
  function setVisit(key, placed) {
    if (visit !== key) {
      visit = key;
      revision++;
      statusRequested = false;
      pending = '';
      pendingAccountId = '';
      errorAccountId = '';
      popoverActive = false;
      renderPending = false;
      accounts = [];
      notice = '';
    }
    // Main authorizes status only once the detail is visible.
    if (visit && placed && !statusRequested) {
      statusRequested = true;
      void operate('status', readStatus);
    }
  }

  function wirePopoverLifetime(zone) {
    const markOpened = () => { popoverActive = true; };
    const release = () => {
      requestAnimationFrame(() => {
        if (zone.matches?.(':hover, :focus-within')) return;
        popoverActive = false;
        if (!renderPending) return;
        renderPending = false;
        requestRender();
      });
    };
    zone.addEventListener('pointerenter', markOpened);
    zone.addEventListener('focusin', markOpened);
    zone.addEventListener('pointerleave', release);
    zone.addEventListener('focusout', release);
  }

  function deferRender(container) {
    if (!popoverActive || !container?.querySelector) return false;
    if (!container.querySelector(hoverSelector)) {
      popoverActive = false;
      return false;
    }
    renderPending = true;
    return true;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function focus(id) {
    document.getElementById(id)?.focus({ preventScroll: true });
  }

  function errorMessage(result) {
    const code = result?.code;
    const message = code ? tr(code) : '';
    return !message || message === 'settings.agy.' + code ? tr('unexpected') : message;
  }

  async function operate(kind, run, accountId) {
    const operation = revision;
    notice = '';
    pending = kind;
    pendingAccountId = kind === 'switch' ? accountId : '';
    if (kind === 'switch') {
      errorAccountId = '';
      popoverActive = false;
      renderPending = false;
      requestRender();
    }
    let result;
    try { result = await run(); } catch { /* Render the standard error without exposing IPC details. */ }
    if (operation !== revision) return;
    pending = '';
    pendingAccountId = '';
    if (result?.ok === true) {
      accounts = dockRecords(result.accounts);
      notice = kind === 'switch' ? tr('switched') : '';
    } else if (result?.code === 'orcaNotInstalled') {
      accounts = [];
      notice = '';
    } else if (result?.code !== 'cancelled') {
      if (result?.code === 'orcaUnavailable') accounts = [];
      notice = errorMessage(result);
      if (kind === 'switch') errorAccountId = accountId;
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
    if (record?.id) {
      const byId = accounts.find(account => account.id === record.id);
      if (byId) return byId;
    }
    const matches = accounts.filter(account => sameAccount(account, record));
    return matches.length === 1 ? matches[0] : null;
  }

  function hasUniqueIdentity(account) {
    return accounts.filter(peer => sameAccount(peer, account)).length === 1;
  }

  function addMissingAccounts(records, hiddenAccounts) {
    const hidden = new Set(hiddenAccounts);
    for (const account of accounts) {
      if (hidden.has(account.accountKey) || account.accountKeyAliases?.some(key => hidden.has(key))) continue;
      // Limit rows from stats carry accountKey/email but no Orca UUID id.
      // Match them by identity unless multiple Orca accounts share it.
      const present = account.id
        ? records.some(record => record.id === account.id
          || (hasUniqueIdentity(account) && !record.id && sameAccount(account, record)))
        : records.some(record => sameAccount(account, record));
      if (!present) records.push(account);
    }
  }

  function renderAccountTitle(record, title, label) {
    const account = matchAccount(record);
    if (!account || !title || !account.id) return null;
    const id = 'edgeDockAgyAccount-' + account.id;
    if (account.active) {
      const active = el('span', 'edge-dock-agy-control limit-account-active-zone');
      const hint = tr('active');
      const badge = el('span', 'limit-live-badge', '\u2713');
      const popover = el('span', 'limit-account-active-popover', hint);
      active.id = id;
      active.tabIndex = 0;
      active.setAttribute('role', 'group');
      active.setAttribute('aria-label', `${label || account.accountDisplayName} · ${hint}`);
      badge.setAttribute('aria-hidden', 'true');
      popover.setAttribute('aria-hidden', 'true');
      active.append(title, badge, popover);
      wirePopoverLifetime(active);
      return [active];
    }
    const zoneClasses = ['edge-dock-agy-control', 'limit-account-switch-zone'];
    if (pending === 'switch' && pendingAccountId === account.id) zoneClasses.push('is-switching');
    if (errorAccountId === account.id && notice) zoneClasses.push('is-error');
    const zone = el('span', zoneClasses.join(' '));
    const popover = el('span', 'limit-account-switch-popover');
    const action = el('button', 'limit-account-switch-button', tr('switchShort'));
    action.type = 'button';
    action.id = id;
    action.dataset.agyAction = 'switch';
    action.dataset.agyId = account.id;
    action.setAttribute('aria-label', tr('rowAction', { action: tr('switch'), name: label || account.accountDisplayName }));
    action.setAttribute('aria-disabled', String(Boolean(pending)));
    action.addEventListener('click', (event) => {
      event?.stopPropagation?.();
      return switchTo(account.id);
    });
    popover.append(action);
    zone.append(title, popover);
    wirePopoverLifetime(zone);
    return [zone];
  }

  function renderFeedback() {
    if (!visit) return null;
    const status = el('p', 'edge-dock-agy-message', pending === 'switch' ? tr('working') : notice);
    status.setAttribute('role', 'status');
    return status;
  }

  return { setVisit, matchAccount, addMissingAccounts, renderAccountTitle, renderFeedback, deferRender };
});
