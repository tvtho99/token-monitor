'use strict';
const { mergedOwnerAccounts } = require('../../limits/ownerAccountSlots');

// Antigravity limits provider: RPC snapshot plus the OAuth/probe helpers in
// this folder. Reached through providerFetchers() in src/shared/limits/collector.js.

const antigravityOAuth = require('./oauth');
const { readAntigravityCliQuota } = require('./cliQuota');
const { cliDeviceKey } = require('./cliDeviceKey');
const { normalizeAntigravityQuotaSource } = require('./quotaSource');
const antigravityProbe = require('./probe');
const { quotaGroupFromLabel } = require('./corePolicy');
const {
  normalizeLimitProvider
} = require('../../limits/core');
const { hashKey } = require('../../hashKey');
const { mapOrcaAntigravityReadings, readOrcaAccountSnapshot } = require('../../orcaAccounts');
const { discoverExternalOAuthForProvider, isExternalOAuthSourceDetail } = require('../../externalOAuthSources');
const { defaultDeviceId } = require('../../config');
const {
  cleanPlanText,
  nowIso,
  planLabelFromParts,
  providerStatusFromError
} = require('../../limits/providerHelpers');

function groupedWindowGroupKey(window) {
  if (typeof window?.windowMinutes !== 'number') return '';
  return quotaGroupFromLabel(window.label).toLowerCase();
}

function mergeMissingOAuthGroups(local, existing) {
  const localGroups = new Set(local.windows.map(groupedWindowGroupKey).filter(Boolean));
  if (localGroups.size === 0) return local;
  const missingWindows = existing.windows.filter((window) => {
    const groupKey = groupedWindowGroupKey(window);
    return groupKey && !localGroups.has(groupKey);
  });
  if (missingWindows.length === 0) return local;
  const merged = normalizeLimitProvider({ ...local, windows: [...local.windows, ...missingWindows] });
  return { ...merged, rpcSourceKey: local.rpcSourceKey };
}

function antigravityPlanLabelFromParts(...parts) {
  const text = parts.map((part) => String(part || '').trim()).find(Boolean) || '';
  const raw = cleanPlanText(text, ['google', 'ai', 'antigravity']);
  if (!raw) return '';
  return planLabelFromParts(raw);
}

function mapAntigravitySnapshot(snapshot, { nowMs, source = 'rpc', account = null, deviceId } = {}) {
  const updatedAt = nowIso(nowMs ?? Date.now());
  const accountEmail = String(snapshot?.accountEmail || account?.accountEmail || '').trim().toLowerCase();
  const accountLabel = snapshot?.accountPlan ? antigravityPlanLabelFromParts(snapshot.accountPlan) : '';
  const accountKey = accountEmail ? antigravityOAuth.accountKey(accountEmail)
    : source === 'cli' ? cliDeviceKey(deviceId || defaultDeviceId())
      : hashKey('antigravity', snapshot?.accountPlan || account?.id || 'default');
  const legacyPools = source === 'oauth' ? snapshot?.pools || [] : [];
  const windows = Array.isArray(snapshot?.windows)
    ? snapshot.windows.map((window) => ({
        kind: window.kind,
        label: window.name,
        usedPercent: typeof window.remainingFraction === 'number'
          ? Math.max(0, Math.min(100, (1 - window.remainingFraction) * 100))
          : null,
        resetsAt: window.resetTime || null,
        resetDescription: window.resetDescription || '',
        windowMinutes: window.kind === 'session' ? 300 : window.kind === 'weekly' ? 10_080 : null,
        showMeter: window.showMeter !== false
      }))
    : legacyPools.map((pool) => ({
        kind: 'weekly',
        label: pool.name,
        usedPercent: Number.isFinite(pool.remainingFraction)
          ? Math.max(0, Math.min(100, (1 - pool.remainingFraction) * 100))
          : null,
        resetsAt: pool.resetTime || null,
        windowMinutes: null,
        showMeter: Number.isFinite(pool.remainingFraction)
      }));
  const row = normalizeLimitProvider({
    provider: 'antigravity',
    accountKey,
    accountLabel,
    accountEmail,
    source,
    sourceDetail: snapshot?.sourceDetail || '',
    // OAuth can identify the account and plan even when Google withholds both
    // quota payloads. Preserve that identity, but do not present an empty
    // response as a live zero-usage quota.
    status: windows.length > 0 ? 'ok' : 'unavailable',
    updatedAt,
    windows
  });
  return source === 'rpc' ? { ...row, rpcSourceKey: snapshot?.sourceKey ?? null } : row;
}

