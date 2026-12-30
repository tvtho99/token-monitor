'use strict';

const { accountKey } = require('../../../shared/providers/antigravity/oauth');
const { clearOrcaSnapshotCache, findOrcaCliBinary, selectOrcaAccount: sharedSelectOrcaAccount } = require('../../../shared/orcaAccounts');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORCA_ID_PREFIX = 'orca-';
const COMMANDS = new Set(['status', 'switch']);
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

function orcaAccountsForRenderer(orca) {
  return orca.accounts.map(({ id, email }) => ({ id, email, label: email, source: 'orca' }));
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
  oauthAccounts = () => [],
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
        source: 'orca',
        active: isActive
      };
    });
    return { ok: true, accounts: rows };
  }

  function formatStatusResponse(orca, liveEmail, linked, event, surface) {
    if (surface !== 'dock') {
      return {
        ok: true,
        accounts: orcaAccountsForRenderer(orca),
        liveEmail,
        activeAccountId: orca.activeAccountId ? ORCA_ID_PREFIX + orca.activeAccountId : null
      };
    }
    if (!allowSender(event, surface)) return { ok: true, accounts: [] };
    return projectDockResponse(orca, linked, liveEmail);
  }

  async function handleOrcaSwitch(event, surface, id, uuid) {
    const orca = await readOrca(true);
    if (!orca) {
      onLiveAccount(null);
      return failure('orcaUnavailable');
    }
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
    const liveEmail = publishLiveEmail(after.activeEmail);
    const activeMatched = isOrcaActiveTarget(after, uuid, target.email);
    if (selectResult?.ok !== true) {
      if (selectResult?.timedOut && activeMatched) {
        return formatStatusResponse(after, liveEmail, currentLinks(), event, surface);
      }
      const code = selectResult?.timedOut ? 'orcaTimeout' : (ORCA_ERRORS.has(selectResult?.code) ? selectResult.code : 'orcaSwitchFailed');
      return failure(code);
    }
    if (!activeMatched) return failure('orcaVerifyFailed');

    return formatStatusResponse(after, liveEmail, currentLinks(), event, surface);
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

    let orcaId = null;
    let orcaUuid = null;
    if (command === 'switch') {
      orcaUuid = parseOrcaUuid(input.id);
      if (!orcaUuid) return failure('invalid');
      orcaId = ORCA_ID_PREFIX + orcaUuid;
    }

    busy = true;
    try {
      if (!isInstalled()) {
        onLiveAccount(null);
        return failure('orcaNotInstalled');
      }
      if (command === 'switch') {
        return await handleOrcaSwitch(event, surface, orcaId, orcaUuid);
      }

      const orca = await readOrca(false);
      if (dock && !allowSender(event, surface)) return failure('forbidden');
      if (!orca) {
        onLiveAccount(null);
        return failure('orcaUnavailable');
      }
      const liveEmail = publishLiveEmail(orca.activeEmail);
      return formatStatusResponse(orca, liveEmail, currentLinks(), event, surface);
    } catch {
      onLiveAccount(null);
      return failure('orcaUnavailable');
    } finally {
      busy = false;
    }
  }

  run.readLiveAccount = () => {
    if (platform !== 'win32' || busy) return;
    if (!isInstalled()) {
      onLiveAccount(null);
      return;
    }
    return backgroundRead ||= (async () => {
      try {
        const orca = await readOrca(false);
        if (!orca) {
          onLiveAccount(null);
          return;
        }
        publishLiveEmail(orca.activeEmail);
      } catch {
        onLiveAccount(null);
      }
    })().finally(() => { backgroundRead = null; });
  };
  return run;
}

module.exports = { createAgySwitcher };
