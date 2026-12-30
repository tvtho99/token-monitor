'use strict';

const { codexAccountKey } = require('../../../shared/providers/codex/auth');
const {
  clearOrcaSnapshotCache,
  findOrcaCliBinary,
  readOrcaAccountSnapshot,
  selectOrcaAccount
} = require('../../../shared/orcaAccounts');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isHostCodexEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return String(entry.managedHomeRuntime || '').trim().toLowerCase() !== 'wsl';
}

function hostCodexSelection(snapshot) {
  const codex = snapshot?.codex;
  if (!codex || typeof codex !== 'object') return null;
  const byRuntime = codex.activeAccountIdsByRuntime;
  const raw = byRuntime && typeof byRuntime === 'object' && Object.hasOwn(byRuntime, 'host')
    ? byRuntime.host
    : codex.activeAccountId;
  return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : null;
}

async function syncCodexSelectionToOrca(activeAccount, deps = {}) {
  const isEnabled = deps.isEnabled || (() => true);
  if (!isEnabled()) return { status: 'skipped', reason: 'disabled' };

  const installed = deps.isInstalled || (() => Boolean(findOrcaCliBinary()));
  if (!installed()) return { status: 'skipped', reason: 'notInstalled' };

  const readSnapshot = deps.readSnapshot || (opts => readOrcaAccountSnapshot({ orcaSnapshotBypassCache: Boolean(opts?.orcaSnapshotBypassCache) }));
  const clearCache = deps.clearCache || clearOrcaSnapshotCache;
  const select = deps.selectAccount || selectOrcaAccount;
  const onSnapshot = typeof deps.onSnapshot === 'function' ? deps.onSnapshot : () => {};

  let snapshot;
  try {
    snapshot = await readSnapshot({ orcaSnapshotBypassCache: true });
  } catch {
    snapshot = null;
  }
  const accounts = Array.isArray(snapshot?.codex?.accounts) ? snapshot.codex.accounts : null;
  if (!accounts) {
    return { status: 'partial', code: 'orcaUnavailable' };
  }

  const email = String(activeAccount?.email || activeAccount?.accountEmail || '').trim().toLowerCase();
  const providerAccountId = String(activeAccount?.providerAccountId || activeAccount?.workspaceAccountId || '').trim().toLowerCase();
  const targetKey = activeAccount?.accountKey || (email || providerAccountId ? codexAccountKey(email, providerAccountId) : '');
  if (!targetKey) {
    return { status: 'partial', code: 'orcaSwitchFailed' };
  }

  const matches = accounts.filter(entry => {
    if (!isHostCodexEntry(entry)) return false;
    const entryEmail = String(entry.email || '').trim().toLowerCase();
    const entryWorkspace = String(entry.providerAccountId || entry.workspaceAccountId || '').trim().toLowerCase();
    if (!entryEmail && !entryWorkspace) return false;
    return codexAccountKey(entryEmail, entryWorkspace) === targetKey;
  });

  if (matches.length > 1) {
    return { status: 'partial', code: 'orcaAmbiguous' };
  }

  let selector = 'system';
  if (matches.length === 1) {
    const rawId = typeof matches[0].id === 'string' ? matches[0].id.trim().toLowerCase() : '';
    if (!UUID.test(rawId)) return { status: 'partial', code: 'orcaSwitchFailed' };
    selector = rawId;
  }

  let selectResult;
  try {
    selectResult = await select({ agent: 'codex', account: selector });
  } catch {
    selectResult = { ok: false, code: 'orcaSwitchFailed', timedOut: false };
  }
  clearCache();

  let after;
  try {
    after = await readSnapshot({ orcaSnapshotBypassCache: true });
  } catch {
    after = null;
  }
  onSnapshot(after);

  if (!after) {
    return { status: 'partial', code: selectResult?.timedOut ? 'orcaTimeout' : 'orcaUnavailable' };
  }
  const actual = hostCodexSelection(after);
  const confirmed = selector === 'system' ? !actual : actual === selector;
  if (selectResult?.ok === true && confirmed) return { status: 'ok', selector };
  if (selectResult?.timedOut && confirmed) return { status: 'ok', selector };
  if (selectResult?.timedOut) return { status: 'partial', code: 'orcaTimeout' };
  if (selectResult?.ok !== true) return { status: 'partial', code: selectResult?.code || 'orcaSwitchFailed' };
  return { status: 'partial', code: 'orcaVerifyFailed' };
}

