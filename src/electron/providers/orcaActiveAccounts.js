'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { codexAccountKey } = require('../../shared/providers/codex/auth');
const { claudeFallbackIdentityFromOauth } = require('../../shared/providers/claude/limits');
const { accountKey: antigravityAccountKey } = require('../../shared/providers/antigravity/oauth');
const { findOrcaCliBinary, readOrcaAccountSnapshot } = require('../../shared/orcaAccounts');

const EMPTY_KEYS = Object.freeze({ codex: null, claude: null, antigravity: null });

function normalizedEmail(value) {
  return typeof value === 'string' && !value.includes('\0') ? value.trim().toLowerCase() : '';
}

function readClaudeAccountUuidFromHome(homePath, expectedOrgUuid, readFileSync = fs.readFileSync) {
  if (!homePath || typeof homePath !== 'string' || !expectedOrgUuid) return '';
  try {
    const filePath = path.join(homePath, '.claude.json');
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const oauth = raw?.oauthAccount;
    if (!oauth || typeof oauth !== 'object') return '';
    const fileOrg = String(oauth.organizationUuid || '').trim();
    const fileAccountUuid = String(oauth.accountUuid || '').trim();
    if (!fileAccountUuid || !fileOrg || fileOrg !== expectedOrgUuid) return '';
    return fileAccountUuid;
  } catch {
    return '';
  }
}

function hostSelectedAccount(section, runtimeField) {
  if (!section || typeof section !== 'object' || !Array.isArray(section.accounts)) return null;
  const byRuntime = section.activeAccountIdsByRuntime;
  const rawId = byRuntime && typeof byRuntime === 'object' && Object.hasOwn(byRuntime, 'host')
    ? byRuntime.host
    : section.activeAccountId;
  const selectedId = typeof rawId === 'string' ? rawId.trim() : '';
  if (!selectedId) return null;
  const match = section.accounts.find(entry => entry && typeof entry === 'object' && String(entry.id || '').trim() === selectedId) || null;
  if (match && runtimeField && String(match[runtimeField] || '').trim().toLowerCase() === 'wsl') return null;
  return match;
}

function resolveOrcaActiveAccounts(snapshot, { enabled = true, readFileSync = fs.readFileSync } = {}) {
  if (!enabled || !snapshot || typeof snapshot !== 'object') {
    return { codex: null, claude: null, antigravity: null };
  }

  let codex = null;
  const codexAccount = hostSelectedAccount(snapshot.codex, 'managedHomeRuntime');
  if (codexAccount) {
    const email = normalizedEmail(codexAccount.email);
    const providerAccountId = String(codexAccount.providerAccountId || codexAccount.workspaceAccountId || '').trim().toLowerCase();
    if (email || providerAccountId) {
      codex = { provider: 'codex', accountKey: codexAccountKey(email, providerAccountId), accountEmail: email, providerAccountId };
    }
  }

  let claude = null;
  const claudeAccount = hostSelectedAccount(snapshot.claude, 'managedAuthRuntime');
  if (claudeAccount) {
    const email = normalizedEmail(claudeAccount.email);
    const organizationUuid = String(claudeAccount.organizationUuid || '').trim();
    const accountUuid = readClaudeAccountUuidFromHome(claudeAccount.home, organizationUuid, readFileSync);
    const identity = claudeFallbackIdentityFromOauth(
      { accountUuid, organizationUuid },
      { email, organizationUuid, organizationName: String(claudeAccount.organizationName || '').trim() }
    );
    if (identity?.accountKey) {
      claude = {
        provider: 'claude',
        accountKey: identity.accountKey,
        accountEmail: email,
        organizationUuid,
        hasAccountUuid: Boolean(accountUuid)
      };
    }
  }

  let antigravity = null;
  const agyAccount = hostSelectedAccount(snapshot.antigravity);
  if (agyAccount) {
    const email = normalizedEmail(agyAccount.email);
    if (email && email.includes('@')) {
      antigravity = { provider: 'antigravity', accountKey: antigravityAccountKey(email), accountEmail: email };
    }
  }

  return { codex, claude, antigravity };
}

