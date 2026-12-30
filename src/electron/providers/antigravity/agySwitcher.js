'use strict';

const { execFile, spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { accountKey } = require('../../../shared/providers/antigravity/oauth');
const { findOrcaCliBinary, clearOrcaSnapshotCache } = require('../../../shared/orcaAccounts');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ORCA_ID_PREFIX = 'orca-';
const COMMANDS = new Set(['status', 'switch']);
const GUARD_ERRORS = new Set(['invalid', 'io', 'legacyRunning', 'blocked', 'processesChanged', 'processScanFailed']);
const ORCA_ERRORS = new Set(['orcaUnavailable', 'orcaSwitchFailed', 'orcaTimeout', 'orcaVerifyFailed']);
const CONFIRMATION_LIFETIME_MS = 60_000;
const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_REPLY_BYTES = 64 * 1024;
const ORCA_SELECT_TIMEOUT_MS = 15_000;
const ORCA_SELECT_MAX_BUFFER_BYTES = 1024 * 1024;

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

function blockersFromNative(blockers) {
  if (!Array.isArray(blockers) || blockers.length > 128 || blockers.length === 0) return [];
  if (!blockers.every(item => Number.isInteger(item?.pid) && item.pid > 0 && item.pid <= 0xffffffff
    && boundedText(item.name, 260) && typeof item.startedAt === 'string' && /^[a-f0-9]{16}$/.test(item.startedAt))) return [];
  return blockers.map(({ pid, name, startedAt }) => ({ pid, name, startedAt }));
}

function failure(code) {
  return { ok: false, code };
}

function selectOrcaAccountWithCli(uuid) {
  if (!UUID.test(uuid)) return Promise.resolve({ ok: false, code: 'invalid', timedOut: false });
  const cliPath = findOrcaCliBinary();
  if (!cliPath) return Promise.resolve({ ok: false, code: 'orcaUnavailable', timedOut: false });
  return new Promise(resolve => {
    execFile(cliPath, ['account', 'select', '--agent', 'antigravity', '--account', uuid, '--json'], {
      env: process.env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: ORCA_SELECT_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: ORCA_SELECT_MAX_BUFFER_BYTES
    }, (error, stdout = '') => {
      if (error?.killed || error?.signal === 'SIGKILL' || error?.code === 'ETIMEDOUT') {
        resolve({ ok: false, code: 'orcaTimeout', timedOut: true });
        return;
      }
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

function createAgySwitcher({
  platform = process.platform,
  allowSender,
  oauthAccounts = () => [],
  runHelper,
  confirmDockSwitch,
  dockAccountLabel = account => account.accountEmail,
  now = Date.now,
  onLiveAccount = () => {},
  readOrcaAccounts = () => Promise.resolve(null),
  selectOrcaAccount = selectOrcaAccountWithCli,
  clearOrcaCache = clearOrcaSnapshotCache
}) {
  let busy = false;
  let confirmation;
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

  function recordConfirmation(event, surface, id, blockers) {
    const key = randomUUID();
    confirmation = { key, id, surface, sender: event.sender, frame: event.senderFrame, blockers, expires: now() + CONFIRMATION_LIFETIME_MS };
    return key;
  }

  async function handleOrcaSwitch(event, surface, id, uuid, approvedBlockers) {
    const dock = surface === 'dock';
    const orca = await readOrca(true);
    if (!orca) {
      onLiveAccount(null);
      return failure('orcaUnavailable');
    }
    if (!allowSender(event, surface)) return failure('forbidden');
    const target = orca.accounts.find(account => account.id === id);
    if (!target) return failure('notFound');

    let guardResult;
    try {
      guardResult = await runHelper({ command: 'stopBlockers', ...(approvedBlockers ? { approvedBlockers } : {}) });
    } catch {
      return failure('processScanFailed');
    }
    if (dock && !allowSender(event, surface)) return failure('forbidden');

    if (guardResult?.ok !== true) {
      if (guardResult?.code === 'blocked' && dock) {
        const blockers = blockersFromNative(guardResult.blockers);
        if (!blockers.length) return failure('processScanFailed');
        if (!await confirmDockSwitch(event, blockers.map(({ pid, name }) => ({ pid, name })))) return failure('cancelled');
        if (!allowSender(event, surface, false)) return failure('forbidden');
        try {
          guardResult = await runHelper({ command: 'stopBlockers', approvedBlockers: blockers });
        } catch {
          return failure('processScanFailed');
        }
        if (!allowSender(event, surface, false)) return failure('forbidden');
      }
      if (guardResult?.ok !== true) {
        if (guardResult?.ok !== false || !GUARD_ERRORS.has(guardResult.code)) return failure('processScanFailed');
        const response = failure(guardResult.code);
        if (!dock && ['blocked', 'processesChanged'].includes(guardResult.code)) {
          const blockers = blockersFromNative(guardResult.blockers);
          if (blockers.length && allowSender(event, surface)) {
            response.confirmationId = recordConfirmation(event, surface, id, blockers);
            response.blockers = blockers.map(({ pid, name }) => ({ pid, name }));
          }
        }
        return response;
      }
    }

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
    if (dock && input.confirmationId !== undefined) return failure('invalid');
    if (backgroundRead) {
      await backgroundRead;
      if (!allowSender(event, surface)) return failure('forbidden');
    }
    if (busy) return failure('busy');

    let orcaId = null;
    let orcaUuid = null;
    let approvedBlockers;
    if (command === 'switch') {
      orcaUuid = parseOrcaUuid(input.id);
      if (!orcaUuid) return failure('invalid');
      orcaId = ORCA_ID_PREFIX + orcaUuid;

      const current = confirmation;
      confirmation = undefined;
      if (input.confirmationId !== undefined) {
        if (!current || input.confirmationId !== current.key || orcaId !== current.id || surface !== current.surface
          || event.sender !== current.sender || event.senderFrame !== current.frame || now() >= current.expires) {
          return failure('processesChanged');
        }
        approvedBlockers = current.blockers;
      }
    }

    busy = true;
    try {
      if (command === 'switch') {
        return await handleOrcaSwitch(event, surface, orcaId, orcaUuid, approvedBlockers);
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

function dockSwitchPrompt(translate, blockers) {
  const tr = (key, values) => translate('settings.agy.' + key, values);
  const detail = [tr('blockDescription'), '', ...blockers.map(blocker => tr('process', blocker))].join('\n');
  return {
    type: 'warning',
    title: 'Token Monitor',
    message: tr('blockTitle'),
    detail,
    buttons: [translate('settings.common.cancel'), tr('closeAndSwitch')],
    defaultId: 0,
    cancelId: 0,
    noLink: true
  };
}

module.exports = { createAgySwitcher, runAgySwitcherHelper, dockSwitchPrompt };