function antigravityAccountError(account, error, nowMs) {
  const verificationRequired = error?.status === 'verificationRequired';
  return normalizeLimitProvider({
    provider: 'antigravity',
    accountKey: account?.accountKey || antigravityOAuth.accountKey(account?.accountEmail),
    accountLabel: '',
    accountEmail: account?.accountEmail || '',
    source: 'oauth',
    sourceDetail: 'oauth',
    status: verificationRequired
      ? 'unauthorized'
      : error?.status === 'permissionDenied' ? 'unavailable' : providerStatusFromError(error),
    ...(verificationRequired ? { actionRequired: 'accountVerification' } : {}),
    updatedAt: nowIso(nowMs),
    windows: []
  });
}

const RPC_SOURCE_BINDINGS_STATE_KEY = 'antigravity.rpc-source-bindings';
const RPC_SOURCE_BINDINGS_MAX_ENTRIES = 16;

// A process kind can expose several sources across app restarts. Remember which
// source produced each account's reading so an authentication rejection clears
// only that reading, capped like the existing runtime identity caches.
function commitAcceptedReading(input, row, providerRuntimeState, deps = {}) {
  const { source, sourceDetail, accountKey } = row;
  if (source !== 'rpc' || !accountKey || !Object.hasOwn(input, 'rpcSourceKey')) return;
  if (input.accountEmail) deps.onAntigravityLocalAccountObserved?.(input.accountEmail);
  if (!sourceDetail) return;
  const sourceKey = input.rpcSourceKey;
  let bindings = providerRuntimeState.get(RPC_SOURCE_BINDINGS_STATE_KEY);
  if (!(bindings instanceof Map)) {
    if (!sourceKey) return;
    bindings = new Map();
    providerRuntimeState.set(RPC_SOURCE_BINDINGS_STATE_KEY, bindings);
  }
  const key = `${sourceDetail}:${accountKey}`;
  bindings.delete(key);
  // An alternate endpoint of the same process proves no process credential. Its
  // reading must not stay bound to one, or a later rejection replaces it.
  if (!sourceKey) {
    if (bindings.size === 0) providerRuntimeState.delete(RPC_SOURCE_BINDINGS_STATE_KEY);
    return;
  }
  // A source serves one account at a time; a same-process account switch must
  // not leave the previous account bound to it.
  for (const [boundKey, boundSource] of bindings) {
    if (boundSource === sourceKey) bindings.delete(boundKey);
  }
  bindings.set(key, sourceKey);
  while (bindings.size > RPC_SOURCE_BINDINGS_MAX_ENTRIES) bindings.delete(bindings.keys().next().value);
}

function rpcSourceKeyForAccount(sourceDetail, accountKey, deps = {}) {
  if (!(deps.providerRuntimeState instanceof Map)) return '';
  return deps.providerRuntimeState.get(RPC_SOURCE_BINDINGS_STATE_KEY)?.get(`${sourceDetail}:${accountKey}`) || '';
}

function anonymousRpcRemoval(reading, options, deps) {
  if (!reading?.accountEmail || reading.status !== 'ok' || !reading.rpcSourceKey) return null;
  const previous = options.previousLimits?.providers?.find(row =>
    row.provider === 'antigravity' && row.source === 'rpc' && !row.accountEmail
    && row.sourceDetail === reading.sourceDetail && row.accountKey
    && rpcSourceKeyForAccount(row.sourceDetail, row.accountKey, deps) === reading.rpcSourceKey);
  if (!previous) return null;
  return { provider: 'antigravity', accountKey: previous.accountKey, removed: true,
    replacementAccount: { accountKey: reading.accountKey } };
}

async function readOrcaAntigravity(options, deps, nowMs) {
  if (options.orcaAccountSyncEnabled === false || deps.probe === true || deps.orcaAccountSync === false) {
    return { enabled: false, reachable: false, rows: [], externalEntries: [] };
  }
  const isolatedMock = Boolean((deps.antigravityCliQuota || deps.antigravityProbe) && !deps.readOrcaAccountSnapshot && !deps.discoverExternalOAuthForProvider);
  if (isolatedMock) {
    return { enabled: true, reachable: false, rows: [], externalEntries: [] };
  }
  const snapshot = (deps.antigravityCliQuota || deps.antigravityProbe) && !deps.readOrcaAccountSnapshot
    ? null
    : await readOrcaAccountSnapshot(deps);
  let externalEntries;
  try {
    externalEntries = discoverExternalOAuthForProvider('antigravity', deps, snapshot);
  } catch (_) {
    externalEntries = [];
  }
  return {
    enabled: true,
    reachable: Boolean(snapshot),
    rows: snapshot ? mapOrcaAntigravityReadings(snapshot, { nowMs }) : [],
    externalEntries
  };
}

