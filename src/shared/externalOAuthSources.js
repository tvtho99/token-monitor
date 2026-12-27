// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { effectiveOrcaUserDataDirs } = require('./orcaAccounts');
const { resolveDataDir } = require('./providers/opencode/goLimits');
const { goApiIdentity } = require('./providers/opencode/goApi');
const { codexAuthIdentity } = require('./providers/codex/auth');
const { cleanSecret } = require('./limits/providerHelpers');
const { resolveSqlite, openDb } = require('./sqliteReadOnly');

const EXTERNAL_SOURCE_DETAILS = Object.freeze(['orca', 'opencode', 'pi']);
const EXTERNAL_SOURCE_DETAIL_SET = new Set(EXTERNAL_SOURCE_DETAILS);
const OPENCODE_ORIGIN = 'https://opencode.ai';

/**
 * Canonical source label for external OAuth discovery provenance.
 * @param {string} detail
 */
function isExternalOAuthSourceDetail(detail) {
  return EXTERNAL_SOURCE_DETAIL_SET.has(String(detail || '').trim().toLowerCase());
}

/** @param {string} filePath @param {typeof fs.statSync} statSync */
function isRegularFile(filePath, statSync) {
  try {
    return Boolean(filePath && statSync(filePath).isFile());
  } catch (_) {
    return false;
  }
}

/** @param {string} filePath @param {any} [options] */
function canonicalPath(filePath, options = {}) {
  const realpathSync = options.realpathSync || fs.realpathSync;
  try {
    return realpathSync(filePath);
  } catch (_) {
    return path.resolve(filePath);
  }
}

/** @param {any} value */
function normalizeExpiresMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value > 20_000_000_000 ? Math.floor(value) : Math.floor(value * 1000);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Resolve homeDir without leaking host os.homedir() into isolated test envs.
 * @param {any} [options]
 */
function effectiveHomeDir(options = {}) {
  const env = options.env;
  const isolatedEnv = Boolean(env && env !== process.env);
  if (options.homeDir) return String(options.homeDir);
  if (isolatedEnv) return String(env.USERPROFILE || env.HOME || '');
  return os.homedir();
}

/**
 * Resolve Pi and Oh My Pi `auth.json` candidate paths.
 * @param {any} [options]
 * @returns {string[]}
 */
function piAuthPaths(options = {}) {
  const env = options.env || process.env;
  const homeDir = effectiveHomeDir(options);
  /** @type {string[]} */
  const candidates = [];
  const customPiDir = String(env.PI_CODING_AGENT_DIR || '').trim();
  if (customPiDir) candidates.push(path.join(customPiDir, 'auth.json'));
  if (homeDir) {
    candidates.push(path.join(homeDir, '.pi', 'agent', 'auth.json'));
    candidates.push(path.join(homeDir, '.omp', 'agent', 'auth.json'));
  }
  return [...new Set(candidates)];
}

/**
 * Resolve OpenCode native data directories without leaking host home in isolated tests.
 * @param {any} [options]
 * @returns {string[]}
 */
function nativeOpenCodeDataDirs(options = {}) {
  const env = options.env || process.env;
  const isolatedEnv = Boolean(options.env && options.env !== process.env);
  if (isolatedEnv && !options.homeDir && !env.XDG_DATA_HOME && !env.HOME && !env.USERPROFILE && !env.OPENCODE_DB) {
    return [];
  }
  if (options.homeDir && !env.XDG_DATA_HOME) {
    return [path.join(options.homeDir, '.local', 'share', 'opencode')];
  }
  try {
    return [path.resolve(resolveDataDir(env))];
  } catch (_) {
    return [];
  }
}

/**
 * Fast synchronous check for whether Orca, OpenCode, or Pi auth stores exist on disk.
 * @param {any} [options]
 */
function hasOpenCodeOrPiInstalled(options = {}) {
  const statSync = options.statSync || fs.statSync;
  for (const authPath of piAuthPaths(options)) {
    if (isRegularFile(authPath, statSync)) return true;
  }
  for (const dir of nativeOpenCodeDataDirs(options)) {
    if (isRegularFile(path.join(dir, 'opencode.db'), statSync)
      || isRegularFile(path.join(dir, 'opencode-local.db'), statSync)
      || isRegularFile(path.join(dir, 'auth.json'), statSync)) {
      return true;
    }
  }
  return false;
}

