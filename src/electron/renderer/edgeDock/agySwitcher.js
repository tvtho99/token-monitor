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
  let confirmation = null;

  const tr = (key, values) => t('settings.agy.' + key, values);
  function setVisit(key, placed) {
    if (visit !== key) {
      visit = key;
      revision++;
      statusRequested = false;
      pending = '';
      accounts = [];
      notice = '';
      confirmation = null;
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
    confirmation = null;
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
    } else if (result?.confirmationId && result.blockers?.length && kind === 'switch') {
      confirmation = { accountId, id: result.confirmationId, blockers: result.blockers, availableAt: Date.now() + 350 };
    } else {
      notice = errorMessage(result);
    }
    requestRender();
    if (confirmation) focus('edgeDockAgyCancel');
    else if (kind === 'switch') focus('edgeDockAgyAccount-' + accountId);
  }

  function switchTo(accountId, permit) {
    if (!visit || pending || (confirmation && !permit)) return;
    return operate('switch', () => permit ? switchAccount(accountId, permit) : switchAccount(accountId), accountId);
  }

  function cancel() {
    const { accountId } = confirmation;
    confirmation = null;
    requestRender();
    focus('edgeDockAgyAccount-' + accountId);
  }

  function confirm(event) {
    const approval = confirmation;
    // Keep a double click on the first Switch action from approving process termination.
    if (!approval || (event.detail > 0 && Date.now() < approval.availableAt)) return;
    return switchTo(approval.accountId, approval.id);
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
    action.setAttribute('aria-disabled', String(Boolean(pending || confirmation)));
    return action;
  }

  function confirmationNode() {
    const prompt = el('section', 'edge-dock-agy-confirmation');
    prompt.setAttribute('aria-labelledby', 'edgeDockAgyConfirmation');
    const title = el('strong', '', tr('blockTitle'));
    title.id = 'edgeDockAgyConfirmation';
    const blockers = el('ul', 'edge-dock-agy-blockers');
    blockers.append(...confirmation.blockers.map(blocker => el('li', '', tr('process', { name: blocker.name, pid: blocker.pid }))));
    const actions = el('div', 'edge-dock-agy-actions');
    const back = button('cancel', t('settings.common.cancel'), cancel);
    back.id = 'edgeDockAgyCancel';
    actions.append(back, button('confirm', tr('closeAndSwitch'), confirm));
    prompt.append(title, el('p', 'edge-dock-agy-message', tr('blockDescription')), blockers, actions);
    return prompt;
  }

  function renderFeedback() {
    if (!visit) return null;
    const feedback = el('div', 'edge-dock-agy');
    const status = el('p', 'edge-dock-agy-message', pending === 'switch' ? tr('working') : notice);
    status.setAttribute('role', 'status');
    feedback.append(status);
    if (confirmation) feedback.append(confirmationNode());
    return feedback;
  }

  return { setVisit, matchAccount, addMissingAccounts, renderAccountAction, renderFeedback };
});