async function fetchExternalAntigravityOAuthRows(entries, existingKeys, scope, deps, nowMs) {
  const candidates = [];
  const seenKeys = new Set(existingKeys);
  for (const entry of entries || []) {
    if (scope?.sourceDetail && scope.sourceDetail !== entry.sourceDetail) continue;
    const key = entry.email ? antigravityOAuth.accountKey(entry.email) : '';
    if (key && seenKeys.has(key)) continue;
    if (scope && key && scope.accountKey && scope.accountKey !== key) continue;
    if (scope && entry.email && scope.accountEmail && scope.accountEmail !== entry.email) continue;
    if (key) seenKeys.add(key);
    candidates.push(entry);
  }
  if (!candidates.length) return [];
  const settled = await Promise.all(candidates.map(async (entry) => {
    const account = {
      id: `${entry.sourceDetail}:${entry.sourceId}`,
      accountKey: entry.email ? antigravityOAuth.accountKey(entry.email) : '',
      accountEmail: entry.email || '',
      credentials: entry.credentials
    };
    try {
      const snapshot = await antigravityOAuth.fetchRemoteSnapshot(account, {
        ...deps,
        collapsePools: antigravityProbe._collapsePools,
        quotaSummaryWindows: antigravityProbe._quotaSummaryWindows
      });
      return mapAntigravitySnapshot(
        { ...snapshot, sourceDetail: entry.sourceDetail },
        { nowMs, source: 'oauth', account }
      );
    } catch (error) {
      const errRow = antigravityAccountError(account, error, nowMs);
      return errRow.accountKey ? { ...errRow, sourceDetail: entry.sourceDetail } : null;
    }
  }));
  return settled.filter(Boolean);
}

function retireRemovedOrcaAntigravityRows(currentRows, previousRows, scope, orcaState) {
  if (scope) return [];
  const represented = new Set(currentRows.map((row) => row?.accountKey).filter(Boolean));
  return previousRows
    .filter((old) => {
      if (old.provider !== 'antigravity' || !isExternalOAuthSourceDetail(old.sourceDetail) || !old.accountKey) return false;
      if (represented.has(old.accountKey)) return false;
      // Retain previously synced Orca rows while Orca is temporarily closed;
      // on-disk OpenCode/Pi sources are always readable synchronously.
      if (old.sourceDetail === 'orca' && orcaState.enabled && !orcaState.reachable) return false;
      return true;
    })
    .map((old) => ({ provider: 'antigravity', accountKey: old.accountKey, removed: true }));
}

function filterOrcaRowsByScope(rows, scope) {
  if (!scope) return rows;
  if (scope.sourceDetail && !isExternalOAuthSourceDetail(scope.sourceDetail)) return [];
  return rows.filter((row) => (!scope.sourceDetail || scope.sourceDetail === row.sourceDetail)
    && (!scope.accountKey || scope.accountKey === row.accountKey)
    && (!scope.accountEmail || scope.accountEmail === row.accountEmail));
}

