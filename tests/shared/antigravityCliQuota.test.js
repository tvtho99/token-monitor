'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { readAntigravityCliEmail, readAntigravityCliQuota } = require('../../src/shared/providers/antigravity/cliQuota');

test('Antigravity CLI version, quota and login probes receive only the allowed environment', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const command = path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
  fs.writeFileSync(command, '');
  const platformEnv = process.platform === 'win32'
    ? { Path: dir, UserProfile: dir, SystemRoot: path.join(dir, 'Windows') }
    : { PATH: dir, HOME: dir, XDG_RUNTIME_DIR: dir, DBUS_SESSION_BUS_ADDRESS: 'unix:path=/fixture/keyring' };
  const allowedEnv = {
    ...platformEnv,
    GEMINI_CLI_HOME: dir,
    https_proxy: 'http://proxy.example.test:8123',
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true'
  };
  const calls = [];
  const reading = await readAntigravityCliQuota({
    env: {
      ...allowedEnv,
      AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
      TOKEN_MONITOR_SECRET: 'fixture-hub-secret',
      Token_Monitor_Secret: 'fixture-mixed-case-secret',
      ANOTHER_API_KEY: 'fixture-api-key'
    },
    execFile(file, args, options, callback) {
      calls.push({ file, args, env: options.env });
      const replies = {
        '--version': '1.1.11',
        help: '  --status    Check authentication status',
        login: 'Signed in as Alice@Example.test (Google OAuth).'
      };
      const stdout = replies[args[0]] || JSON.stringify({
        status: 'SUCCESS',
        num_turns: 0,
        command: { data: { groups: [{
          name: 'Gemini Models',
          buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.75 }]
        }] } }
      });
      queueMicrotask(() => callback(null, stdout));
      return {};
    }
  });

  assert.equal(reading.windows[0].remainingFraction, 0.75);
  assert.equal(reading.accountEmail, 'alice@example.test');
  assert.deepEqual(calls, [
    { file: command, args: ['--version'], env: allowedEnv },
    { file: command, args: ['-p', '/usage', '--output-format', 'json', '--log-file', os.devNull], env: allowedEnv },
    { file: command, args: ['help', 'login'], env: allowedEnv },
    { file: command, args: ['login', '--status'], env: allowedEnv }
  ]);
});

test('Antigravity CLI email lookup on its own receives only the allowed environment', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-email-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy'), '');
  const envs = [];
  const email = await readAntigravityCliEmail({
    env: { PATH: dir, TOKEN_MONITOR_SECRET: 'fixture-hub-secret', AGY_CLI_DISABLE_AUTO_UPDATE: 'false' },
    execFile(_file, args, options, callback) {
      envs.push(options.env);
      const stdout = args[0] === 'help' ? '  --status' : 'Signed in as alice@example.test (Google OAuth)';
      queueMicrotask(() => callback(null, stdout));
      return {};
    }
  });

  assert.equal(email, 'alice@example.test');
  const allowedEnv = { PATH: dir, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  assert.deepEqual(envs, [allowedEnv, allowedEnv]);
});

test('Antigravity CLI quota probe keeps env allowlist when applying resolveLimitsCliEnv', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-quota-proxy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const command = path.join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy');
  fs.writeFileSync(command, '');
  const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
  const received = [];
  const envs = [];
  const reading = await readAntigravityCliQuota({
    env: {
      [pathKey]: dir,
      HTTPS_PROXY: 'http://shell.example.test:8080',
      TOKEN_MONITOR_SECRET: 'fixture-hub-secret',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'false'
    },
    async resolveLimitsCliEnv(env) {
      received.push(env);
      return { ...env, HTTPS_PROXY: 'http://app-proxy.example.test:7890' };
    },
    execFile(_file, args, options, callback) {
      envs.push(options.env);
      const stdout = args[0] === '--version' ? '1.5.22' : JSON.stringify({
        status: 'SUCCESS',
        num_turns: 0,
        command: { data: { groups: [{
          name: 'Gemini Models',
          buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.5 }]
        }] } }
      });
      queueMicrotask(() => callback(null, stdout));
      return {};
    }
  });

  assert.equal(reading.windows[0].remainingFraction, 0.5);
  assert.deepEqual(received, [{ [pathKey]: dir, HTTPS_PROXY: 'http://shell.example.test:8080' }]);
  assert.deepEqual(envs, [
    { [pathKey]: dir, HTTPS_PROXY: 'http://app-proxy.example.test:7890', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    { [pathKey]: dir, HTTPS_PROXY: 'http://app-proxy.example.test:7890', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
    { [pathKey]: dir, HTTPS_PROXY: 'http://app-proxy.example.test:7890', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
  ]);
});
