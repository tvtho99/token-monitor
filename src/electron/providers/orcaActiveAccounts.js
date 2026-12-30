'use strict';

const crypto = require('node:crypto');
const { codexAccountKey } = require('../../shared/providers/codex/auth');
const { accountKey: antigravityAccountKey } = require('../../shared/providers/antigravity/oauth');
const { readOrcaAccountSnapshot } = require('../../shared/orcaAccounts');

const EMPTY_KEYS = Object.freeze({ codex: null, claude: null, antigravity: null });

function normalizedEmail(value) {
  return typeof value === 'string' && !value.includes('\0') ? value.trim().toLowerCase() : '';
}

function hashClaudeAccountKey(organizationUuid, email) {
  const stable = organizationUuid ? `organization:${organizationUuid}` : email;
  if (!stable) return '';
  const hash = crypto.createHash('sha256');
  hash.update('claude-account').update('\0').update(stable).update('\0');
  return `sha256:${hash.digest('hex')}`;
}

function hostSelectedAccount(section) {
  if (!section || typeof section !== 'object' || !Array.isArray(section.accounts)) return null;
  const byRuntime = section.activeAccountIdsByRuntime;
  const rawId = byRuntime && typeof byRuntime === 'object' && Object.hasOwn(byRuntime, 'host')
    ? byRuntime.host
    : section.activeAccountId;
  const selectedId = typeof rawId === 'string' ? rawId.trim() : '';
  if (!selectedId) return null;
  return section.accounts.find(entry => entry && typeof entry === 'object' && String(entry.id || '').trim() === selectedId) || null;
}

function resolveOrcaActiveAccounts(snapshot, { enabled = true } = {}) {
  if (!enabled || !snapshot || typeof snapshot !== 'object') {
    return { codex: null, claude: null, antigravity: null };
  }

  let codex = null;
  const codexAccount = hostSelectedAccount(snapshot.codex);
  if (codexAccount) {
    const email = normalizedEmail(codexAccount.email);
    const providerAccountId = String(codexAccount.providerAccountId || codexAccount.workspaceAccountId || '').trim().toLowerCase();
    if (email || providerAccountId) {
      codex = { provider: 'codex', accountKey: codexAccountKey(email, providerAccountId), accountEmail: email, providerAccountId };
    }
  }

  let claude = null;
  const claudeAccount = hostSelectedAccount(snapshot.claude);
  if (claudeAccount) {
    const email = normalizedEmail(claudeAccount.email);
    const organizationUuid = String(claudeAccount.organizationUuid || '').trim();
    const key = hashClaudeAccountKey(organizationUuid, email);
    if (key) {
      claude = { provider: 'claude', accountKey: key, accountEmail: email, organizationUuid };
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

function keysFromResolved(resolved) {
  return {
    codex: resolved.codex?.accountKey || null,
    claude: resolved.claude?.accountKey || null,
    antigravity: resolved.antigravity?.accountKey || null
  };
}

function createOrcaActiveAccountsOwner({
  isEnabled = () => true,
  readSnapshot = opts => readOrcaAccountSnapshot({ orcaSnapshotBypassCache: Boolean(opts?.orcaSnapshotBypassCache) }),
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
    return apply(resolveOrcaActiveAccounts(snapshot, { enabled: isEnabled() }));
  }

  function refresh() {
    if (inflight) return inflight;
    if (!isEnabled()) {
      generation++;
      return Promise.resolve(apply({ codex: null, claude: null, antigravity: null }));
    }
    const gen = ++generation;
    inflight = (async () => {
      try {
        const snapshot = await readSnapshot({ orcaSnapshotBypassCache: false });
        if (gen !== generation) return { ...keys };
        return apply(resolveOrcaActiveAccounts(snapshot, { enabled: isEnabled() }));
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
    getResolved: () => resolved,
    clear: () => {
      generation++;
      return apply({ codex: null, claude: null, antigravity: null });
    }
  };
}

module.exports = {
  resolveOrcaActiveAccounts,
  createOrcaActiveAccountsOwner
};
