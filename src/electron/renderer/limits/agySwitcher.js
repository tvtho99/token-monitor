'use strict';

(function expose(root, factory) {
  const identity = typeof module === 'object' && module.exports ? require('../accountIdentity') : root.TokenMonitorAccountIdentity;
  const api = factory(identity);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorAgySwitcher = api;
})(typeof window !== 'undefined' ? window : null, function agySwitcherApi(identity) {
  const emailKey = value => String(value || '').trim().toLowerCase();
  const errors = new Set([
    'unavailable', 'legacyRunning', 'processesChanged', 'blocked', 'notFound',
    'invalid', 'processScanFailed', 'orcaUnavailable', 'orcaSwitchFailed',
    'orcaTimeout', 'orcaVerifyFailed', 'io', 'busy'
  ]);

  function create({ document, container, t, getLocale, getSettings, isVisible, run, onChange }) {
    const tr = (key, params) => t('settings.agy.' + key, params);
    const make = (tag, className, text = '') => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text) node.textContent = text;
      return node;
    };
    const button = (key, listener, id) => {
      const node = make('button', '');
      node.type = 'button';
      node.dataset.agyAction = key;
      if (id) node.dataset.agyId = id;
      node.addEventListener('click', listener);
      return node;
    };
    const title = make('h4', 'agy-switcher-title');
    title.id = 'agySwitcherTitle';
    container.setAttribute('aria-labelledby', title.id);
    const actions = make('div', 'settings-actions');
    const refreshButton = button('refresh', () => refresh());
    actions.append(refreshButton);

    const current = make('p', 'settings-note');
    const notice = make('p', 'settings-note');
    notice.setAttribute('role', 'status');
    const error = make('p', 'settings-note error');
    error.setAttribute('role', 'alert');
    const list = make('ul', 'managed-account-list agy-session-list');
    const dialog = make('dialog', 'sync-content-dialog agy-switcher-dialog');
    dialog.setAttribute('aria-labelledby', 'agySwitcherDialogTitle');
    dialog.setAttribute('aria-describedby', 'agySwitcherDialogDescription');
    dialog.addEventListener('cancel', event => { if (pending) event.preventDefault(); });
    dialog.addEventListener('close', () => { if (!dialog.open) dialog.replaceChildren(); });
    container.append(title, current, actions, notice, error, list, dialog);
    container.hidden = false;

    let state = null;
    let pending = '';
    let switchId = '';
    let errorKey = '';
    let noticeKey = '';
    let visible = false;
    let refreshQueued = false;
    let rowSignature = '';
    const mask = value => getSettings()?.maskLimitAccountEmails === true ? identity.maskEmailAddress(value) : value;
    const liveKey = () => emailKey(state?.liveEmail);
    const activeId = () => typeof state?.activeAccountId === 'string' && state.activeAccountId ? state.activeAccountId : '';
    const isActiveAccount = account => {
      if (!account) return false;
      if (activeId()) return account.id === activeId();
      return Boolean(liveKey() && emailKey(account.email) === liveKey());
    };
    const findAccount = account => {
      const list = state?.accounts || [];
      if (account?.id) {
        const byId = list.find(entry => entry.id === account.id);
        if (byId) return byId;
      }
      const email = emailKey(account?.accountEmail || account?.email);
      if (!email) return null;
      const matches = list.filter(entry => emailKey(entry.email) === email);
      return matches.length === 1 ? matches[0] : null;
    };

    function render() {
      if (!isVisible() && !container.hidden) return;
      title.textContent = tr('title');
      refreshButton.textContent = t('settings.common.refresh');
      refreshButton.disabled = Boolean(pending);
      container.setAttribute('aria-busy', String(Boolean(pending)));

      current.textContent = state?.liveEmail
        ? tr('activeEmail', { email: mask(state.liveEmail) })
        : state ? tr('noLive') : '';
      error.textContent = errorKey ? tr(errorKey) : '';
      error.hidden = !errorKey;
      notice.textContent = pending ? tr(pending === 'status' ? 'loading' : 'working')
        : noticeKey ? tr(noticeKey) : '';
      notice.hidden = !notice.textContent;

      const accounts = state?.accounts || [];
      const active = activeId() || liveKey();
      const pendingRows = Boolean(pending);
      const signature = JSON.stringify([accounts, active, pendingRows, getLocale(), getSettings()?.maskLimitAccountEmails]);
      if (signature !== rowSignature) {
        const focused = document.activeElement;
        rowSignature = signature;
        list.replaceChildren(...accounts.map(account => renderRow(account, pendingRows)));
        if (focused?.dataset.agyId && !focused.isConnected) {
          Array.from(list.querySelectorAll('button')).find(node => node.dataset.agyId === focused.dataset.agyId
            && node.dataset.agyAction === focused.dataset.agyAction && !node.disabled)?.focus({ preventScroll: true });
        }
      }
    }

    function renderRow(account, disabled) {
      const row = make('li', 'managed-account-row agy-session-row');
      const name = make('strong', 'agy-session-name', mask(account.label) || mask(account.email));
      const meta = [
        mask(account.label) !== mask(account.email) ? mask(account.email) : '',
        t('settings.limits.sources.orca'),
        isActiveAccount(account) ? tr('active') : ''
      ];
      const detail = make('p', 'settings-note', meta.filter(Boolean).join(' · '));
      if (!isActiveAccount(account)) {
        const controls = make('div', 'settings-actions');
        const switchBtn = button('switch', () => switchTo(account), account.id);
        switchBtn.textContent = tr('switchShort');
        switchBtn.disabled = disabled;
        switchBtn.setAttribute('aria-label', tr('rowAction', { action: switchBtn.textContent, name: name.textContent }));
        controls.append(switchBtn);
        row.append(name, detail, controls);
      } else {
        row.append(name, detail);
      }
      return row;
    }

    async function request(command, input) {
      try { return await run(command, input) || { ok: false }; }
      catch { return { ok: false }; }
    }

    async function refresh() {
      if (!isVisible()) return;
      if (pending) {
        refreshQueued = true;
        return;
      }
      pending = 'status';
      render();
      onChange();
      const result = await request('status', {});
      if (result.ok) {
        container.hidden = false;
        errorKey = '';
        state = result;
      } else if (result.code === 'orcaNotInstalled') {
        container.hidden = true;
        state = null;
        errorKey = '';
        noticeKey = '';
      } else {
        container.hidden = false;
        state = null;
        errorKey = errors.has(result.code) ? result.code : 'unexpected';
      }
      finish();
    }

    function finish() {
      pending = '';
      switchId = '';
      render();
      onChange();
      if (refreshQueued) {
        refreshQueued = false;
        void refresh();
      }
    }

    async function operate(command, input = {}) {
      if (pending || !isVisible()) return null;
      errorKey = '';
      noticeKey = '';
      pending = command;
      switchId = command === 'switch' ? input.id : '';
      render();
      onChange();
      const result = await request(command, input);
      if (result.ok) {
        state = result;
        noticeKey = command === 'switch' ? 'switched' : '';
      } else if (!result.confirmationId) {
        errorKey = errors.has(result.code) ? result.code : 'unexpected';
        if (result.code === 'orcaUnavailable') state = null;
      }
      finish();
      return result;
    }

    function sync() {
      const next = isVisible();
      if (next === visible) {
        if (next) render();
        return;
      }
      visible = next;
      if (visible) void refresh();
      else if (dialog.open) dialog.close();
    }

    async function switchTo(account, confirmationId) {
      const trigger = document.activeElement;
      const result = await operate('switch', confirmationId ? { id: account.id, confirmationId } : { id: account.id });
      if (result?.confirmationId && isVisible()) {
        showDialog({
          titleText: tr('blockTitle'), description: tr('blockDescription'),
          fields: (result.blockers || []).map(blocker => make('p', 'settings-note', tr('process', blocker))),
          submitText: tr('closeAndSwitch'), trigger,
          submit: () => {
            dialog.close();
            return switchTo(account, result.confirmationId);
          }
        });
      }
    }

    function showDialog({ titleText, description, fields = [], submitText, submit, trigger = document.activeElement }) {
      const heading = make('strong', '', titleText);
      heading.id = 'agySwitcherDialogTitle';
      const copy = make('p', 'settings-note', description);
      copy.id = 'agySwitcherDialogDescription';
      const form = make('form', 'agy-switcher-form');
      const message = make('p', 'settings-note error');
      message.setAttribute('role', 'alert');
      message.hidden = true;
      const controls = make('div', 'settings-actions');
      const cancel = button('cancel', () => {
        if (pending) return;
        dialog.close();
        if (trigger?.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
      });
      cancel.textContent = t('settings.common.cancel');
      const openedAt = Date.now();
      const apply = async event => {
        event.preventDefault?.();
        if (pending || (event.detail > 0 && Date.now() - openedAt < 350)) return;
        cancel.disabled = true;
        confirm.disabled = true;
        const result = await submit();
        cancel.disabled = false;
        confirm.disabled = false;
        if (!dialog.open || !dialog.contains(confirm)) return;
        if (result?.ok) {
          dialog.close();
          if (trigger?.isConnected && !trigger.disabled) trigger.focus({ preventScroll: true });
          else refreshButton.focus({ preventScroll: true });
        } else if (errorKey) {
          message.textContent = tr(errorKey);
          message.hidden = false;
          confirm.focus({ preventScroll: true });
        }
      };
      const confirm = button('confirm', apply);
      confirm.textContent = submitText;
      controls.append(cancel, confirm);
      form.append(...fields, message, controls);
      dialog.replaceChildren(heading, copy, form);
      dialog.showModal();
      cancel.focus({ preventScroll: true });
    }

    function inlineAction(account, name) {
      const email = account.accountEmail || account.email;
      if (!state || (!email && !account.id) || account.source === 'remote') return null;
      const target = findAccount(account);
      if (!target) return null;
      if (isActiveAccount(target)) return { current: true, label: tr('active') };
      const label = tr('switch');
      return {
        label, ariaLabel: tr('rowAction', { action: label, name }),
        pending: switchId === target.id,
        run: () => switchTo(target)
      };
    }

    return { sync, refresh, inlineAction, busy: () => Boolean(pending) };
  }

  return { create };
});