async function fetchAntigravityLimits(options = {}, deps = {}) {
  if (options.antigravityAccountSlots?.length) options = { ...options, antigravityManagedAccounts: mergedOwnerAccounts(options, 'antigravity', options.antigravityManagedAccounts || []).map(account => ({ ...account, credentials: account.credentials })) };
  const nowMs = (deps.now || Date.now)();
  const probeFn = deps.antigravityProbe || antigravityProbe.probe;
  const quotaSource = normalizeAntigravityQuotaSource(options.antigravityQuotaSource);
  const scope = options.limitRefreshScope?.provider === 'antigravity' ? options.limitRefreshScope : null;
  const accounts = antigravityOAuth.normalizeManagedAccounts(
    options.antigravityManagedAccounts || deps.antigravityManagedAccounts,
    { includeCredentials: true }
  )
    .filter((account) => account.enabled !== false)
    .filter((account) => !scope
      || (!scope.accountKey || scope.accountKey === account.accountKey)
      && (!scope.accountEmail || scope.accountEmail === account.accountEmail));

  // Keep the CLI scoped to its own observed login. Managed Google accounts
  // refresh through their own sources even when only one is configured.
  const previousRows = options.previousLimits?.providers || [];
  const retireLocalSource = (row, source) => row?.status === 'ok'
    ? previousRows.filter(old => old.provider === 'antigravity' && old.source === source
      && old.accountKey && old.accountKey !== row.accountKey)
      .map(old => ({ provider: 'antigravity', accountKey: old.accountKey, removed: true,
        replacementAccount: { accountKey: row.accountKey } }))
    : [];

  if (quotaSource === 'cli' && scope) {
    const isExternalTarget = isExternalOAuthSourceDetail(scope.sourceDetail) || previousRows.some((old) => (
      old.provider === 'antigravity' && isExternalOAuthSourceDetail(old.sourceDetail) && old.accountKey
      && ((scope.accountKey && old.accountKey === scope.accountKey)
        || (scope.accountEmail && old.accountEmail === scope.accountEmail))
    ));
    if (!isExternalTarget) return [];
    const orca = await readOrcaAntigravity(options, deps, nowMs);
    const orcaScoped = filterOrcaRowsByScope(orca.rows, scope);
    const externalScoped = await fetchExternalAntigravityOAuthRows(
      orca.externalEntries,
      orcaScoped.map((row) => row.accountKey).filter(Boolean),
      scope,
      deps,
      nowMs
    );
    return [...orcaScoped, ...externalScoped];
  }

  if (quotaSource === 'cli' || (quotaSource === 'auto' && accounts.length === 0 && !scope)) {
    const orca = await readOrcaAntigravity(options, deps, nowMs);
    const externalRows = await fetchExternalAntigravityOAuthRows(
      orca.externalEntries,
      orca.rows.map((row) => row.accountKey).filter(Boolean),
      scope,
      deps,
      nowMs
    );
    const combinedExternal = [...orca.rows, ...externalRows];
    if (combinedExternal.length > 0) {
      const providers = [...combinedExternal];
      if (quotaSource === 'auto') {
        const local = await probeFn(deps).then(
          (snapshot) => mapAntigravitySnapshot(snapshot, { nowMs, source: 'rpc' }),
          () => null
        );
        if (local?.accountKey) {
          const duplicateIndex = providers.findIndex((row) => row.accountKey === local.accountKey);
          if (duplicateIndex < 0) providers.unshift(local);
          else if (local.status === 'ok') {
            providers[duplicateIndex] = { ...mergeMissingOAuthGroups(local, providers[duplicateIndex]), oauthReading: providers[duplicateIndex] };
          }
          const removal = anonymousRpcRemoval(local, options, deps);
          if (removal) providers.push(removal);
        }
      }
      const replacement = providers.find((row) => row.status === 'ok');
      if (previousRows.some((old) => old.provider === 'antigravity' && old.source === 'cli' && !old.accountKey)) {
        providers.push({ provider: 'antigravity', source: 'cli', removed: true });
      }
      if (replacement) providers.push(...retireLocalSource(replacement, 'cli'));
      providers.push(...retireRemovedOrcaAntigravityRows(providers, previousRows, scope, orca));
      return providers;
    }

    const readCli = deps.antigravityCliQuota || readAntigravityCliQuota;
    const withOrcaRemovals = (value) => {
      const list = Array.isArray(value) ? value : [value];
      const orcaRemovals = retireRemovedOrcaAntigravityRows(list, previousRows, scope, orca);
      if (!orcaRemovals.length) return value;
      return [...list, ...orcaRemovals];
    };
    let cliStatus = 'notConfigured';
    try {
      const cli = await readCli(deps);
      if (cli) {
        const reading = mapAntigravitySnapshot(cli, { nowMs, source: 'cli', deviceId: options.deviceId });
        const removals = retireLocalSource(reading, 'cli');
        return withOrcaRemovals(removals.length ? [reading, ...removals] : reading);
      }
    } catch (error) {
      if (deps.signal?.aborted) throw error;
      deps.noteLimitFailure?.(error, { source: 'cli' });
      cliStatus = providerStatusFromError(error);
    }
    const previousCli = previousRows.find(row => row.provider === 'antigravity'
      && row.source === 'cli' && row.windows?.length);
    const staleCli = previousCli && { ...previousCli, status: 'unavailable' };
    if (quotaSource === 'cli') {
      return withOrcaRemovals(staleCli || normalizeLimitProvider({
        provider: 'antigravity', source: 'cli', status: cliStatus, updatedAt: nowIso(nowMs), windows: []
      }));
    }
    try {
      const reading = mapAntigravitySnapshot(await probeFn(deps), { nowMs, source: 'rpc' });
      if (staleCli && reading.status !== 'ok') return withOrcaRemovals(staleCli);
      const removal = anonymousRpcRemoval(reading, options, deps);
      const removals = retireLocalSource(reading, 'cli');
      if (removal) removals.push(removal);
      return withOrcaRemovals(removals.length ? [reading, ...removals] : reading);
    } catch (error) {
      if (deps.signal?.aborted) throw error;
      const base = {
        provider: 'antigravity',
        source: 'rpc',
        updatedAt: nowIso(nowMs),
        windows: []
      };
      const sourceFailures = error?.sourceFailures;
      let status = providerStatusFromError(sourceFailures ? error.cause : error);
      if (sourceFailures) {
        for (const { source, error: cause } of sourceFailures.values()) deps.noteLimitFailure?.(cause, { source });
        const previous = (options.previousLimits?.providers || []).filter(row => row.provider === 'antigravity');
        const rows = previous.filter(row => row.source === 'rpc' && row.accountKey)
          .map(({ accountKey, accountLabel, accountEmail, sourceDetail }) => {
            const sourceKey = rpcSourceKeyForAccount(sourceDetail, accountKey, deps);
            const failure = sourceKey ? sourceFailures.get(sourceKey) : null;
            return normalizeLimitProvider({
              ...base, accountKey, accountLabel, accountEmail, sourceDetail,
              status: providerStatusFromError(failure?.error)
            });
          });
        if (rows.length) {
          if (staleCli) return withOrcaRemovals([staleCli, ...rows]);
          return withOrcaRemovals(rows.length === 1 ? rows[0] : rows);
        }
        if (previous.some(row => row.windows.length)) status = 'unavailable';
      } else deps.noteLimitFailure?.(error, { source: 'rpc' });
      return withOrcaRemovals(staleCli || normalizeLimitProvider({ ...base, status }));
    }
  }

  const localPromise = scope || quotaSource !== 'auto'
    ? Promise.resolve(null)
    : probeFn(deps).then(
        (snapshot) => mapAntigravitySnapshot(snapshot, { nowMs, source: 'rpc' }),
        () => null
      );
  const remotePromise = Promise.all(accounts.map(async (account) => {
    try {
      const snapshot = await antigravityOAuth.fetchRemoteSnapshot(account, {
        ...deps,
        collapsePools: antigravityProbe._collapsePools,
        quotaSummaryWindows: antigravityProbe._quotaSummaryWindows,
        onCredentialRenewed: (managedAccount, credentials, previous) => (
          deps.onAntigravityCredentialsRenewed?.({ account: managedAccount, credentials, previous })
        )
      });
      return mapAntigravitySnapshot(snapshot, { nowMs, source: 'oauth', account });
    } catch (error) {
      return antigravityAccountError(account, error, nowMs);
    }
  }));
  const orcaPromise = readOrcaAntigravity(options, deps, nowMs);
  const [local, remote, orca] = await Promise.all([localPromise, remotePromise, orcaPromise]);
  const providers = [...remote];
  for (const orcaRow of filterOrcaRowsByScope(orca.rows, scope)) {
    if (!providers.some((row) => row.accountKey === orcaRow.accountKey)) {
      providers.push(orcaRow);
    }
  }
  const externalRows = await fetchExternalAntigravityOAuthRows(
    orca.externalEntries,
    providers.map((row) => row.accountKey).filter(Boolean),
    scope,
    deps,
    nowMs
  );
  for (const row of externalRows) {
    if (!providers.some((existing) => existing.accountKey === row.accountKey)) {
      providers.push(row);
    }
  }
  if (local?.accountKey) {
    const duplicateIndex = providers.findIndex((provider) => provider.accountKey === local.accountKey);
    if (duplicateIndex < 0) {
      providers.unshift(local);
    } else if (local.status === 'ok') {
      const oauthReading = providers[duplicateIndex];
      providers[duplicateIndex] = { ...mergeMissingOAuthGroups(local, oauthReading), oauthReading };
    }
  }
  const removal = anonymousRpcRemoval(local, options, deps);
  if (removal) providers.push(removal);
  if (!scope) {
    if (previousRows.some(old => old.provider === 'antigravity' && old.source === 'cli' && !old.accountKey)) {
      providers.push({ provider: 'antigravity', source: 'cli', removed: true });
    }
    const replacement = providers.find(row => row.status === 'ok');
    providers.push(...(replacement
      ? retireLocalSource(replacement, 'cli')
      : previousRows
        .filter(old => old.provider === 'antigravity' && old.source === 'cli' && old.accountKey)
        .map(old => ({ provider: 'antigravity', accountKey: old.accountKey, removed: true }))));
    providers.push(...retireRemovedOrcaAntigravityRows(providers, previousRows, scope, orca));
  }
  return providers;
}

module.exports = {
  commitAcceptedReading,
  fetchAntigravityLimits
};
