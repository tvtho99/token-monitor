'use strict';

const { spawn } = require('node:child_process');
const path = require('node:path');
const { accountKey } = require('../../../shared/providers/antigravity/oauth');
const { clearOrcaSnapshotCache, findOrcaCliBinary, selectOrcaAccount: sharedSelectOrcaAccount } = require('../../../shared/orcaAccounts');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORCA_ID_PREFIX = 'orca-';
const COMMANDS = new Set(['status', 'switch', 'capture', 'remove']);
const ORCA_ERRORS = new Set(['orcaNotInstalled', 'orcaUnavailable', 'orcaSwitchFailed', 'orcaTimeout', 'orcaVerifyFailed']);

function boundedText(value, limit) {
  return typeof value === 'string' && value.length <= limit && !value.includes('\0') ? value : '';
}

function normalizedEmail(value) {
  return boundedText(value, 255).trim().toLowerCase();
}

function parseOrcaUuid(id) {
  if (typeof id !== 'string' || !id.startsWith(ORCA_ID_PREFIX)) return null;
  const uuid = id.slice(ORCA_ID_PREFIX.length);
  return UUID.test(uuid) ? uuid.toLowerCase() : null;
}

function parseOrcaAntigravity(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.accounts)) return null;
  const accounts = [];
  const seenIds = new Set();
  const byId = new Map();
  for (const entry of raw.accounts) {
    if (!entry || typeof entry !== 'object') continue;
    const rawId = typeof entry.id === 'string' ? entry.id.trim().toLowerCase() : '';
    if (!UUID.test(rawId) || seenIds.has(rawId)) continue;
    const email = normalizedEmail(entry.email);
    if (!email || !email.includes('@')) continue;
    seenIds.add(rawId);
    const normalized = { id: ORCA_ID_PREFIX + rawId, uuid: rawId, email };
    accounts.push(normalized);
    byId.set(rawId, normalized);
  }
  const activeAccountId = typeof raw.activeAccountId === 'string' && UUID.test(raw.activeAccountId.trim())
    ? raw.activeAccountId.trim().toLowerCase()
    : null;
  let activeEmail = null;
  if (activeAccountId && byId.has(activeAccountId)) {
    activeEmail = byId.get(activeAccountId).email;
  } else if (raw.currentAccount && typeof raw.currentAccount === 'object' && raw.currentAccount.identityKnown !== false) {
    const email = normalizedEmail(raw.currentAccount.email);
    if (email && email.includes('@')) activeEmail = email;
  }
  return { accounts, activeAccountId, activeEmail };
}

function withLocalSessions(orca, local) {
  if (!local?.ok || !Array.isArray(local.accounts)) return orca;
  const accounts = [...(orca?.accounts || [])];
  const saved = [];
  for (const row of local.accounts) {
    const email = normalizedEmail(row.email);
    if (typeof row.id !== 'string' || !UUID.test(row.id) || !email.includes('@')) continue;
    const id = 'local-' + row.id;
    saved.push({ id, email });
    if (!accounts.some(entry => entry.email === email)) accounts.push({ id, email, source: 'local' });
  }
  const liveEmail = normalizedEmail(local.liveEmail);
  return {
    accounts, saved,
    activeEmail: liveEmail || orca?.activeEmail || null,
    activeAccountId: liveEmail && liveEmail !== orca?.activeEmail ? null : orca?.activeAccountId || null
  };
}

function isOrcaActiveTarget(after, uuid, targetEmail) {
  if (!after) return false;
  if (after.activeAccountId) return after.activeAccountId === uuid;
  return after.activeEmail === targetEmail;
}

function failure(code) {
  return { ok: false, code };
}

