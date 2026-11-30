'use strict';

(function expose(root, factory) {
  const identity = typeof module === 'object' && module.exports ? require('../accountIdentity') : root.TokenMonitorAccountIdentity;
  const api = factory(identity);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.TokenMonitorAgySwitcher = api;
})(typeof window !== 'undefined' ? window : null, function agySwitcherApi(identity) {
  const emailKey = value => String(value || '').trim().toLowerCase();
  const errors = new Set([
    'unavailable', 'legacyRunning', 'pendingBackup', 'metadataAfterSwitch', 'processesChanged',
    'blocked', 'notFound', 'badCredential', 'oauthRequired', 'invalid', 'duplicate',
    'importUnavailable', 'processScanFailed',
    'full', 'io', 'credential', 'invalidReset', 'ownershipRequired', 'busy'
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
    const importButton = button('import', () => operate('import'));
    const captureButton = button('capture', () => openCapture());
    actions.append(captureButton, importButton, refreshButton);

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
    let noticeParams;
    let visible = false;
    let refreshQueued = false;
    let quotaTimer;
    let rowSignature = '';
    const linkedEmails = () => new Set((getSettings()?.antigravityManagedAccounts || [])
      .map(account => emailKey(account.accountEmail || account.email)).filter(Boolean));
    const mask = value => getSettings()?.maskLimitAccountEmails === true ? identity.maskEmailAddress(value) : value;
    const liveKey = () => emailKey(state?.liveEmail);
    const isActive = email => Boolean(liveKey() && emailKey(email) === liveKey());
    const saved = email => state?.accounts.find(account => emailKey(account.email) === emailKey(email));

    function render() {
      clearTimeout(quotaTimer);
      if (!isVisible()) return;
      const emails = linkedEmails();
      title.textContent = tr('title');
      refreshButton.textContent = t('settings.common.refresh');
      captureButton.textContent = tr('capture');
      importButton.textContent = tr('import');
      refreshButton.disabled = Boolean(pending);
      importButton.disabled = Boolean(pending || emails.size === 0 || !state && (!errorKey || errorKey === 'unavailable'));
      captureButton.disabled = Boolean(pending || !emails.has(liveKey()) || saved(state?.liveEmail));
      container.setAttribute('aria-busy', String(Boolean(pending)));

      current.textContent = state?.liveEmail
        ? tr(emails.has(liveKey()) ? 'activeEmail' : 'activeUnlinked', { email: mask(state.liveEmail) })
        : state ? tr('noLive') : '';
      error.textContent = errorKey ? tr(errorKey) : '';
      error.hidden = !errorKey;
      notice.textContent = pending ? tr(pending === 'status' ? 'loading' : 'working')
        : noticeKey ? tr(noticeKey, noticeParams)
          : state && !emails.size ? tr('oauthRequired')
            : state && !state.accounts.length ? tr('empty') : '';
      notice.hidden = !notice.textContent;

      const now = Date.now();
      const accounts = state?.accounts || [];
      const active = liveKey();
      const pendingRows = Boolean(pending);
      const endTimes = accounts.map(account => Date.parse(account.resetAt)).filter(time => time > now);
      const signature = JSON.stringify([accounts, active, [...emails], pendingRows, endTimes, getLocale(), getSettings()?.maskLimitAccountEmails]);
      if (signature !== rowSignature) {
        const focused = document.activeElement;
        rowSignature = signature;
        list.replaceChildren(...accounts.map(account => renderRow(account, emails.has(emailKey(account.email)), now, pendingRows)));
        if (focused?.dataset.agyId && !focused.isConnected) {
          Array.from(list.querySelectorAll('button')).find(node => node.dataset.agyId === focused.dataset.agyId
            && node.dataset.agyAction === focused.dataset.agyAction && !node.disabled)?.focus({ preventScroll: true });
        }
      }
      if (endTimes.length) {
        quotaTimer = setTimeout(render, Math.min(Math.min(...endTimes) - now, 2_147_483_647));
      }
    }

    function renderRow(account, linked, now, disabled) {
      const row = make('li', 'managed-account-row agy-session-row');
      const date = value => new Intl.DateTimeFormat(getLocale(), { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
      const outOfQuota = Date.parse(account.resetAt) > now;
      const name = make('strong', 'agy-session-name', mask(account.label) || mask(account.email));
      const meta = [mask(account.label) !== mask(account.email) ? mask(account.email) : '',
        tr(account.plan === 'ultra' ? 'ultra' : 'pro'), isActive(account.email) ? tr('active') : '',
        linked ? '' : tr('unlinked'), outOfQuota ? tr('outOfQuota', { time: date(account.resetAt) }) : tr('ready'),
        Number.isFinite(Date.parse(account.lastUsedAt)) ? tr('lastUsed', { time: date(account.lastUsedAt) }) : ''];
      const detail = make('p', 'settings-note', meta.filter(Boolean).join(' · '));
      const controls = make('div', 'settings-actions');
      const rename = button('rename', () => openRename(account), account.id);
      const quota = button('quota', () => openQuota(account), account.id);
      const remove = button('remove', () => openRemove(account), account.id);
      const rowButtons = [rename, quota];
      rename.textContent = t('settings.slots.rename');
      quota.textContent = tr('quota');
      remove.textContent = tr('remove');
      if (account.resetAt) {
        const clear = button('clearQuota', () => operate('setQuota', { id: account.id, resetText: null }), account.id);
        clear.textContent = tr('clearQuota');
        rowButtons.push(clear);
      }
      rowButtons.push(remove);
      for (const control of rowButtons) {
        control.disabled = disabled;
        control.setAttribute('aria-label', tr('rowAction', { action: control.textContent, name: name.textContent }));
      }
      controls.append(...rowButtons);
      row.append(name, detail, controls);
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
        if (!state && !['recoveryFailed', 'metadataAfterSwitch'].includes(errorKey)) errorKey = '';
        state = result;
      } else {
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
        if (command === 'switch') noticeKey = 'switched';
        if (result.importSummary) {
          noticeKey = 'importResult';
          noticeParams = result.importSummary;
        }
      } else if (!result.confirmationId) {
        errorKey = result.code === 'switchFailed'
          ? (result.rolledBack ? 'restored' : 'recoveryFailed')
          : errors.has(result.code) ? result.code : 'unexpected';
        if (command === 'switch' && ['switchFailed', 'metadataAfterSwitch'].includes(result.code)
          || command === 'remove' && ['credential', 'io'].includes(result.code)
          || command === 'capture' && ['badCredential', 'notFound', 'oauthRequired'].includes(result.code)) {
          const latest = await request('status', {});
          state = latest.ok ? latest : null;
        }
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
      else {
        clearTimeout(quotaTimer);
        if (dialog.open) dialog.close();
      }
    }

    async function switchTo(account, confirmationId) {
      if (!linkedEmails().has(emailKey(account.email))) return;
      const trigger = document.activeElement;
      const result = await operate('switch', confirmationId ? { id: account.id, confirmationId } : { id: account.id });
      if (result?.confirmationId && isVisible()) {
        showDialog({
          titleText: tr('blockTitle'), description: tr('blockDescription'),
          fields: (result.blockers || []).map(blocker => make('p', 'settings-note', tr('process', blocker))),
          submitText: tr('closeAndSwitch'), dangerous: true, trigger,
          submit: () => {
            dialog.close();
            return switchTo(account, result.confirmationId);
          }
        });
      }
    }

    function showDialog({ titleText, description, fields = [], submitText, submit, dangerous = false, trigger = document.activeElement }) {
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
        if (pending || (dangerous && event.detail > 0 && Date.now() - openedAt < 350)) return;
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
          (form.querySelector('input, textarea, select') || confirm).focus({ preventScroll: true });
        }
      };
      const confirm = button('confirm', dangerous ? apply : () => {});
      confirm.textContent = submitText;
      if (!dangerous) {
        confirm.type = 'submit';
        form.addEventListener('submit', apply);
      }
      controls.append(cancel, confirm);
      form.append(...fields, message, controls);
      dialog.replaceChildren(heading, copy, form);
      dialog.showModal();
      (dangerous ? cancel : form.querySelector('input, textarea, select') || confirm).focus({ preventScroll: true });
    }

    function field(tag, key, value = '') {
      const label = make('label', tag === 'input' && key === 'ownership' ? 'agy-switcher-ownership' : 'agy-switcher-field');
      const control = make(tag, key === 'ownership' ? '' : 'credential-input');
      control.name = key;
      control.autocomplete = 'off';
      control.spellcheck = false;
      if (tag !== 'select') control.value = value;
      control.required = true;
      if (key === 'ownership') label.append(control, make('span', '', tr(key)));
      else label.append(make('span', '', tr(key)), control);
      return { label, control };
    }

    function labelField(value) {
      const name = field('input', 'label', value);
      name.control.type = 'text';
      name.control.maxLength = 127;
      return name;
    }

    function openCapture() {
      const email = state.liveEmail;
      const name = labelField('');
      const plan = field('select', 'plan');
      for (const value of ['pro', 'ultra']) {
        const option = make('option', '', tr(value));
        option.value = value;
        plan.control.append(option);
      }
      const owner = field('input', 'ownership');
      owner.control.type = 'checkbox';
      showDialog({ titleText: tr('capture'), description: tr('activeEmail', { email: mask(email) }),
        fields: [name.label, plan.label, owner.label], submitText: t('settings.common.save'),
        submit: () => operate('capture', { email, label: name.control.value, plan: plan.control.value, ownershipConfirmed: owner.control.checked })
      });
    }

    function openRename(account) {
      const name = labelField(account.label);
      showDialog({ titleText: t('settings.slots.rename'), description: mask(account.email),
        fields: [name.label], submitText: t('settings.common.save'),
        submit: () => operate('rename', { id: account.id, label: name.control.value })
      });
    }

    function openQuota(account) {
      const reset = field('textarea', 'reset', account.resetAt || '');
      reset.control.rows = 3;
      reset.control.maxLength = 4096;
      reset.control.setAttribute('aria-describedby', 'agySwitcherDialogDescription');
      showDialog({ titleText: tr('quota'), description: tr('resetHelp'),
        fields: [reset.label], submitText: t('settings.common.save'),
        submit: () => operate('setQuota', { id: account.id, resetText: reset.control.value })
      });
    }

    function openRemove(account) {
      showDialog({ titleText: tr('remove'), description: tr('removeDescription', { name: mask(account.label) || mask(account.email) }),
        submitText: tr('remove'), dangerous: true,
        submit: () => operate('remove', { id: account.id })
      });
    }

    function inlineAction(account, name) {
      const email = account.accountEmail || account.email;
      if (!state || !email || account.source === 'remote' || !linkedEmails().has(emailKey(email))) return null;
      if (isActive(email)) return { current: true, label: tr('active') };
      const snapshot = saved(email);
      const label = tr(snapshot ? 'switch' : 'missingSnapshot');
      return {
        label, ariaLabel: tr('rowAction', { action: label, name }),
        disabled: snapshot ? undefined : true,
        pending: Boolean(snapshot && switchId === snapshot.id),
        run: snapshot ? () => switchTo(snapshot) : undefined
      };
    }

    return { sync, refresh, inlineAction, busy: () => Boolean(pending) };
  }

  return { create };
});