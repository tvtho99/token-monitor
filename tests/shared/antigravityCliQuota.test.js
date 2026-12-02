'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { readAntigravityCliQuota } = require('../../src/shared/providers/antigravity/cliQuota');

test('Antigravity CLI version and quota probes receive only the allowed environment', async (t) => {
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
      const stdout = args[0] === '--version' ? '1.1.11' : JSON.stringify({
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
  assert.deepEqual(calls, [
    { file: command, args: ['--version'], env: allowedEnv },
    { file: command, args: ['-p', '/usage', '--output-format', 'json', '--log-file', os.devNull], env: allowedEnv }
  ]);
});