function createAgySwitcher({
  platform = process.platform,
  allowSender,
  runLocal,
  oauthAccounts = () => [],
  queueLimitInvalidation,
  dockAccountLabel = account => account.accountEmail,
  onLiveAccount = () => {},
  readOrcaAccounts = () => Promise.resolve(null),
  selectOrcaAccount = uuid => sharedSelectOrcaAccount({ agent: 'antigravity', account: uuid }),
  clearOrcaCache = clearOrcaSnapshotCache,
  isInstalled = () => Boolean(findOrcaCliBinary())
}) {
  let busy = false;
  let backgroundRead;

  function currentLinks() {
    const linked = new Map();
    for (const account of oauthAccounts()) {
      const email = normalizedEmail(account.accountEmail);
      if (email) linked.set(email, account);
    }
    return linked;
  }

  function publishLiveEmail(email) {
    const normalized = normalizedEmail(email);
    onLiveAccount(normalized ? { provider: 'antigravity', accountEmail: normalized, accountKey: accountKey(normalized) } : null);
    return normalized || null;
  }

  async function readOrca(bypassCache) {
    try {
      const raw = await readOrcaAccounts({ bypassCache: Boolean(bypassCache) });
      return parseOrcaAntigravity(raw);
    } catch {
      return null;
    }
  }

  function projectDockResponse(orca, linked, liveEmail) {
    const peers = orca.accounts.map(entry => {
      const matched = linked.get(entry.email);
      return matched || { provider: 'antigravity', accountKey: accountKey(entry.email), accountEmail: entry.email, accountName: '' };
    });
    const rows = orca.accounts.map((entry, index) => {
      const canonicalKey = accountKey(entry.email);
      const matched = linked.get(entry.email);
      const isActive = orca.activeAccountId
        ? entry.uuid === orca.activeAccountId
        : Boolean(liveEmail && entry.email === liveEmail);
      return {
        accountKey: matched?.accountKey || canonicalKey,
        ...(matched?.accountKey && matched.accountKey !== canonicalKey ? { accountKeyAliases: [canonicalKey] } : {}),
        accountDisplayName: dockAccountLabel(peers[index], peers, index),
        id: entry.id,
        source: entry.source || 'orca',
        active: isActive
      };
    });
    return { ok: true, accounts: rows };
  }

  function formatStatusResponse(orca, liveEmail, linked, event, surface) {
    if (surface !== 'dock') {
      return {
        ok: true,
        accounts: orca.accounts.map(({ id, email, source }) => ({ id, email, label: email, source: source || 'orca' })),
        ...(orca.saved ? { saved: orca.saved } : {}),
        liveEmail,
        activeAccountId: orca.activeAccountId ? ORCA_ID_PREFIX + orca.activeAccountId : null
      };
    }
    if (!allowSender(event, surface)) return { ok: true, accounts: [] };
    return projectDockResponse(orca, linked, liveEmail);
  }

  async function localRequest(command, id, email) {
    if (!runLocal) return null;
    try {
      let oauthEmails = [];
      if (command === 'capture') {
        const expected = normalizedEmail(email);
        if (!expected || !currentLinks().has(expected)) return failure('oauthRequired');
        oauthEmails = [expected];
      } else if (command === 'switch') {
        oauthEmails = [...currentLinks().keys()];
      }
      return await runLocal({ command, id, oauthEmails });
    } catch {
      return failure('unavailable');
    }
  }

  async function refreshQuotas(reason) {
    try {
      await queueLimitInvalidation?.({ provider: 'antigravity' }, reason);
    } catch {
      console.warn('[antigravity] Quota refresh failed');
    }
  }

  async function handleOrcaSwitch(event, surface, id, uuid) {
    const orca = await readOrca(true);
    if (!orca) return failure('orcaUnavailable');
    if (!allowSender(event, surface)) return failure('forbidden');
    const target = orca.accounts.find(account => account.id === id);
    if (!target) return failure('notFound');

    let selectResult;
    try {
      selectResult = await selectOrcaAccount(uuid);
    } catch {
      selectResult = { ok: false, code: 'orcaSwitchFailed', timedOut: false };
    }
    clearOrcaCache();

    const after = await readOrca(true);
    if (!after) {
      onLiveAccount(null);
      if (selectResult?.ok === true) return failure('orcaVerifyFailed');
      const code = selectResult?.timedOut ? 'orcaTimeout' : (ORCA_ERRORS.has(selectResult?.code) ? selectResult.code : 'orcaSwitchFailed');
      return failure(code);
    }
    const local = await localRequest('status');
    // Orca can confirm its selection before Windows has switched the live session.
    const nativeEmail = local?.ok ? local.liveEmail : null;
    const liveEmail = publishLiveEmail(runLocal ? nativeEmail : after.activeEmail);
    const activeMatched = isOrcaActiveTarget(after, uuid, target.email);
    if (selectResult?.ok !== true && !(selectResult?.timedOut && activeMatched)) {
      const code = selectResult?.timedOut ? 'orcaTimeout' : (ORCA_ERRORS.has(selectResult?.code) ? selectResult.code : 'orcaSwitchFailed');
      return failure(code);
    }
    if (!activeMatched || liveEmail !== target.email) return failure('orcaVerifyFailed');

    const state = withLocalSessions(after, local);
    const linked = currentLinks();
    void refreshQuotas('system-account-switch');
    if (!allowSender(event, surface)) return failure('forbidden');
    return formatStatusResponse(state, liveEmail, linked, event, surface);
  }

  async function run(event, command, input = {}, surface = 'settings') {
    if (platform !== 'win32') return failure('unavailable');
    const dock = surface === 'dock';
    if (!allowSender(event, surface)) return failure('forbidden');
    if (!COMMANDS.has(command) || !input || typeof input !== 'object' || Array.isArray(input)) return failure('invalid');
    if (backgroundRead) {
      await backgroundRead;
      if (!allowSender(event, surface)) return failure('forbidden');
    }
    if (busy) return failure('busy');

    const localId = typeof input.id === 'string' && input.id.startsWith('local-') ? input.id.slice(6) : '';
    const uuid = command === 'switch' && parseOrcaUuid(input.id);
    if ((command === 'switch' && !uuid) || command === 'remove') {
      if (!runLocal || !UUID.test(localId)) return failure('invalid');
    }
    if (command === 'capture' || command === 'remove') {
      if (dock || !runLocal) return failure('invalid');
    }

    busy = true;
    try {
      if (!dock && command === 'status' && input.refreshQuotas === true) {
        clearOrcaCache();
        void refreshQuotas('manual');
      }
      const installed = isInstalled();
      if (uuid) {
        if (!installed) return failure('orcaNotInstalled');
        return await handleOrcaSwitch(event, surface, ORCA_ID_PREFIX + uuid, uuid);
      }
      const orca = installed ? await readOrca(command !== 'status') : null;
      if (!allowSender(event, surface)) return failure('forbidden');
      if (command === 'switch' && orca) {
        // Orca may have restarted since the offline list was displayed.
        const local = await localRequest('status');
        const target = local?.accounts?.find(row => row.id === localId);
        if (!target || !allowSender(event, surface)) return failure('notFound');
        const matches = orca.accounts.filter(entry => entry.email === normalizedEmail(target.email));
        if (matches.length > 1) return failure('invalid');
        if (matches.length) return await handleOrcaSwitch(event, surface, matches[0].id, matches[0].uuid);
      }
      const local = await localRequest(command, localId || undefined, input.email);
      if (!allowSender(event, surface)) return failure('forbidden');
      if (local && !local.ok && (!orca || command !== 'status')) {
        return failure(local.code === 'switchFailed' ? (local.rolledBack ? 'restored' : 'recoveryFailed') : local.code);
      }
      const state = withLocalSessions(orca, local);
      if (!state) {
        if (!installed) onLiveAccount(null);
        return failure(installed ? 'orcaUnavailable' : 'orcaNotInstalled');
      }
      const liveEmail = publishLiveEmail(state.activeEmail);
      const linked = currentLinks();
      if (command === 'switch') {
        clearOrcaCache();
        void refreshQuotas('system-account-switch');
      }
      return formatStatusResponse(state, liveEmail, linked, event, surface);
    } catch {
      onLiveAccount(null);
      return failure('orcaUnavailable');
    } finally {
      busy = false;
    }
  }

  run.readLiveAccount = () => {
    if (platform !== 'win32' || busy) return;
    if (!isInstalled() && !runLocal) {
      onLiveAccount(null);
      return;
    }
    return backgroundRead ||= (async () => {
      // A failed poll says nothing about selection. Clearing it picks the lowest quota.
      try {
        const orca = isInstalled() ? await readOrca(false) : null;
        const local = await localRequest('status');
        if (local?.ok && local.liveEmail) publishLiveEmail(local.liveEmail);
        else if (orca) publishLiveEmail(orca.activeEmail);
      } catch {
        onLiveAccount(null);
      }
    })().finally(() => { backgroundRead = null; });
  };
  return run;
}

