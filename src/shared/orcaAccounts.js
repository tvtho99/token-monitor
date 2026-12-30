// @ts-check
'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { orcaUserDataDirs } = require('./providers/antigravity/acpPaths');
const { quotaGroupRank } = require('./providers/antigravity/corePolicy');
const antigravityOAuth = require('./providers/antigravity/oauth');
const antigravityProbe = require('./providers/antigravity/probe');
const { codexAuthIdentity } = require('./providers/codex/auth');
const { normalizeLimitProvider } = require('./limits/core');
const { envValue, nowIso, pathDelimiterForPlatform } = require('./limits/providerHelpers');
const { abortError } = require('./probeDeadline');

/** @param {NodeJS.Platform} platform */
function platformPathApi(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

const ORCA_MARKER_ENTRIES = Object.freeze([
  'claude-profiles',
  'codex-accounts',
  'antigravity-accounts',
  'orca-runtime.json',
  'host-installation.json',
  'orca-profile-index.json',
  'profiles'
]);

const DEFAULT_ORCA_CLI_TIMEOUT_MS = 8_000;
const ORCA_SELECT_TIMEOUT_MS = 15_000;
const ORCA_SNAPSHOT_CACHE_TTL_MS = 15_000;
const ORCA_SNAPSHOT_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const ORCA_SELECT_MAX_BUFFER_BYTES = 1024 * 1024;
const ORCA_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Select an Orca account via CLI without a shell, with bounded timeout and output.
 * Accepts a UUID for `antigravity` or `codex`, and `'system'` for `codex` only.
 * @param {{ agent: string, account: string, orcaCliPath?: string, execFile?: Function, env?: NodeJS.ProcessEnv, timeoutMs?: number, maxBuffer?: number }} params
 * @returns {Promise<{ ok: boolean, code?: string, timedOut?: boolean }>}
 */
function selectOrcaAccount(params) {
  const agent = params?.agent;
  const rawAccount = typeof params?.account === 'string' ? params.account.trim().toLowerCase() : '';
  const validAgent = agent === 'antigravity' || agent === 'codex';
  const validAccount = ORCA_UUID.test(rawAccount) || (agent === 'codex' && rawAccount === 'system');
  if (!validAgent || !validAccount) {
    return Promise.resolve({ ok: false, code: 'invalid', timedOut: false });
  }
  const cliPath = params.orcaCliPath || findOrcaCliBinary(params);
  if (!cliPath) {
    return Promise.resolve({ ok: false, code: 'orcaUnavailable', timedOut: false });
  }
  const execute = params.execFile || execFile;
  const timeoutMs = Number(params.timeoutMs || ORCA_SELECT_TIMEOUT_MS);
  const maxBuffer = Number(params.maxBuffer || ORCA_SELECT_MAX_BUFFER_BYTES);
  return new Promise(resolve => {
    execute(cliPath, ['account', 'select', '--agent', agent, '--account', rawAccount, '--json'], {
      env: params.env || process.env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer
    }, (/** @type {any} */ error, stdout = '') => {
      if (error?.killed || error?.signal === 'SIGKILL' || error?.code === 'ETIMEDOUT') {
        resolve({ ok: false, code: 'orcaTimeout', timedOut: true });
        return;
      }
      /** @type {any} */
      let parsed = null;
      try { parsed = stdout ? JSON.parse(String(stdout).trim()) : null; } catch { /* handled below */ }
      if (!error && parsed?.ok === true) {
        resolve({ ok: true });
        return;
      }
      const message = String(parsed?.error?.message || parsed?.error || error?.message || '');
      const unavailable = error?.code === 'ENOENT' || /not running|runtime|unreachable|EPERM|ECONNREFUSED/i.test(message);
      resolve({ ok: false, code: unavailable ? 'orcaUnavailable' : 'orcaSwitchFailed', timedOut: false });
    });
  });
}

/** @type {Map<string, { expiresAt: number, value: any, promise: Promise<any> | null }>} */
const snapshotCache = new Map();

function clearOrcaSnapshotCache() {
  snapshotCache.clear();
}

/** @param {string} filePath @param {typeof fs.statSync} statSync */
function isRegularFile(filePath, statSync) {
  try {
    return Boolean(filePath && statSync(filePath).isFile());
  } catch (_) {
    return false;
  }
}

/** @param {string} filePath @param {typeof fs.statSync} statSync */
function isExistingPath(filePath, statSync) {
  try {
    statSync(filePath);
    return true;
  } catch (_) {
    return false;
  }
}

/** @param {string} name @param {any} [options] */
function resolveExecutableOnPath(name, options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const statSync = options.statSync || fs.statSync;
  const pathApi = platformPathApi(platform);
  const trimmed = String(name || '').trim();
  if (!trimmed) return '';
  if (pathApi.isAbsolute(trimmed)) {
    return isRegularFile(trimmed, statSync) ? trimmed : '';
  }
  const pathEnv = envValue(env, 'PATH');
  if (!pathEnv) return '';
  const delimiter = pathDelimiterForPlatform(platform);
  for (const rawEntry of pathEnv.split(delimiter)) {
    const dir = rawEntry.trim().replace(/^"(.*)"$/, '$1');
    if (!dir || !pathApi.isAbsolute(dir)) continue;
    const candidate = pathApi.join(dir, trimmed);
    if (isRegularFile(candidate, statSync)) return candidate;
  }
  return '';
}

/**
 * Resolve Orca user-data directories without leaking host os.homedir() when an
 * isolated test environment object is supplied.
 * @param {any} [options]
 * @returns {string[]}
 */
function effectiveOrcaUserDataDirs(options = {}) {
  const env = options.env;
  const isolatedEnv = Boolean(env && env !== process.env);
  if (!isolatedEnv) return orcaUserDataDirs(options);
  const platform = options.platform || process.platform;
  const homeDir = options.homeDir || env.USERPROFILE || env.HOME || '';
  if (homeDir) return orcaUserDataDirs({ ...options, homeDir, env });
  const mod = platform === 'win32' ? path.win32 : path;
  const roots = new Set();
  const base = platform === 'win32' ? env.APPDATA : platform === 'linux' ? env.XDG_CONFIG_HOME : '';
  if (base && mod.isAbsolute(base)) roots.add(path.join(base, 'orca'));
  if (env.ORCA_USER_DATA_PATH && mod.isAbsolute(env.ORCA_USER_DATA_PATH)) roots.add(env.ORCA_USER_DATA_PATH);
  return [...roots];
}

/**
 * Locate the Orca CLI binary without ever resolving bare `orca` on Linux
 * (where `/usr/bin/orca` is the GNOME Orca screen reader).
 * @param {any} [options]
 * @returns {string}
 */
function findOrcaCliBinary(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const isolatedEnv = Boolean(options.env && options.env !== process.env);
  const homeDir = options.homeDir || (isolatedEnv ? (env.USERPROFILE || env.HOME || '') : os.homedir());
  const statSync = options.statSync || fs.statSync;
  const pathApi = platformPathApi(platform);

  const override = String(env.ORCA_CLI_COMMAND || '').trim();
  if (override) {
    const resolved = resolveExecutableOnPath(override, { platform, env, statSync });
    if (resolved) return resolved;
  }

  /** @type {string[]} */
  const fixedCandidates = [];
  if (platform === 'win32') {
    const localAppData = envValue(env, 'LOCALAPPDATA');
    if (localAppData && pathApi.isAbsolute(localAppData)) {
      fixedCandidates.push(pathApi.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'));
    }
    if (homeDir) {
      fixedCandidates.push(pathApi.join(homeDir, 'AppData', 'Local', 'Programs', 'orca', 'resources', 'bin', 'orca.exe'));
    }
  } else if (platform === 'darwin') {
    if (!isolatedEnv) fixedCandidates.push('/Applications/Orca.app/Contents/Resources/bin/orca');
    if (homeDir) fixedCandidates.push(pathApi.join(homeDir, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'));
    if (!isolatedEnv) fixedCandidates.push('/usr/local/bin/orca', '/opt/homebrew/bin/orca');
  } else {
    if (!isolatedEnv) fixedCandidates.push('/usr/local/bin/orca-ide', '/usr/bin/orca-ide');
    if (homeDir) fixedCandidates.push(pathApi.join(homeDir, '.local', 'bin', 'orca-ide'));
  }

  for (const candidate of fixedCandidates) {
    if (isRegularFile(candidate, statSync)) return candidate;
  }

  const bareName = platform === 'win32' ? 'orca.exe' : platform === 'darwin' ? 'orca' : 'orca-ide';
  return resolveExecutableOnPath(bareName, { platform, env, statSync });
}

/**
 * Fast, synchronous check for whether the Orca desktop app or CLI is installed.
 * @param {any} [options]
 * @returns {boolean}
 */
function isOrcaInstalled(options = {}) {
  const statSync = options.statSync || fs.statSync;
  if (findOrcaCliBinary(options)) return true;
  for (const dir of effectiveOrcaUserDataDirs(options)) {
    if (!isExistingPath(dir, statSync)) continue;
    for (const marker of ORCA_MARKER_ENTRIES) {
      if (isExistingPath(path.join(dir, marker), statSync)) return true;
    }
  }
  return false;
}

/**
 * Canonical filesystem key for deduplicating profile paths across aliases.
 * @param {string} filePath
 * @param {any} [options]
 */
function canonicalPath(filePath, options = {}) {
  const realpathSync = options.realpathSync || fs.realpathSync;
  try {
    return realpathSync(filePath);
  } catch (_) {
    return path.resolve(filePath);
  }
}

/**
 * Discover Claude Code OAuth profiles managed by Orca (`claude-profiles/<id>/home/.credentials.json`).
 * Works even when Orca is closed.
 * @param {any} [options]
 * @returns {Array<{ id: string, profileId: string, homePath: string, credentialPath: string, orcaDir: string }>}
 */
function discoverOrcaClaudeProfiles(options = {}) {
  const readdirSync = options.readdirSync || fs.readdirSync;
  const statSync = options.statSync || fs.statSync;
  const readFileSync = options.readFileSync || fs.readFileSync;
  const results = [];
  const seen = new Set();

  for (const orcaDir of effectiveOrcaUserDataDirs(options)) {
    const profilesRoot = path.join(orcaDir, 'claude-profiles');
    /** @type {string[]} */
    let entries;
    try {
      entries = readdirSync(profilesRoot).sort();
    } catch (_) {
      continue;
    }
    for (const profileId of entries) {
      const profileDir = path.join(profilesRoot, profileId);
      const homePath = path.join(profileDir, 'home');
      const credentialPath = path.join(homePath, '.credentials.json');
      if (!isRegularFile(credentialPath, statSync)) continue;
      const canonical = canonicalPath(credentialPath, options);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      let accountId = profileId;
      try {
        const meta = JSON.parse(readFileSync(path.join(profileDir, 'profile.json'), 'utf8'));
        if (typeof meta?.accountId === 'string' && meta.accountId.trim()) {
          accountId = meta.accountId.trim();
        }
      } catch (_) {}
      results.push({
        id: `orca:${accountId}`,
        profileId: accountId,
        homePath,
        credentialPath,
        orcaDir
      });
    }
  }
  return results;
}

/**
 * Discover Codex OAuth profiles managed by Orca (`codex-accounts/<id>/home/auth.json`).
 * Works even when Orca is closed.
 * @param {any} [options]
 * @returns {Array<{ id: string, profileId: string, homePath: string, authPath: string, email: string, accountKey: string, accountLabel: string, workspaceAccountId: string, workspaceLabel: string, workspaceKind: string, enabled: boolean, source: 'orca' }>}
 */
function discoverOrcaCodexProfiles(options = {}) {
  const readdirSync = options.readdirSync || fs.readdirSync;
  const statSync = options.statSync || fs.statSync;
  const readFileSync = options.readFileSync || fs.readFileSync;
  const results = [];
  const seen = new Set();

  for (const orcaDir of effectiveOrcaUserDataDirs(options)) {
    const accountsRoot = path.join(orcaDir, 'codex-accounts');
    /** @type {string[]} */
    let entries;
    try {
      entries = readdirSync(accountsRoot).sort();
    } catch (_) {
      continue;
    }
    for (const profileId of entries) {
      const homePath = path.join(accountsRoot, profileId, 'home');
      const authPath = path.join(homePath, 'auth.json');
      if (!isRegularFile(authPath, statSync)) continue;
      const canonical = canonicalPath(authPath, options);
      if (seen.has(canonical)) continue;
      seen.add(canonical);
      let auth;
      try {
        auth = JSON.parse(readFileSync(authPath, 'utf8'));
      } catch (_) {
        continue;
      }
      const hasToken = Boolean(
        auth?.tokens?.access_token
        || auth?.access_token
        || auth?.accessToken
      );
      if (!hasToken) continue;
      const identity = codexAuthIdentity(auth);
      results.push({
        id: `orca:${profileId}`,
        profileId,
        homePath,
        authPath,
        email: identity.email || '',
        accountKey: identity.accountKey || '',
        accountLabel: identity.accountLabel || '',
        workspaceAccountId: identity.workspaceAccountId || identity.providerAccountId || '',
        workspaceLabel: '',
        workspaceKind: '',
        enabled: true,
        source: /** @type {'orca'} */ ('orca')
      });
    }
  }
  return results;
}

/**
 * Run `orca account list --json` once with bounded timeout, singleflight dedupe,
 * and short TTL cache so concurrent Claude/Codex/Antigravity probes share one call.
 * Returns `null` when Orca is not installed, not running, or unreachable.
 * @param {any} [deps]
 * @returns {Promise<any | null>}
 */
async function readOrcaAccountSnapshot(deps = {}) {
  if (typeof deps.readOrcaAccountSnapshot === 'function') {
    return deps.readOrcaAccountSnapshot(deps);
  }
  if (deps.signal?.aborted) throw abortError(deps.signal);

  const cliPath = deps.orcaCliPath || findOrcaCliBinary(deps);
  if (!cliPath) return null;

  const nowFn = deps.now || Date.now;
  const nowMs = nowFn();
  const cache = deps.orcaSnapshotCache instanceof Map ? deps.orcaSnapshotCache : snapshotCache;
  const cacheKey = `${cliPath}`;
  const bypassCache = deps.probe === true || deps.orcaSnapshotBypassCache === true;

  if (!bypassCache) {
    const cached = cache.get(cacheKey);
    if (cached) {
      if (cached.promise) return cached.promise;
      if (cached.expiresAt > nowMs) return cached.value;
    }
  }

  const execute = deps.execFile || execFile;
  const timeoutMs = Number(deps.orcaCliTimeoutMs || DEFAULT_ORCA_CLI_TIMEOUT_MS);
  const runPromise = new Promise((resolve, reject) => {
    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch (_) {}
    };
    const child = execute(cliPath, ['account', 'list', '--json'], {
      env: deps.env || process.env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: ORCA_SNAPSHOT_MAX_BUFFER_BYTES
    }, (/** @type {any} */ error, stdout = '') => {
      deps.signal?.removeEventListener?.('abort', onAbort);
      if (deps.signal?.aborted) {
        reject(abortError(deps.signal));
        return;
      }
      if (error || !stdout) {
        resolve(null);
        return;
      }
      try {
        const parsed = JSON.parse(String(stdout).trim());
        resolve(parsed?.ok === true && parsed?.result && typeof parsed.result === 'object' ? parsed.result : null);
      } catch (_) {
        resolve(null);
      }
    });
    deps.signal?.addEventListener?.('abort', onAbort, { once: true });
    if (deps.signal?.aborted) onAbort();
  });

  if (!bypassCache) {
    cache.set(cacheKey, { expiresAt: 0, value: null, promise: runPromise });
  }
  try {
    const value = await runPromise;
    if (!bypassCache && cache.get(cacheKey)?.promise === runPromise) {
      cache.set(cacheKey, {
        expiresAt: nowFn() + Number(deps.orcaSnapshotCacheTtlMs || ORCA_SNAPSHOT_CACHE_TTL_MS),
        value,
        promise: null
      });
    }
    return value;
  } catch (error) {
    if (!bypassCache && cache.get(cacheKey)?.promise === runPromise) {
      cache.delete(cacheKey);
    }
    throw error;
  }
}

/**
 * Index Codex account metadata returned by `orca account list --json`.
 * @param {any} snapshot
 */
function orcaCodexMetadataByProfile(snapshot) {
  /** @type {Map<string, { email: string, workspaceLabel: string, workspaceAccountId: string, providerAccountId: string }>} */
  const byId = new Map();
  /** @type {Map<string, { email: string, workspaceLabel: string, workspaceAccountId: string, providerAccountId: string }>} */
  const byIdentity = new Map();
  const accounts = Array.isArray(snapshot?.codex?.accounts) ? snapshot.codex.accounts : [];
  for (const account of accounts) {
    if (!account || typeof account !== 'object') continue;
    const id = String(account.id || '').trim();
    const email = String(account.email || '').trim().toLowerCase();
    const workspaceAccountId = String(account.workspaceAccountId || account.providerAccountId || '').trim();
    const providerAccountId = String(account.providerAccountId || '').trim();
    const workspaceLabel = String(account.workspaceLabel || '').trim();
    const entry = { email, workspaceLabel, workspaceAccountId, providerAccountId };
    if (id) byId.set(id, entry);
    if (email && workspaceAccountId) byIdentity.set(`${email}:${workspaceAccountId}`, entry);
  }
  return { byId, byIdentity };
}

/**
 * Index Claude account metadata returned by `orca account list --json`.
 * @param {any} snapshot
 */
function orcaClaudeMetadataByProfile(snapshot) {
  /** @type {Map<string, { email: string, organizationUuid: string, organizationName: string, home: string }>} */
  const byId = new Map();
  const accounts = Array.isArray(snapshot?.claude?.accounts) ? snapshot.claude.accounts : [];
  for (const account of accounts) {
    if (!account || typeof account !== 'object') continue;
    const id = String(account.id || '').trim();
    if (!id) continue;
    byId.set(id, {
      email: String(account.email || '').trim().toLowerCase(),
      organizationUuid: String(account.organizationUuid || '').trim(),
      organizationName: String(account.organizationName || '').trim(),
      home: String(account.home || '').trim()
    });
  }
  return byId;
}

/** @param {any} bucket */
function orcaAntigravityBucketKind(bucket) {
  const mins = Number(bucket?.windowMinutes);
  if (mins === 300) return 'session';
  if (mins === 10_080) return 'weekly';
  const id = String(bucket?.id || '').trim().toLowerCase();
  const windowName = String(bucket?.windowName || bucket?.name || '').trim().toLowerCase();
  if (id.endsWith('-5h') || id.endsWith('-session') || /five[\s-]*hour|5[\s-]*h(?:our)?/.test(windowName)) return 'session';
  if (id.endsWith('-weekly') || /\bweekly\b/.test(windowName)) return 'weekly';
  return null;
}

/** @param {any} rateLimits */
function mapOrcaAntigravityWindows(rateLimits) {
  const buckets = Array.isArray(rateLimits?.buckets) ? rateLimits.buckets : [];
  /** @type {Map<string, { session: any[], weekly: any[] }>} */
  const grouped = new Map();

  for (const bucket of buckets) {
    if (!bucket || typeof bucket !== 'object') continue;
    const kind = orcaAntigravityBucketKind(bucket);
    if (!kind) continue;
    const rawGroup = String(bucket.group || '').trim()
      || String(bucket.name || '').split('·')[0].trim();
    const groupName = antigravityProbe._quotaGroupName(rawGroup);
    let entry = grouped.get(groupName);
    if (!entry) {
      entry = { session: [], weekly: [] };
      grouped.set(groupName, entry);
    }
    const used = Number(bucket.usedPercent);
    const hasPercent = bucket.usedPercent !== null && bucket.usedPercent !== undefined && Number.isFinite(used);
    const resetsAt = bucket.resetsAt ? nowIso(bucket.resetsAt) : null;
    entry[kind].push({
      kind,
      label: `${groupName} ${kind === 'session' ? '5-hour' : 'weekly'}`,
      usedPercent: hasPercent ? Math.max(0, Math.min(100, used)) : null,
      resetsAt,
      resetDescription: typeof bucket.resetDescription === 'string' ? bucket.resetDescription : '',
      windowMinutes: kind === 'session' ? 300 : 10_080,
      showMeter: hasPercent
    });
  }

  if (grouped.size > 0) {
    const orderedGroups = [...grouped.entries()].sort((a, b) => quotaGroupRank(a[0]) - quotaGroupRank(b[0]));
    return orderedGroups.flatMap(([, pair]) => [...pair.session, ...pair.weekly]);
  }

  /** @type {any[]} */
  const fallback = [];
  for (const [key, kind, minutes] of /** @type {const} */ ([['session', 'session', 300], ['weekly', 'weekly', 10_080]])) {
    const win = rateLimits?.[key];
    if (!win || typeof win !== 'object') continue;
    const used = Number(win.usedPercent);
    if (win.usedPercent === null || win.usedPercent === undefined || !Number.isFinite(used)) continue;
    fallback.push({
      kind,
      label: `Gemini ${kind === 'session' ? '5-hour' : 'weekly'}`,
      usedPercent: Math.max(0, Math.min(100, used)),
      resetsAt: win.resetsAt ? nowIso(win.resetsAt) : null,
      resetDescription: typeof win.resetDescription === 'string' ? win.resetDescription : '',
      windowMinutes: Number.isFinite(Number(win.windowMinutes)) ? Number(win.windowMinutes) : minutes,
      showMeter: true
    });
  }
  return fallback;
}

/**
 * Convert Orca's Antigravity accounts & rate-limit snapshots into normalized
 * Token Monitor Antigravity limit rows.
 * @param {any} snapshot
 * @param {{ nowMs?: number }} [options]
 */
function mapOrcaAntigravityReadings(snapshot, options = {}) {
  if (!snapshot || typeof snapshot !== 'object') return [];
  const nowMs = options.nowMs ?? Date.now();
  /** @type {Map<string, { email: string, rateLimits: any | null, updatedAtMs: number }>} */
  const byEmail = new Map();

  /** @param {string} rawEmail @param {any} rateLimits */
  const mergeAccount = (rawEmail, rateLimits) => {
    const email = String(rawEmail || '').trim().toLowerCase();
    if (!email || !email.includes('@')) return;
    const updatedAtMs = Number(rateLimits?.updatedAt) || 0;
    const existing = byEmail.get(email);
    if (!existing) {
      byEmail.set(email, { email, rateLimits: rateLimits || null, updatedAtMs });
      return;
    }
    const existingHasOk = existing.rateLimits?.status === 'ok';
    const nextHasOk = rateLimits?.status === 'ok';
    if ((nextHasOk && !existingHasOk) || (nextHasOk === existingHasOk && updatedAtMs > existing.updatedAtMs)) {
      byEmail.set(email, { email, rateLimits: rateLimits || existing.rateLimits, updatedAtMs });
    }
  };

  const listed = Array.isArray(snapshot.antigravity?.accounts) ? snapshot.antigravity.accounts : [];
  for (const account of listed) {
    mergeAccount(account?.email, null);
  }

  const cachedReadings = Array.isArray(snapshot.rateLimits?.antigravityAccounts)
    ? snapshot.rateLimits.antigravityAccounts
    : [];
  for (const entry of cachedReadings) {
    mergeAccount(entry?.email, entry?.rateLimits);
  }

  const activeReading = snapshot.rateLimits?.antigravity;
  const activeEmail = activeReading?.usageMetadata?.account?.email
    || snapshot.antigravity?.currentAccount?.email
    || '';
  if (activeReading && activeEmail) {
    mergeAccount(activeEmail, activeReading);
  }

  const rows = [];
  for (const { email, rateLimits, updatedAtMs } of byEmail.values()) {
    const windows = rateLimits?.status === 'ok' ? mapOrcaAntigravityWindows(rateLimits) : [];
    rows.push(normalizeLimitProvider({
      provider: 'antigravity',
      accountKey: antigravityOAuth.accountKey(email),
      accountLabel: '',
      accountEmail: email,
      source: 'oauth',
      sourceDetail: 'orca',
      status: rateLimits?.status === 'ok' && windows.length > 0 ? 'ok' : 'unavailable',
      updatedAt: nowIso(updatedAtMs || nowMs),
      windows
    }));
  }
  return rows;
}

module.exports = {
  clearOrcaSnapshotCache,
  discoverOrcaClaudeProfiles,
  discoverOrcaCodexProfiles,
  effectiveOrcaUserDataDirs,
  findOrcaCliBinary,
  isOrcaInstalled,
  mapOrcaAntigravityReadings,
  mapOrcaAntigravityWindows,
  orcaClaudeMetadataByProfile,
  orcaCodexMetadataByProfile,
  readOrcaAccountSnapshot,
  selectOrcaAccount
};