/** @param {string} rawProvider */
function canonicalExternalProvider(rawProvider) {
  const key = String(rawProvider || '').trim().toLowerCase();
  if (key === 'anthropic' || key === 'claude' || key === 'claude-code') return 'claude';
  if (key === 'openai-codex' || key === 'openai' || key === 'codex' || key === 'chatgpt') return 'codex';
  if (key === 'google-antigravity' || key === 'antigravity') return 'antigravity';
  if (key === 'github-copilot' || key === 'github-copilot-enterprise' || key === 'copilot') return 'copilot';
  if (key === 'opencode' || key === 'opencode-go') return 'opencode';
  return '';
}

/** @param {string} rawKey @param {any} entry @param {'orca'|'opencode'|'pi'} sourceDetail @param {string} sourceId */
function parseProviderOAuthEntry(rawKey, entry, sourceDetail, sourceId) {
  if (!entry || typeof entry !== 'object') return null;
  const provider = canonicalExternalProvider(rawKey);
  if (!provider) return null;
  const type = String(entry.type || '').trim().toLowerCase();

  if (provider === 'opencode') {
    const lowerKey = String(rawKey || '').trim().toLowerCase();
    if (lowerKey === 'opencode-go' && (type === 'api' || type === 'key') && typeof entry.key === 'string') {
      const apiKey = cleanSecret(entry.key);
      if (!apiKey) return null;
      return {
        provider: 'opencode',
        sourceDetail,
        sourceId,
        apiKey,
        oauth: null,
        identity: goApiIdentity(apiKey)
      };
    }
    if (lowerKey === 'opencode' && type === 'oauth') {
      const access = typeof entry.access === 'string' ? entry.access.trim() : '';
      const metadata = entry.metadata && typeof entry.metadata === 'object' ? entry.metadata : {};
      const orgID = typeof metadata.orgID === 'string' ? metadata.orgID.trim() : '';
      const accountID = typeof metadata.accountID === 'string' ? metadata.accountID.trim() : '';
      const server = metadata.server;
      if (!access || !/^[a-zA-Z0-9._~+/-]+=*$/.test(access)) return null;
      if (!orgID || !/^[a-zA-Z0-9_-]+$/.test(orgID)) return null;
      if (server !== undefined && (!URL.canParse(server) || new URL(server).origin !== OPENCODE_ORIGIN)) return null;
      const member = accountID ? ['account', accountID] : ['credential', sourceId];
      return {
        provider: 'opencode',
        sourceDetail,
        sourceId,
        apiKey: '',
        oauth: {
          access,
          expires: normalizeExpiresMs(entry.expires),
          orgID,
          identity: `go-oauth:${JSON.stringify([orgID, ...member])}`
        },
        identity: `go-oauth:${JSON.stringify([orgID, ...member])}`
      };
    }
    return null;
  }

  if (type !== 'oauth') return null;

  const accessToken = typeof (entry.access ?? entry.accessToken ?? entry.access_token) === 'string'
    ? String(entry.access ?? entry.accessToken ?? entry.access_token).trim()
    : '';
  const refreshToken = typeof (entry.refresh ?? entry.refreshToken ?? entry.refresh_token) === 'string'
    ? String(entry.refresh ?? entry.refreshToken ?? entry.refresh_token).trim()
    : '';
  const expiresAt = normalizeExpiresMs(entry.expires ?? entry.expiresAt ?? entry.expires_at);
  const metadata = entry.metadata && typeof entry.metadata === 'object' ? entry.metadata : {};

  if (provider === 'claude') {
    if (!accessToken && !refreshToken) return null;
    return {
      provider: 'claude',
      sourceDetail,
      sourceId,
      accessToken,
      refreshToken: refreshToken || null,
      expiresAt,
      accountUuid: String(entry.accountUuid || metadata.accountUuid || metadata.accountID || '').trim(),
      organizationUuid: String(entry.organizationUuid || metadata.organizationUuid || metadata.orgID || '').trim(),
      email: String(entry.email || metadata.email || '').trim().toLowerCase(),
      subscriptionType: String(entry.subscriptionType || metadata.subscriptionType || '').trim(),
      rateLimitTier: String(entry.rateLimitTier || metadata.rateLimitTier || '').trim()
    };
  }

  if (provider === 'codex') {
    if (!accessToken) return null;
    const idToken = typeof (entry.idToken ?? entry.id_token ?? metadata.idToken ?? metadata.id_token) === 'string'
      ? String(entry.idToken ?? entry.id_token ?? metadata.idToken ?? metadata.id_token).trim()
      : '';
    const accountId = String(
      entry.accountId
      || entry.account_id
      || metadata.accountId
      || metadata.accountID
      || metadata.workspaceAccountId
      || ''
    ).trim();
    const syntheticAuth = {
      auth_mode: 'chatgpt',
      tokens: {
        access_token: accessToken,
        ...(refreshToken ? { refresh_token: refreshToken } : {}),
        ...(idToken ? { id_token: idToken } : {}),
        ...(accountId ? { account_id: accountId } : {})
      }
    };
    const identity = codexAuthIdentity(syntheticAuth);
    const email = String(entry.email || metadata.email || identity.email || '').trim().toLowerCase();
    const workspaceAccountId = identity.workspaceAccountId || identity.providerAccountId || accountId;
    return {
      provider: 'codex',
      sourceDetail,
      sourceId,
      auth: syntheticAuth,
      accessToken,
      email,
      accountKey: identity.accountKey || '',
      accountLabel: identity.accountLabel || '',
      workspaceAccountId,
      workspaceLabel: String(entry.workspaceLabel || metadata.workspaceLabel || '').trim()
    };
  }

  if (provider === 'antigravity') {
    if (!accessToken && !refreshToken) return null;
    const email = String(entry.email || metadata.email || '').trim().toLowerCase();
    const projectId = String(entry.projectId || entry.project_id || metadata.projectId || '').trim();
    return {
      provider: 'antigravity',
      sourceDetail,
      sourceId,
      email,
      credentials: {
        accessToken,
        refreshToken,
        expiresAt: expiresAt || 0,
        ...(projectId ? { projectId } : {})
      }
    };
  }

  if (provider === 'copilot') {
    // Pi / OpenCode store GitHub Copilot OAuth token in `refresh` (the GitHub gho_ OAuth token
    // used against /copilot_internal/user) and the short-lived Copilot API token in `access`.
    // Prefer the GitHub OAuth token (`refresh`) when it looks like a GitHub token, else `access`.
    const preferredToken = (refreshToken && /^(?:gh[opsu]_|github_pat_)/.test(refreshToken))
      ? refreshToken
      : (accessToken && !accessToken.includes(';') ? accessToken : refreshToken);
    const token = cleanSecret(preferredToken);
    if (!token) return null;
    const enterpriseHost = String(
      entry.enterpriseUrl
      || entry.enterpriseHost
      || metadata.enterpriseUrl
      || metadata.enterpriseHost
      || ''
    ).trim();
    return {
      provider: 'copilot',
      sourceDetail,
      sourceId,
      token,
      enterpriseHost
    };
  }

  return null;
}

