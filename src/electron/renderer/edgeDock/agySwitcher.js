'use strict';

(function expose(root, factory) {
  const api = { create: factory };
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorEdgeDockAgySwitcher = api;
})(typeof window !== 'undefined' ? window : null, function create({ document, t, readStatus, switchAccount, requestRender }) {
  let visit = null;
  let revision = 0;
  let expanded = false;
  let pending = '';
  let accounts = [];
  let notice = '';
  let confirmation = null;

  const tr = (key, values) => t('settings.agy.' + key, values);
  function setVisit(key) {
    if (visit === key) return;
    visit = key;
    revision++;
    expanded = false;
    pending = '';
    accounts = [];
    notice = '';
    confirmation = null;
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
    requestRender();
    let result;
    try { result = await run(); } catch { /* Render the standard error without exposing IPC details. */ }
    if (operation !== revision) return;
    if (kind === 'switch' && ['metadataAfterSwitch', 'switchFailed'].includes(result?.code)) {
      let live;
      try { live = await readStatus(); } catch { /* The original switch error remains visible. */ }
      if (operation !== revision) return;
      accounts = live?.ok === true ? live.accounts : [];
    }
    pending = '';
    if (result?.ok === true) {
      accounts = result.accounts;
      notice = kind === 'switch' ? tr('switched') : '';
    } else if (result?.confirmationId && result.blockers?.length && kind === 'switch') {
      confirmation = { accountId, id: result.confirmationId, blockers: result.blockers, availableAt: Date.now() + 350 };
    } else {
      notice = errorMessage(result);
    }
    requestRender();
    if (confirmation) focus('edgeDockAgyCancel');
    else if (kind === 'switch') focus('edgeDockAgyToggle');
  }

  function toggle() {
    if (!visit || pending) return;
    expanded = !expanded;
    confirmation = null;
    notice = '';
    if (expanded) return operate('status', readStatus);
    requestRender();
  }

  function switchTo(accountId, permit) {
    if (!visit || !expanded || pending) return;
    return operate('switch', () => permit ? switchAccount(accountId, permit) : switchAccount(accountId), accountId);
  }

  function cancel() {
    confirmation = null;
    requestRender();
    focus('edgeDockAgyToggle');
  }

  function confirm(event) {
    const approval = confirmation;
    // Keep a double click on the first Switch action from approving process termination.
    if (!approval || (event.detail > 0 && Date.now() < approval.availableAt)) return;
    return switchTo(approval.accountId, approval.id);
  }

  function accountRow(account) {
    const row = el('li', 'edge-dock-agy-account');
    row.dataset.key = account.id;
    if (account.active) {
      row.className += ' is-active';
      row.append(el('span', 'edge-dock-agy-name', account.label), el('span', 'edge-dock-agy-current', tr('active')));
    } else {
      const action = button('switch', account.label, () => switchTo(account.id));
      action.dataset.agyId = account.id;
      action.setAttribute('aria-label', tr('rowAction', { action: tr('switch'), name: account.label }));
      action.setAttribute('aria-disabled', String(Boolean(pending)));
      row.append(action);
    }
    return row;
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

  function render() {
    if (!visit) return null;
    const section = el('section', 'edge-dock-agy');
    const trigger = button('toggle', tr('switch'), toggle);
    trigger.id = 'edgeDockAgyToggle';
    trigger.setAttribute('aria-expanded', String(expanded));
    trigger.setAttribute('aria-controls', 'edgeDockAgyMenu');
    trigger.setAttribute('aria-disabled', String(Boolean(pending)));
    section.append(trigger);
    const menu = el('div', 'edge-dock-agy-menu');
    menu.id = 'edgeDockAgyMenu';
    menu.hidden = !expanded;
    section.append(menu);
    if (!expanded) return section;

    const message = pending ? tr(pending === 'status' ? 'loading' : 'working')
      : notice || (accounts.length ? '' : tr('missingSnapshot'));
    const status = el('p', 'edge-dock-agy-message', message);
    status.setAttribute('role', 'status');
    menu.append(status);
    if (confirmation) {
      menu.append(confirmationNode());
    } else if (accounts.length) {
      const list = el('ul', 'edge-dock-agy-list');
      list.setAttribute('aria-label', tr('title'));
      list.append(...accounts.map(accountRow));
      menu.append(list);
    }
    return section;
  }

  return { setVisit, render };
});