function resolveMatchedActiveKeys(resolved, localProviders = []) {
  const rows = Array.isArray(localProviders) ? localProviders : [];

  let codex = null;
  if (resolved?.codex?.accountKey) {
    const match = rows.find(row => row?.provider === 'codex' && row.accountKey === resolved.codex.accountKey);
    if (match) codex = match.accountKey;
  }

  let claude = null;
  if (resolved?.claude?.accountKey) {
    const claudeRows = rows.filter(row => row?.provider === 'claude' && row.accountKey);
    const exact = claudeRows.find(row => row.accountKey === resolved.claude.accountKey);
    if (exact) {
      claude = exact.accountKey;
    } else if (!resolved.claude.hasAccountUuid && resolved.claude.accountEmail) {
      const byEmail = claudeRows.filter(row => normalizedEmail(row.accountEmail) === resolved.claude.accountEmail);
      if (byEmail.length === 1) claude = byEmail[0].accountKey;
    }
  }

  let antigravity = null;
  if (resolved?.antigravity?.accountKey) {
    const match = rows.find(row => row?.provider === 'antigravity' && row.accountKey === resolved.antigravity.accountKey);
    if (match) antigravity = match.accountKey;
  }

  return { codex, claude, antigravity };
}

function keysFromResolved(resolved) {
  return {
    codex: resolved.codex?.accountKey || null,
    claude: resolved.claude?.accountKey || null,
    antigravity: resolved.antigravity?.accountKey || null
  };
}

function createOrcaActiveAccountsOwner({
  isEnabled = () => true,
  isInstalled = () => Boolean(findOrcaCliBinary()),
  readSnapshot = opts => readOrcaAccountSnapshot({ orcaSnapshotBypassCache: Boolean(opts?.orcaSnapshotBypassCache) }),
  readFileSync = fs.readFileSync,
  onChange = () => {}
} = {}) {
  let keys = { ...EMPTY_KEYS };
  let resolved = { codex: null, claude: null, antigravity: null };
  let inflight = null;
  let generation = 0;

  function apply(nextResolved) {
    resolved = nextResolved;
    const nextKeys = keysFromResolved(nextResolved);
    if (nextKeys.codex === keys.codex && nextKeys.claude === keys.claude && nextKeys.antigravity === keys.antigravity) {
      return keys;
    }
    keys = nextKeys;
    onChange({ ...keys });
    return { ...keys };
  }

  function applySnapshot(snapshot) {
    generation++;
    return apply(resolveOrcaActiveAccounts(snapshot, { enabled: isEnabled(), readFileSync }));
  }

  function refresh() {
    if (inflight) return inflight;
    if (!isEnabled() || !isInstalled()) {
      generation++;
      return Promise.resolve(apply({ codex: null, claude: null, antigravity: null }));
    }
    const gen = ++generation;
    inflight = (async () => {
      try {
        const snapshot = await readSnapshot({ orcaSnapshotBypassCache: false });
        if (gen !== generation) return { ...keys };
        return apply(resolveOrcaActiveAccounts(snapshot, { enabled: isEnabled(), readFileSync }));
      } catch {
        if (gen !== generation) return { ...keys };
        return apply({ codex: null, claude: null, antigravity: null });
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  return {
    refresh,
    applySnapshot,
    getKeys: () => ({ ...keys }),
    getMatchedKeys: localProviders => resolveMatchedActiveKeys(resolved, localProviders),
    getResolved: () => resolved,
    clear: () => {
      generation++;
      return apply({ codex: null, claude: null, antigravity: null });
    }
  };
}

function createMatchedOrcaKeysPublisher({ getMatchedKeys, send }) {
  let last = null;
  return function publish(options = {}) {
    const raw = getMatchedKeys() || { ...EMPTY_KEYS };
    const next = {
      codex: raw.codex || null,
      claude: raw.claude || null,
      antigravity: raw.antigravity || null,
      ...(typeof raw.orcaCliAvailable === 'boolean' ? { orcaCliAvailable: raw.orcaCliAvailable } : {})
    };
    const serialized = JSON.stringify(next);
    if (!options.force && last === serialized) {
      return false;
    }
    const delivered = send({ ...next });
    if (delivered === false) return false;
    last = serialized;
    return true;
  };
}

module.exports = {
  readClaudeAccountUuidFromHome,
  resolveOrcaActiveAccounts,
  resolveMatchedActiveKeys,
  createOrcaActiveAccountsOwner,
  createMatchedOrcaKeysPublisher
};