/**
 * Read all recognized OAuth entries from an OpenCode SQLite DB (`credential` table)
 * and/or legacy `auth.json` inside a given data directory.
 * @param {string} dataDir
 * @param {'orca'|'opencode'} sourceDetail
 * @param {string} sourcePrefix
 * @param {any} [deps]
 */
function readOpenCodeStoreEntries(dataDir, sourceDetail, sourcePrefix, deps = {}) {
  const statSync = deps.statSync || fs.statSync;
  const readFileSync = deps.readFileSync || fs.readFileSync;
  /** @type {any[]} */
  const entries = [];
  const env = deps.env || process.env;
  const overrideDb = sourceDetail === 'opencode' ? String(env.OPENCODE_DB || '').trim() : '';

  if (overrideDb !== ':memory:') {
    const sqliteMod = resolveSqlite(deps);
    if (sqliteMod) {
      const releasePath = path.join(dataDir, 'opencode.db');
      let dbPath = overrideDb ? path.resolve(dataDir, overrideDb) : releasePath;
      if (!overrideDb && !isRegularFile(releasePath, statSync)) {
        const localDb = path.join(dataDir, 'opencode-local.db');
        if (isRegularFile(localDb, statSync)) dbPath = localDb;
      }
      if (isRegularFile(dbPath, statSync)) {
        let db;
        try {
          db = openDb(dbPath, sqliteMod);
          const hasTable = Boolean(db.prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'credential'"
          ).get());
          if (hasTable) {
            const rows = db.prepare(
              'SELECT id, integration_id, value FROM credential WHERE (active = 1 OR active IS NULL) ORDER BY active DESC, time_created DESC, id DESC'
            ).all();
            for (const row of rows) {
              if (typeof row?.value !== 'string') continue;
              try {
                const parsed = JSON.parse(row.value);
                const record = parseProviderOAuthEntry(
                  String(row.integration_id || ''),
                  parsed,
                  sourceDetail,
                  `${sourcePrefix}:db:${row.id || row.integration_id}`
                );
                if (record) entries.push(record);
              } catch (_) {}
            }
          }
        } catch (_) {
          // Unreadable or locked SQLite DB: skip without failing collection.
        } finally {
          if (db) {
            try { db.close(); } catch (_) {}
          }
        }
      }
    }
  }

  const authJsonPath = path.join(dataDir, 'auth.json');
  if (isRegularFile(authJsonPath, statSync)) {
    try {
      const parsed = JSON.parse(readFileSync(authJsonPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed)) {
          const record = parseProviderOAuthEntry(key, value, sourceDetail, `${sourcePrefix}:auth:${key}`);
          if (record) entries.push(record);
        }
      }
    } catch (_) {}
  }

  return entries;
}

