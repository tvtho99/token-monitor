'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { accountKey } = require('../../../shared/providers/antigravity/oauth');

const ID = /^(?!__backup__$)[a-z0-9_-]{1,64}$/;
const COMMANDS = new Set(['status', 'capture', 'rename', 'remove', 'setQuota', 'switch']);
const NATIVE_ERRORS = new Set([
  'invalid', 'io', 'credential', 'notFound', 'badCredential', 'duplicate', 'ownershipRequired', 'full',
  'oauthRequired', 'legacyRunning', 'blocked', 'processesChanged', 'processScanFailed', 'pendingBackup',
  'switchFailed', 'metadataAfterSwitch', 'invalidReset'
]);
const CONFIRMATION_LIFETIME_MS = 60_000;
const MAX_REQUEST_BYTES = 128 * 1024;
const MAX_REPLY_BYTES = 64 * 1024;

function boundedText(value, limit) {
  return typeof value === 'string' && value.length <= limit && !value.includes('\0') ? value : '';
}

function normalizedEmail(value) {
  return boundedText(value, 255).trim().toLowerCase();
}

function accountForRenderer(account) {
  return {
    id: boundedText(account?.id, 64),
    email: normalizedEmail(account?.email),
    label: boundedText(account?.label, 127),
    plan: ['pro', 'ultra'].includes(account?.plan) ? account.plan : null,
    resetAt: boundedText(account?.resetAt, 31) || null,
    lastUsedAt: boundedText(account?.lastUsedAt, 31) || null
  };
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

function createAgySwitcher({ platform = process.platform, allowSender, storePath, oauthAccounts, runHelper, confirmDockSwitch, dockAccountLabel = account => account.accountEmail, now = Date.now, onLiveAccount = () => {} }) {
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

  async function runAndObserve(request) {
    let result;
    try {
      result = await runHelper(request);
    } catch (error) {
      if (request.command === 'status' || request.command === 'switch') onLiveAccount(null);
      throw error;
    }
    if (result?.ok === true && Array.isArray(result.accounts) && result.accounts.length <= 32) {
      const accountEmail = normalizedEmail(result.liveEmail);
      onLiveAccount(accountEmail ? { provider: 'antigravity', accountEmail, accountKey: accountKey(accountEmail) } : null);
    } else if (request.command === 'status' || ['metadataAfterSwitch', 'switchFailed'].includes(result?.code)) {
      onLiveAccount(null);
    }
    return result;
  }

  async function run(event, command, input = {}, surface = 'settings') {
    if (platform !== 'win32') return failure('unavailable');
    const dock = surface === 'dock';
    if (!allowSender(event, surface) || (dock && command !== 'status' && command !== 'switch')) return failure('forbidden');
    if (!COMMANDS.has(command) || !input || typeof input !== 'object' || Array.isArray(input)) return failure('invalid');
    if (dock && input.confirmationId !== undefined) return failure('invalid');
    if (backgroundRead) {
      await backgroundRead;
      if (!allowSender(event, surface)) return failure('forbidden');
    }
    if (busy) return failure('busy');

    const request = { command };
    if (['rename', 'remove', 'setQuota', 'switch'].includes(command)) {
      if (typeof input.id !== 'string' || !ID.test(input.id)) return failure('invalid');
      request.id = input.id;
    }
    if (command === 'rename') {
      request.label = boundedText(input.label, 127).trim();
      if (!request.label) return failure('invalid');
    }
    if (command === 'setQuota') {
      request.resetText = input.resetText === null ? null : boundedText(input.resetText, 10_000).trim();
      if (request.resetText === '') return failure('invalidReset');
    }
    if (command === 'switch') {
      const current = confirmation;
      confirmation = undefined;
      if (input.confirmationId !== undefined) {
        if (!current || input.confirmationId !== current.key || request.id !== current.id || surface !== current.surface
          || event.sender !== current.sender || event.senderFrame !== current.frame || now() >= current.expires) {
          return failure('processesChanged');
        }
        request.approvedBlockers = current.blockers;
      }
    } else if (command !== 'status') {
      confirmation = undefined;
    }

    busy = true;
    try {
      request.storePath = storePath();
      let linked = currentLinks();
      request.oauthEmails = [...linked.keys()];
      if (command === 'capture' && !request.oauthEmails.length) return failure('oauthRequired');

      let result = await runAndObserve(request);
      if (dock && !allowSender(event, surface)) return failure('forbidden');
      if (dock && command === 'switch' && result?.ok === false && result.code === 'blocked') {
        const blockers = blockersFromNative(result.blockers);
        if (blockers.length) {
          if (!await confirmDockSwitch(event, blockers.map(({ pid, name }) => ({ pid, name })))) return failure('cancelled');
          // Native consent outlives a hover, but cannot authorize a replaced window or frame.
          if (!allowSender(event, surface, false)) return failure('forbidden');
          linked = currentLinks();
          result = await runAndObserve({ ...request, oauthEmails: [...linked.keys()], approvedBlockers: blockers });
          if (!allowSender(event, surface, false)) return failure('forbidden');
        }
      }
      if (result?.ok === true && Array.isArray(result.accounts) && result.accounts.length <= 32) {
        const accounts = result.accounts.map(accountForRenderer);
        const liveEmail = normalizedEmail(result.liveEmail) || null;
        if (!dock) return { ok: true, accounts, liveEmail };
        if (!allowSender(event, surface)) return { ok: true, accounts: [] };
        const saved = new Map(accounts.filter(account => ID.test(account.id)).map(account => [account.email, account.id]));
        const peers = [...linked.values()];
        return {
          ok: true,
          accounts: [...linked].map(([email, account], index) => {
            const canonicalKey = accountKey(email);
            const id = saved.get(email) || null;
            return {
              accountKey: account.accountKey || canonicalKey,
              ...(account.accountKey && account.accountKey !== canonicalKey ? { accountKeyAliases: [canonicalKey] } : {}),
              accountDisplayName: dockAccountLabel(account, peers, index),
              id,
              active: id !== null && email === liveEmail
            };
          })
        };
      }
      if (result?.ok !== false || !NATIVE_ERRORS.has(result.code)) return failure('unavailable');
      const response = failure(result.code);
      if (result.code === 'switchFailed' && typeof result.rolledBack === 'boolean') response.rolledBack = result.rolledBack;
      if (!dock && command === 'switch' && ['blocked', 'processesChanged'].includes(result.code)) {
        const blockers = blockersFromNative(result.blockers);
        if (blockers.length && allowSender(event, surface)) {
          const key = randomUUID();
          confirmation = { key, id: request.id, surface, sender: event.sender, frame: event.senderFrame, blockers, expires: now() + CONFIRMATION_LIFETIME_MS };
          response.confirmationId = key;
          response.blockers = blockers.map(({ pid, name }) => ({ pid, name }));
        }
      }
      return response;
    } catch {
      return failure('unavailable');
    } finally {
      busy = false;
    }
  }

  // The rail has no IPC access to AGY. Share the helper with interactive commands
  // so a background read cannot contend with a native switch.
  run.readLiveAccount = () => {
    if (platform !== 'win32' || busy) return;
    return backgroundRead ||= runAndObserve({ command: 'status', storePath: storePath(), oauthEmails: [] })
      .catch(() => {})
      .finally(() => { backgroundRead = null; });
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
