'use strict';

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const path = require('node:path');

const ID = /^(?!__backup__$)[a-z0-9_-]{1,64}$/;
const COMMANDS = new Set(['status', 'capture', 'import', 'rename', 'remove', 'setQuota', 'switch']);
const NATIVE_ERRORS = new Set([
  'invalid', 'io', 'credential', 'notFound', 'badCredential', 'duplicate', 'ownershipRequired', 'full',
  'oauthRequired', 'legacyRunning', 'blocked', 'processesChanged', 'processScanFailed', 'pendingBackup',
  'switchFailed', 'metadataAfterSwitch', 'invalidReset', 'importUnavailable'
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
    plan: account?.plan === 'ultra' ? 'ultra' : 'pro',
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

function createAgySwitcher({ platform = process.platform, allowSender, storePath, oauthEmails, runHelper, now = Date.now }) {
  let busy = false;
  let confirmation;

  return async function run(event, command, input = {}) {
    if (platform !== 'win32') return failure('unavailable');
    if (!allowSender(event)) return failure('forbidden');
    if (!COMMANDS.has(command) || !input || typeof input !== 'object' || Array.isArray(input)) return failure('invalid');
    if (busy) return failure('busy');

    const request = { command };
    if (['rename', 'remove', 'setQuota', 'switch'].includes(command)) {
      if (typeof input.id !== 'string' || !ID.test(input.id)) return failure('invalid');
      request.id = input.id;
    }
    if (command === 'capture' || command === 'rename') {
      request.label = boundedText(input.label, 127).trim();
      if (!request.label) return failure('invalid');
    }
    if (command === 'capture') {
      if (!['pro', 'ultra'].includes(input.plan)) return failure('invalid');
      if (input.ownershipConfirmed !== true) return failure('ownershipRequired');
      request.email = normalizedEmail(input.email);
      request.plan = input.plan;
      request.ownershipConfirmed = true;
    }
    if (command === 'setQuota') {
      request.resetText = input.resetText === null ? null : boundedText(input.resetText, 10_000).trim();
      if (request.resetText === '') return failure('invalidReset');
    }
    if (command === 'switch') {
      const current = confirmation;
      confirmation = undefined;
      if (input.confirmationId !== undefined) {
        if (!current || input.confirmationId !== current.key || request.id !== current.id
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
      request.oauthEmails = [...new Set(oauthEmails().map(normalizedEmail).filter(Boolean))];
      if (command === 'capture' && !request.oauthEmails.includes(request.email)) return failure('oauthRequired');

      const result = await runHelper(request);
      if (result?.ok === true && Array.isArray(result.accounts) && result.accounts.length <= 32) {
        const response = {
          ok: true,
          accounts: result.accounts.map(accountForRenderer),
          liveEmail: normalizedEmail(result.liveEmail) || null
        };
        if (command === 'import' && result.importSummary) {
          const { imported, existing, skipped } = result.importSummary;
          if ([imported, existing, skipped].every(value => Number.isInteger(value) && value >= 0 && value <= 32)) {
            response.importSummary = { imported, existing, skipped };
          }
        }
        return response;
      }
      if (result?.ok !== false || !NATIVE_ERRORS.has(result.code)) return failure('unavailable');
      const response = failure(result.code);
      if (result.code === 'switchFailed' && typeof result.rolledBack === 'boolean') response.rolledBack = result.rolledBack;
      if (command === 'switch' && ['blocked', 'processesChanged'].includes(result.code)) {
        const blockers = blockersFromNative(result.blockers);
        if (blockers.length && allowSender(event)) {
          const key = randomUUID();
          confirmation = { key, id: request.id, sender: event.sender, frame: event.senderFrame, blockers, expires: now() + CONFIRMATION_LIFETIME_MS };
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
  };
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

module.exports = { createAgySwitcher, runAgySwitcherHelper };