/**
 * Locate candidate OpenCode data directories inside an Orca-managed OpenCode profile folder.
 * @param {string} profileRoot
 * @param {typeof fs.statSync} statSync
 */
function findOpenCodeDataDirsInProfile(profileRoot, statSync) {
  const candidates = [
    profileRoot,
    path.join(profileRoot, 'opencode'),
    path.join(profileRoot, 'xdg-data', 'opencode'),
    path.join(profileRoot, 'data', 'opencode'),
    path.join(profileRoot, 'share', 'opencode'),
    path.join(profileRoot, 'home', '.local', 'share', 'opencode'),
    path.join(profileRoot, 'xdg', 'data', 'opencode')
  ];
  return candidates.filter((dir) => (
    isRegularFile(path.join(dir, 'opencode.db'), statSync)
    || isRegularFile(path.join(dir, 'opencode-local.db'), statSync)
    || isRegularFile(path.join(dir, 'auth.json'), statSync)
  ));
}

/**
 * Discover Orca-managed OpenCode profiles on disk (`opencode-accounts/*` / `opencode-profiles/*`)
 * and optionally enrich with profile paths/labels from `orca account list --json`.
 * @param {any} [deps]
 * @param {any} [orcaSnapshot]
 * @returns {Array<{ profileId: string, label: string, dataDir: string, entries: any[] }>}
 */
function discoverOrcaOpenCodeProfiles(deps = {}, orcaSnapshot = null) {
  const readdirSync = deps.readdirSync || fs.readdirSync;
  const statSync = deps.statSync || fs.statSync;
  const readFileSync = deps.readFileSync || fs.readFileSync;
  /** @type {Array<{ profileId: string, label: string, dataDir: string, entries: any[] }>} */
  const profiles = [];
  const seenDirs = new Set();

  /** @type {Map<string, { label: string, dataDir: string }>} */
  const snapshotMeta = new Map();
  const snapshotAccounts = Array.isArray(orcaSnapshot?.opencode?.accounts) ? orcaSnapshot.opencode.accounts : [];
  for (const account of snapshotAccounts) {
    if (!account || typeof account !== 'object') continue;
    const id = String(account.id || '').trim();
    const label = String(account.label || account.name || account.email || '').trim();
    const hintDir = String(account.xdgDataHome || account.dataDir || account.home || account.dir || '').trim();
    if (id) snapshotMeta.set(id, { label, dataDir: hintDir });
    if (hintDir) {
      for (const dataDir of findOpenCodeDataDirsInProfile(hintDir, statSync)) {
        const canonical = canonicalPath(dataDir, deps);
        if (seenDirs.has(canonical)) continue;
        seenDirs.add(canonical);
        const profileId = id || path.basename(hintDir);
        const entries = readOpenCodeStoreEntries(dataDir, 'orca', `orca-opencode:${profileId}`, deps);
        if (entries.length) profiles.push({ profileId, label: label || profileId, dataDir, entries });
      }
    }
  }

  for (const orcaDir of effectiveOrcaUserDataDirs(deps)) {
    for (const folderName of ['opencode-accounts', 'opencode-profiles']) {
      const root = path.join(orcaDir, folderName);
      /** @type {string[]} */
      let ids;
      try {
        ids = readdirSync(root).sort();
      } catch (_) {
        continue;
      }
      for (const profileId of ids) {
        const profileDir = path.join(root, profileId);
        let label = snapshotMeta.get(profileId)?.label || '';
        if (!label) {
          try {
            const meta = JSON.parse(readFileSync(path.join(profileDir, 'profile.json'), 'utf8'));
            label = String(meta?.label || meta?.name || '').trim();
          } catch (_) {}
        }
        for (const dataDir of findOpenCodeDataDirsInProfile(profileDir, statSync)) {
          const canonical = canonicalPath(dataDir, deps);
          if (seenDirs.has(canonical)) continue;
          seenDirs.add(canonical);
          const entries = readOpenCodeStoreEntries(dataDir, 'orca', `orca-opencode:${profileId}`, deps);
          if (entries.length) {
            profiles.push({ profileId, label: label || profileId, dataDir, entries });
          }
        }
      }
    }
  }

  return profiles;
}

