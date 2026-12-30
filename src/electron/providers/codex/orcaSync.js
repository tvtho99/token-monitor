'use strict';

const { codexAccountKey } = require('../../../shared/providers/codex/auth');
const {
  clearOrcaSnapshotCache,
  isOrcaInstalled,
  readOrcaAccountSnapshot,
  selectOrcaAccount
} = require('../../../shared/orcaAccounts');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

  const installed = deps.isInstalled || isOrcaInstalled;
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
    if (!entry || typeof entry !== 'object') return false;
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

module.exports = { syncCodexSelectionToOrca };
