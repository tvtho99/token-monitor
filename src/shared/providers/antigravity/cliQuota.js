// @ts-check
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { abortError } = require('../../probeDeadline');
const { _quotaSummaryWindows } = require('./probe');

/** @typedef {{ env?: NodeJS.ProcessEnv, signal?: AbortSignal, execFile?: typeof execFile, resolveLimitsCliEnv?: (env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<NodeJS.ProcessEnv> }} CliDeps */

// Keep AGY's local profile, keyring, ADC and network settings without sharing app secrets.
const AGY_ENV_KEYS = new Set([
  'PATH', 'HOME', 'GEMINI_CLI_HOME', 'TMPDIR', 'TMP', 'TEMP',
  'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'SYSTEMROOT', 'WINDIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS',
  'AGY_ADC_AUTH', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_QUOTA_PROJECT', 'GOOGLE_CLOUD_LOCATION',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'SSL_CERT_DIR'
]);

function parseCliUsage(/** @type {string} */ stdout) {
  const report = JSON.parse(stdout);
  const groups = report?.command?.data?.groups;
  if (report?.status !== 'SUCCESS' || report.num_turns !== 0 || report.conversation_id || !Array.isArray(groups)) return null;
  const windows = _quotaSummaryWindows({
    groups: groups.map(group => ({
      displayName: group?.name,
      buckets: (Array.isArray(group?.buckets) ? group.buckets : []).map((/** @type {any} */ bucket) => ({
        bucketId: bucket?.id,
        window: bucket?.window,
        remainingFraction: bucket?.remaining_fraction,
        resetTime: Date.parse(bucket?.reset_time) > 0 ? bucket.reset_time : null,
        description: bucket?.description,
        disabled: bucket?.disabled
      }))
    }))
  });
  return windows.some(window => window.showMeter) ? { sourceDetail: 'cli', windows } : null;
}

/** @param {NodeJS.ProcessEnv} env */
function findAgy(env) {
  const dirs = (env.PATH || env.Path || '').split(path.delimiter);
  const home = env.HOME || env.USERPROFILE;
  if (home) dirs.push(path.join(home, '.local', 'bin'));
  if (process.platform === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin');
  const name = process.platform === 'win32' ? 'agy.exe' : 'agy';
  return dirs.filter(dir => path.isAbsolute(dir)).map(dir => path.join(dir, name))
    .find(file => fs.existsSync(file));
}

/** @param {string} command @param {string[]} args @param {number} timeout @param {CliDeps} deps */
function runAgy(command, args, timeout, deps) {
  if (deps.signal?.aborted) return Promise.reject(abortError(deps.signal));
  return new Promise((resolve, reject) => {
    const child = (deps.execFile || execFile)(command, args, {
      cwd: os.tmpdir(),
      env: deps.env,
      encoding: 'utf8',
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: 256 * 1024,
      windowsHide: true
    }, (error, stdout) => {
      deps.signal?.removeEventListener('abort', onAbort);
      if (deps.signal?.aborted) reject(abortError(deps.signal));
      else if (error) reject(error);
      else resolve(stdout);
    });
    const onAbort = () => child.kill('SIGKILL');
    deps.signal?.addEventListener('abort', onAbort, { once: true });
    if (deps.signal?.aborted) onAbort();
    child.stdin?.end();
  });
}

/** @param {CliDeps} [deps] */
async function readAntigravityCliQuota(deps = {}) {
  const env = deps.env || process.env;
  const command = findAgy(env);
  if (!command) return null;
  const baseEnv = Object.fromEntries(Object.entries(env).filter(([key]) =>
    AGY_ENV_KEYS.has(process.platform === 'win32' ? key.toUpperCase() : key)));
  const childEnv = deps.resolveLimitsCliEnv
    ? await deps.resolveLimitsCliEnv(baseEnv, deps.signal)
    : baseEnv;
  const cliDeps = { ...deps, env: { ...childEnv, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' } };
  const version = await runAgy(command, ['--version'], 3000, cliDeps);
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version.trim());
  if (!match) return null;
  const [major, minor, patch] = match.slice(1).map(Number);
  // Older versions can interpret /usage as a model prompt.
  if (major < 1 || (major === 1 && (minor < 1 || (minor === 1 && patch < 11)))) return null;
  const usageArgs = major > 1 || minor > 5 || (minor === 5 && patch >= 22)
    ? ['usage', '--json']
    : ['-p', '/usage', '--output-format', 'json', '--log-file', os.devNull];
  const stdout = await runAgy(command, usageArgs, 20_000, cliDeps);
  const reading = parseCliUsage(stdout);
  if (!reading) throw new Error('Antigravity CLI returned no usable quota');
  return reading;
}

module.exports = { readAntigravityCliQuota };