/**
 * Discover OAuth entries stored in Pi (`~/.pi/agent/auth.json`, `PI_CODING_AGENT_DIR/auth.json`)
 * and Oh My Pi (`~/.omp/agent/auth.json`).
 * @param {any} [deps]
 */
function discoverPiOAuthEntries(deps = {}) {
  const statSync = deps.statSync || fs.statSync;
  const readFileSync = deps.readFileSync || fs.readFileSync;
  /** @type {any[]} */
  const entries = [];
  const seenFiles = new Set();

  for (const authPath of piAuthPaths(deps)) {
    if (!isRegularFile(authPath, statSync)) continue;
    const canonical = canonicalPath(authPath, deps);
    if (seenFiles.has(canonical)) continue;
    seenFiles.add(canonical);
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(authPath, 'utf8'));
    } catch (_) {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    for (const [key, value] of Object.entries(parsed)) {
      const record = parseProviderOAuthEntry(key, value, 'pi', `pi:${canonical}:${key}`);
      if (record) entries.push(record);
    }
  }
  return entries;
}

/**
 * Discover OAuth entries from native OpenCode (`opencode.db` / `auth.json`),
 * Orca-managed OpenCode profiles, and Pi/OMP (`auth.json`), filtered by provider.
 * @param {'claude'|'codex'|'antigravity'|'copilot'|'opencode'} provider
 * @param {any} [deps]
 * @param {any} [orcaSnapshot]
 */
function discoverExternalOAuthForProvider(provider, deps = {}, orcaSnapshot = null) {
  if (typeof deps.discoverExternalOAuthForProvider === 'function') {
    return deps.discoverExternalOAuthForProvider(provider, deps, orcaSnapshot) || [];
  }
  const results = [];

  // 1. Orca-managed OpenCode profiles (tagged sourceDetail: 'orca')
  for (const profile of discoverOrcaOpenCodeProfiles(deps, orcaSnapshot)) {
    for (const entry of profile.entries) {
      if (entry.provider === provider) {
        results.push({ ...entry, profileId: profile.profileId, profileLabel: profile.label });
      }
    }
  }

  // 2. Native OpenCode local store (tagged sourceDetail: 'opencode')
  // For `opencode` provider itself, native OpenCode is already handled by its
  // own ambient lane, so skip duplicating it here.
  if (provider !== 'opencode') {
    const seenDirs = new Set();
    for (const dataDir of nativeOpenCodeDataDirs(deps)) {
      const canonical = canonicalPath(dataDir, deps);
      if (seenDirs.has(canonical)) continue;
      seenDirs.add(canonical);
      for (const entry of readOpenCodeStoreEntries(dataDir, 'opencode', 'opencode', deps)) {
        if (entry.provider === provider) results.push(entry);
      }
    }
  }

  // 3. Pi / Oh My Pi auth.json (tagged sourceDetail: 'pi')
  if (provider !== 'opencode') {
    for (const entry of discoverPiOAuthEntries(deps)) {
      if (entry.provider === provider) results.push(entry);
    }
  }

  return results;
}

module.exports = {
  EXTERNAL_SOURCE_DETAILS,
  discoverExternalOAuthForProvider,
  discoverOrcaOpenCodeProfiles,
  discoverPiOAuthEntries,
  hasOpenCodeOrPiInstalled,
  isExternalOAuthSourceDetail,
  nativeOpenCodeDataDirs,
  parseProviderOAuthEntry,
  piAuthPaths
};