const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_REPLY_BYTES = 192 * 1024;

function runAgySwitcherHelper(executable, request) {
  const payload = JSON.stringify(request);
  if (Buffer.byteLength(payload) >= MAX_REQUEST_BYTES) throw new Error('AGY helper request exceeds limit');
  return new Promise((resolve, reject) => {
    const { APPDATA, LOCALAPPDATA, SystemRoot, WINDIR } = process.env;
    const child = spawn(executable, [], {
      cwd: path.dirname(executable), env: { APPDATA, LOCALAPPDATA, SystemRoot, WINDIR },
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
    });
    const chunks = [];
    let length = 0;
    let stdinFailed = false;
    child.stdout.on('data', chunk => {
      length += chunk.length;
      if (length <= MAX_REPLY_BYTES) chunks.push(chunk);
    });
    child.stdin.on('error', () => { stdinFailed = true; });
    child.on('error', () => reject(new Error('AGY helper unavailable')));
    child.on('close', code => {
      // Wait for the native transaction to complete even if the reply overflows.
      if (code !== 0 || stdinFailed || length > MAX_REPLY_BYTES) {
        reject(new Error('AGY helper did not complete'));
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid AGY helper reply'));
      }
    });
    child.stdin.end(payload, 'utf8');
  });
}

module.exports = { createAgySwitcher, runAgySwitcherHelper };