async function switchOrcaOnlyCodexAccount(targetAccountKey, deps = {}) {
  const key = String(targetAccountKey || '').trim();
  if (!key) return { ok: false, code: 'invalid', error: 'Invalid Orca Codex account key.' };
  const isEnabled = deps.isEnabled || (() => true);
  if (!isEnabled()) return { ok: false, code: 'orcaUnavailable', error: 'Orca account sync is disabled.' };
  const installed = deps.isInstalled || (() => Boolean(findOrcaCliBinary()));
  if (!installed()) return { ok: false, code: 'orcaNotInstalled', error: 'Orca is not installed.' };

  const readSnapshot = deps.readSnapshot || (opts => readOrcaAccountSnapshot({ orcaSnapshotBypassCache: Boolean(opts?.orcaSnapshotBypassCache) }));
  const clearCache = deps.clearCache || clearOrcaSnapshotCache;
  const select = deps.selectAccount || selectOrcaAccount;
  const onSnapshot = typeof deps.onSnapshot === 'function' ? deps.onSnapshot : () => {};

  let snapshot;
  try {
    snapshot = await readSnapshot({ orcaSnapshotBypassCache: true });
  } catch {
    snapshot = null;
  }
  const accounts = Array.isArray(snapshot?.codex?.accounts) ? snapshot.codex.accounts : null;
  if (!accounts) {
    return { ok: false, code: 'orcaUnavailable', error: 'Orca is not running.' };
  }

  const matches = accounts.filter(entry => {
    if (!isHostCodexEntry(entry)) return false;
    const entryEmail = String(entry.email || '').trim().toLowerCase();
    const entryWorkspace = String(entry.providerAccountId || entry.workspaceAccountId || '').trim().toLowerCase();
    if (!entryEmail && !entryWorkspace) return false;
    return codexAccountKey(entryEmail, entryWorkspace) === key;
  });

  if (matches.length !== 1) {
    const code = matches.length > 1 ? 'orcaAmbiguous' : 'notFound';
    return { ok: false, code, error: matches.length > 1 ? 'Multiple matching Codex accounts found in Orca.' : 'Orca Codex account not found.' };
  }

  const rawId = typeof matches[0].id === 'string' ? matches[0].id.trim().toLowerCase() : '';
  if (!UUID.test(rawId)) return { ok: false, code: 'orcaSwitchFailed', error: 'Orca returned an invalid account id.' };

  let selectResult;
  try {
    selectResult = await select({ agent: 'codex', account: rawId });
  } catch {
    selectResult = { ok: false, code: 'orcaSwitchFailed', timedOut: false };
  }
  clearCache();

  let after;
  try {
    after = await readSnapshot({ orcaSnapshotBypassCache: true });
  } catch {
    after = null;
  }
  onSnapshot(after);

  if (!after) {
    const code = selectResult?.timedOut ? 'orcaTimeout' : 'orcaUnavailable';
    return { ok: false, code, error: 'Orca could not confirm the selected account.' };
  }
  const actual = hostCodexSelection(after);
  const confirmed = actual === rawId;
  if ((selectResult?.ok === true || selectResult?.timedOut) && confirmed) {
    return { ok: true, activeAccountId: 'orca-codex:' + key, activeAccountKey: key };
  }
  const code = selectResult?.timedOut ? 'orcaTimeout' : (selectResult?.ok === true ? 'orcaVerifyFailed' : (selectResult?.code || 'orcaSwitchFailed'));
  return { ok: false, code, error: 'Orca could not switch the Codex account.' };
}

module.exports = { syncCodexSelectionToOrca, switchOrcaOnlyCodexAccount };
