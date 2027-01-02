'use strict';

(function expose(root, factory) {
  const identity = typeof module === 'object' && module.exports ? require('../accountIdentity') : root.TokenMonitorAccountIdentity;
  const api = factory(identity);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorAgySwitcher = api;
})(typeof window !== 'undefined' ? window : null, function agySwitcherApi(identity) {
  const emailKey = value => String(value || '').trim().toLowerCase();
  const errors = new Set([
    'legacyRunning', 'pendingBackup', 'metadataAfterSwitch', 'badCredential', 'oauthRequired',
    'duplicate', 'full', 'io', 'credential', 'ownershipRequired', 'restored', 'recoveryFailed',
    'unavailable', 'notFound', 'invalid', 'orcaNotInstalled',
    'orcaUnavailable', 'orcaSwitchFailed', 'orcaTimeout', 'orcaVerifyFailed', 'busy'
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
    const refreshButton = button('refresh', () => refresh(true));
    const save = button('capture', () => operate('capture', { email: state.liveEmail }));
    const help = make('p', 'settings-note');
    actions.append(refreshButton);

    const current = make('p', 'settings-note');
    const notice = make('p', 'settings-note');
    notice.setAttribute('role', 'status');
    const error = make('p', 'settings-note error');
    error.setAttribute('role', 'alert');
    const list = make('ul', 'managed-account-list agy-session-list');
    container.append(title, current, actions, help, notice, error, list);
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
      const listItems = state?.accounts || [];
      if (account?.id) {
        const byId = listItems.find(entry => entry.id === account.id);
        if (byId) return byId;
      }
      const email = emailKey(account?.accountEmail || account?.email);
      if (!email) return null;
      const matches = listItems.filter(entry => emailKey(entry.email) === email);
      return matches.length === 1 ? matches[0] : null;
    };

    function render() {
      if (!isVisible() && !container.hidden) return;
      title.textContent = tr('title');
      refreshButton.textContent = t('settings.common.refresh');
      refreshButton.disabled = Boolean(pending);
      help.hidden = !state?.saved;
      help.textContent = state?.saved ? tr('captureHelp') : '';
      if (state?.saved) {
        save.textContent = tr('capture');
        save.disabled = Boolean(pending || !liveKey() || state.saved.some(row => row.email === liveKey()));
        if (!save.isConnected) actions.append(save);
      } else save.remove();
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
      const signature = JSON.stringify([accounts, state?.saved, active, pendingRows, getLocale(), getSettings()?.maskLimitAccountEmails]);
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
        account.source === 'local' ? 'Token Monitor' : t('settings.limits.sources.orca'),
        isActiveAccount(account) ? tr('active') : ''
      ];
      const detail = make('p', 'settings-note', meta.filter(Boolean).join(' · '));
      const controls = make('div', 'settings-actions');
      row.append(name, detail);
      if (!isActiveAccount(account)) {
        const switchBtn = button('switch', () => switchTo(account), account.id);
        switchBtn.textContent = tr('switchShort');
        switchBtn.disabled = disabled;
        switchBtn.setAttribute('aria-label', tr('rowAction', { action: switchBtn.textContent, name: name.textContent }));
        controls.append(switchBtn);
      }
      const saved = state.saved?.find(entry => entry.email === account.email);
      if (saved) {
        const remove = button('remove', () => {
          const prompt = make('p', 'settings-note', tr('removeDescription', { name: mask(saved.email) }));
          const confirm = button('confirmRemove', () => operate('remove', { id: saved.id }));
          confirm.textContent = tr('remove');
          const cancel = button('cancel', () => {
            controls.replaceChildren(...previous);
            remove.focus();
          });
          cancel.textContent = t('settings.common.cancel');
          const previous = Array.from(controls.children);
          controls.replaceChildren(prompt, cancel, confirm);
          cancel.focus();
        }, saved.id);
        remove.textContent = tr('remove');
        remove.disabled = disabled;
        remove.setAttribute('aria-label', tr('rowAction', { action: remove.textContent, name: name.textContent }));
        controls.append(remove);
      }
      if (controls.children.length) row.append(controls);
      return row;
    }

    async function request(command, input) {
      try { return await run(command, input) || { ok: false }; }
      catch { return { ok: false }; }
    }

    async function refresh(refreshQuotas = false) {
      if (!isVisible()) return;
      if (pending) {
        refreshQueued = true;
        return;
      }
      noticeKey = '';
      pending = 'status';
      render();
      onChange();
      const result = await request('status', refreshQuotas ? { refreshQuotas: true } : {});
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
        noticeKey = command === 'switch' ? 'switched' : command === 'capture' ? 'captureSaved' : '';
      } else if (result.code === 'orcaNotInstalled') {
        container.hidden = true;
        state = null;
      } else {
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
    }

    function switchTo(account) {
      return operate('switch', { id: account.id });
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
