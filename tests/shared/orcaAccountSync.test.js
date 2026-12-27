'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  clearOrcaSnapshotCache,
  discoverOrcaClaudeProfiles,
  discoverOrcaCodexProfiles,
  findOrcaCliBinary,
  isOrcaInstalled,
  mapOrcaAntigravityReadings,
  readOrcaAccountSnapshot
} = require('../../src/shared/orcaAccounts');
const { fetchClaudeAccountsLimits } = require('../../src/shared/providers/claude/limits');
const { fetchCodexLimits } = require('../../src/shared/providers/codex/limits');
const { fetchAntigravityLimits } = require('../../src/shared/providers/antigravity/limits');
const { fetchOpenCodeLimits } = require('../../src/shared/providers/opencode/limits');
const copilotLimits = require('../../src/shared/providers/copilot/limits');
const { LIMIT_PROVIDER_FETCHERS } = require('../../src/shared/limits/registry');
const {
  discoverExternalOAuthForProvider,
  discoverOrcaOpenCodeProfiles,
  discoverPiOAuthEntries,
  hasOpenCodeOrPiInstalled
} = require('../../src/shared/externalOAuthSources');
const antigravityOAuth = require('../../src/shared/providers/antigravity/oauth');
const { normalizeLimitProvider } = require('../../src/shared/limits/core');
const { classifySettingsChange, limitsConfigFromSettings } = require('../../src/electron/runtimeConfig');
const { limitProviderSourceLabel } = require('../../src/electron/renderer/limits/providerPresentation');

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function makeCodexAuth({ email, accountId, accessToken = 'codex-access-token' }) {
  return {
    auth_mode: 'chatgpt',
    tokens: {
      id_token: makeJwt({
        email,
        'https://api.openai.com/auth': {
          chatgpt_account_id: accountId,
          chatgpt_plan_type: 'team'
        }
      }),
      access_token: accessToken,
      refresh_token: 'refresh-tok',
      account_id: accountId
    }
  };
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-orca-sync-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('findOrcaCliBinary and isOrcaInstalled respect platform rules and isolated env', async () => {
  await withTempDir((root) => {
    // Isolated empty env must never leak host Orca installation.
    assert.equal(findOrcaCliBinary({ env: {}, platform: 'win32' }), '');
    assert.equal(isOrcaInstalled({ env: {}, platform: 'win32' }), false);

    // Linux must never resolve bare `orca` (GNOME screen reader), only `orca-ide`.
    const linuxFiles = new Set(['/opt/linux-bin/orca']);
    const linuxStat = (target) => {
      if (linuxFiles.has(target)) return { isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    assert.equal(findOrcaCliBinary({ env: { PATH: '/opt/linux-bin' }, platform: 'linux', statSync: linuxStat }), '');
    linuxFiles.add('/opt/linux-bin/orca-ide');
    assert.equal(
      findOrcaCliBinary({ env: { PATH: '/opt/linux-bin' }, platform: 'linux', statSync: linuxStat }),
      '/opt/linux-bin/orca-ide'
    );

    // Windows LocalAppData install path detection.
    const localAppData = path.join(root, 'LocalAppData');
    const winBin = path.join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe');
    fs.mkdirSync(path.dirname(winBin), { recursive: true });
    fs.writeFileSync(winBin, 'stub');
    assert.equal(findOrcaCliBinary({ env: { LOCALAPPDATA: localAppData }, platform: 'win32' }), winBin);
    assert.equal(isOrcaInstalled({ env: { LOCALAPPDATA: localAppData }, platform: 'win32' }), true);

    // User-data marker detection even without CLI binary.
    const orcaData = path.join(root, 'orca-data');
    fs.mkdirSync(path.join(orcaData, 'codex-accounts'), { recursive: true });
    assert.equal(isOrcaInstalled({ env: { ORCA_USER_DATA_PATH: orcaData }, platform: 'win32' }), true);
  });
});

test('discoverOrcaClaudeProfiles and discoverOrcaCodexProfiles scan on-disk profiles safely', async () => {
  await withTempDir((root) => {
    const orcaDir = path.join(root, 'orca');
    // Claude profile with profile.json
    const claudeHome = path.join(orcaDir, 'claude-profiles', 'prof-1', 'home');
    fs.mkdirSync(claudeHome, { recursive: true });
    fs.writeFileSync(path.join(orcaDir, 'claude-profiles', 'prof-1', 'profile.json'), JSON.stringify({
      version: 1, accountId: 'claude-acct-1', runtime: 'host'
    }));
    fs.writeFileSync(path.join(claudeHome, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'sk-ant-oat-1', accountUuid: 'u1', organizationUuid: 'org1' }
    }));
    // Non-directory entry like selected-host must be ignored
    fs.writeFileSync(path.join(orcaDir, 'claude-profiles', 'selected-host'), claudeHome);

    // Codex profiles (one valid, one corrupt, one missing token)
    const codexHome1 = path.join(orcaDir, 'codex-accounts', 'cx-1', 'home');
    const codexHome2 = path.join(orcaDir, 'codex-accounts', 'cx-2', 'home');
    const codexHome3 = path.join(orcaDir, 'codex-accounts', 'cx-3', 'home');
    fs.mkdirSync(codexHome1, { recursive: true });
    fs.mkdirSync(codexHome2, { recursive: true });
    fs.mkdirSync(codexHome3, { recursive: true });
    fs.writeFileSync(path.join(codexHome1, 'auth.json'), JSON.stringify(
      makeCodexAuth({ email: 'alpha@example.com', accountId: 'ws-alpha' })
    ));
    fs.writeFileSync(path.join(codexHome2, 'auth.json'), '{broken json');
    fs.writeFileSync(path.join(codexHome3, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: {} }));

    const env = { ORCA_USER_DATA_PATH: orcaDir };
    const claudeProfiles = discoverOrcaClaudeProfiles({ env, platform: 'win32' });
    assert.equal(claudeProfiles.length, 1);
    assert.equal(claudeProfiles[0].profileId, 'claude-acct-1');
    assert.equal(claudeProfiles[0].credentialPath, path.join(claudeHome, '.credentials.json'));

    const codexProfiles = discoverOrcaCodexProfiles({ env, platform: 'win32' });
    assert.equal(codexProfiles.length, 1);
    assert.equal(codexProfiles[0].profileId, 'cx-1');
    assert.equal(codexProfiles[0].email, 'alpha@example.com');
    assert.equal(codexProfiles[0].workspaceAccountId, 'ws-alpha');
    assert.equal(codexProfiles[0].source, 'orca');
    assert.ok(codexProfiles[0].accountKey);
  });
});

test('readOrcaAccountSnapshot shares one CLI invocation across concurrent callers and caches briefly', async () => {
  clearOrcaSnapshotCache();
  let calls = 0;
  const cache = new Map();
  let clock = 1_000_000;
  const execFile = (_cmd, _args, _opts, cb) => {
    calls += 1;
    setTimeout(() => {
      cb(null, JSON.stringify({ ok: true, result: { antigravity: { accounts: [] } } }), '');
    }, 5);
    return { kill() {} };
  };
  const deps = {
    orcaCliPath: '/fake/orca',
    orcaSnapshotCache: cache,
    now: () => clock,
    execFile
  };
  const [a, b] = await Promise.all([
    readOrcaAccountSnapshot(deps),
    readOrcaAccountSnapshot(deps)
  ]);
  assert.equal(calls, 1);
  assert.deepEqual(a, { antigravity: { accounts: [] } });
  assert.deepEqual(b, a);

  // Within TTL -> still cached.
  clock += 5_000;
  await readOrcaAccountSnapshot(deps);
  assert.equal(calls, 1);

  // Past TTL -> re-runs CLI.
  clock += 20_000;
  await readOrcaAccountSnapshot(deps);
  assert.equal(calls, 2);

  // Error exit -> returns null gracefully without throwing.
  const failed = await readOrcaAccountSnapshot({
    orcaCliPath: '/fake/orca-down',
    orcaSnapshotCache: new Map(),
    execFile: (_c, _a, _o, cb) => { cb(new Error('runtime_unavailable'), '', ''); return { kill() {} }; }
  });
  assert.equal(failed, null);
});

test('mapOrcaAntigravityReadings maps Orca buckets to canonical Antigravity windows and deduplicates emails', () => {
  const nowMs = Date.parse('2026-12-27T08:00:00.000Z');
  const rows = mapOrcaAntigravityReadings({
    antigravity: {
      accounts: [
        { id: '1', email: 'Alice@Example.com' },
        { id: '2', email: 'unpolled@example.com' }
      ],
      currentAccount: { email: 'alice@example.com' }
    },
    rateLimits: {
      antigravity: {
        status: 'ok',
        updatedAt: nowMs - 1000,
        usageMetadata: { account: { email: 'alice@example.com' } },
        buckets: [
          { id: 'gemini-weekly', group: 'Gemini Models', windowMinutes: 10080, usedPercent: 31, resetsAt: nowMs + 86_400_000 },
          { id: 'gemini-5h', group: 'Gemini Models', windowMinutes: 300, usedPercent: 20, resetsAt: nowMs + 3_600_000 },
          { id: '3p-weekly', group: 'Claude and GPT models', windowMinutes: 10080, usedPercent: 10, resetsAt: nowMs + 86_400_000 },
          { id: '3p-5h', group: 'Claude and GPT models', windowMinutes: 300, usedPercent: 5, resetsAt: null }
        ]
      },
      antigravityAccounts: [
        {
          accountId: '1',
          email: 'alice@example.com',
          rateLimits: {
            status: 'ok',
            updatedAt: nowMs - 60_000,
            buckets: [
              { id: 'gemini-5h', group: 'Gemini Models', windowMinutes: 300, usedPercent: 99, resetsAt: nowMs + 1000 }
            ]
          }
        }
      ]
    }
  }, { nowMs });

  assert.equal(rows.length, 2);
  const alice = rows.find((r) => r.accountEmail === 'alice@example.com');
  assert.ok(alice);
  assert.equal(alice.source, 'oauth');
  assert.equal(alice.sourceDetail, 'orca');
  assert.equal(alice.accountKey, antigravityOAuth.accountKey('alice@example.com'));
  assert.equal(alice.status, 'ok');
  // Active reading was newer than cached reading, so 20% wins over 99%.
  assert.deepEqual(
    alice.windows.map((w) => [w.kind, w.label, w.usedPercent]),
    [
      ['session', 'Gemini 5-hour', 20],
      ['weekly', 'Gemini weekly', 31],
      ['session', 'Claude/GPT 5-hour', 5],
      ['weekly', 'Claude/GPT weekly', 10]
    ]
  );

  const unpolled = rows.find((r) => r.accountEmail === 'unpolled@example.com');
  assert.ok(unpolled);
  assert.equal(unpolled.status, 'unavailable');
  assert.equal(unpolled.sourceDetail, 'orca');
  assert.equal(unpolled.windows.length, 0);
});

test('fetchClaudeAccountsLimits syncs Orca Claude profiles, skips duplicate local account, and does not mutate Orca files', async () => {
  await withTempDir(async (root) => {
    const orcaDir = path.join(root, 'orca');
    const localClaudeDir = path.join(root, 'local-claude');
    fs.mkdirSync(localClaudeDir, { recursive: true });
    const localCredPath = path.join(localClaudeDir, '.credentials.json');
    fs.writeFileSync(localCredPath, JSON.stringify({
      claudeAiOauth: {
        accessToken: 'tok-local',
        refreshToken: 'ref-local',
        expiresAt: Date.now() + 3_600_000,
        subscriptionType: 'pro',
        accountUuid: 'acct-1',
        organizationUuid: 'org-1'
      }
    }));

    // Profile 1 duplicates local account -> should not be fetched twice.
    const p1Home = path.join(orcaDir, 'claude-profiles', 'p1', 'home');
    fs.mkdirSync(p1Home, { recursive: true });
    fs.writeFileSync(path.join(p1Home, '.credentials.json'), JSON.stringify({
      claudeAiOauth: {
        accessToken: 'tok-orca-dup',
        refreshToken: 'ref-dup',
        expiresAt: Date.now() + 3_600_000,
        subscriptionType: 'pro',
        accountUuid: 'acct-1',
        organizationUuid: 'org-1'
      }
    }));

    // Profile 2 is a second distinct account with expired token -> refreshes in memory without rewriting Orca's file.
    const p2Home = path.join(orcaDir, 'claude-profiles', 'p2', 'home');
    fs.mkdirSync(p2Home, { recursive: true });
    const p2CredPath = path.join(p2Home, '.credentials.json');
    const p2OriginalText = JSON.stringify({
      claudeAiOauth: {
        accessToken: 'tok-orca-expired',
        refreshToken: 'ref-orca-2',
        expiresAt: Date.now() - 10_000,
        subscriptionType: 'max',
        rateLimitTier: 'default_claude_max_5x',
        accountUuid: 'acct-2',
        organizationUuid: 'org-2'
      }
    });
    fs.writeFileSync(p2CredPath, p2OriginalText);

    const seenUsageTokens = [];
    const mockFetch = async (url, init = {}) => {
      if (url.includes('/v1/oauth/token')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ access_token: 'tok-orca-refreshed', refresh_token: 'ref-orca-2-new', expires_in: 3600 })
        };
      }
      const auth = init.headers?.Authorization || init.headers?.authorization || '';
      if (url.includes('/api/oauth/usage')) {
        seenUsageTokens.push(auth);
        if (auth === 'Bearer tok-local') {
          return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 25 }, seven_day: { utilization: 10 } }) };
        }
        if (auth === 'Bearer tok-orca-refreshed') {
          return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 60 }, seven_day: { utilization: 40 } }) };
        }
        return { ok: false, status: 401, json: async () => ({}) };
      }
      if (url.includes('/api/oauth/profile')) {
        if (auth === 'Bearer tok-local') {
          return { ok: true, status: 200, json: async () => ({ account: { uuid: 'acct-1', email: 'one@example.com' }, organization: { uuid: 'org-1' } }) };
        }
        if (auth === 'Bearer tok-orca-refreshed') {
          return { ok: true, status: 200, json: async () => ({ account: { uuid: 'acct-2', email: 'two@example.com' }, organization: { uuid: 'org-2' } }) };
        }
      }
      return { ok: false, status: 404, json: async () => ({}) };
    };

    const rows = await fetchClaudeAccountsLimits(
      { orcaAccountSyncEnabled: true, claudeCliFallbackEnabled: false },
      {
        env: { CLAUDE_CONFIG_DIR: localClaudeDir, ORCA_USER_DATA_PATH: orcaDir },
        platform: 'win32',
        fetch: mockFetch,
        readOrcaAccountSnapshot: async () => null,
        providerRuntimeState: new Map()
      }
    );

    assert.equal(rows.length, 2);
    assert.deepEqual(seenUsageTokens.sort(), ['Bearer tok-local', 'Bearer tok-orca-refreshed']);
    const orcaRow = rows.find((r) => r.accountEmail === 'two@example.com');
    assert.ok(orcaRow);
    assert.equal(orcaRow.source, 'oauth');
    assert.equal(orcaRow.sourceDetail, 'orca');
    assert.equal(orcaRow.accountLabel, 'Max');
    assert.equal(orcaRow.windows.find((w) => w.kind === 'session')?.usedPercent, 60);
    // Orca's on-disk credential file must remain untouched.
    assert.equal(fs.readFileSync(p2CredPath, 'utf8'), p2OriginalText);

    // Turning Orca sync off retires the Orca-sourced row.
    const disabledRows = await fetchClaudeAccountsLimits(
      {
        orcaAccountSyncEnabled: false,
        claudeCliFallbackEnabled: false,
        previousLimits: { providers: rows }
      },
      {
        env: { CLAUDE_CONFIG_DIR: localClaudeDir, ORCA_USER_DATA_PATH: orcaDir },
        platform: 'win32',
        fetch: mockFetch,
        providerRuntimeState: new Map()
      }
    );
    assert.ok(disabledRows.some((r) => r.accountKey === orcaRow.accountKey && r.removed === true));
  });
});

test('fetchCodexLimits syncs Orca Codex profiles, enriches workspace labels, deduplicates with live auth, and retires when disabled', async () => {
  await withTempDir(async (root) => {
    const orcaDir = path.join(root, 'orca');
    const liveCodexHome = path.join(root, 'live-codex');
    fs.mkdirSync(liveCodexHome, { recursive: true });
    fs.writeFileSync(path.join(liveCodexHome, 'auth.json'), JSON.stringify(
      makeCodexAuth({ email: 'one@example.com', accountId: 'ws-1', accessToken: 'tok-1' })
    ));

    // Orca profile 1 matches live system account.
    const cx1Home = path.join(orcaDir, 'codex-accounts', 'orca-cx-1', 'home');
    fs.mkdirSync(cx1Home, { recursive: true });
    fs.writeFileSync(path.join(cx1Home, 'auth.json'), JSON.stringify(
      makeCodexAuth({ email: 'one@example.com', accountId: 'ws-1', accessToken: 'tok-1' })
    ));

    // Orca profile 2 is a second distinct account.
    const cx2Home = path.join(orcaDir, 'codex-accounts', 'orca-cx-2', 'home');
    fs.mkdirSync(cx2Home, { recursive: true });
    fs.writeFileSync(path.join(cx2Home, 'auth.json'), JSON.stringify(
      makeCodexAuth({ email: 'two@example.com', accountId: 'ws-2', accessToken: 'tok-2' })
    ));

    const seenAccountHeaders = [];
    const mockFetch = async (url, init = {}) => {
      if (url.includes('rate-limit-reset-credits')) {
        return { ok: true, status: 200, json: async () => ({ available_count: 0, credits: [] }) };
      }
      const headers = Object.fromEntries(
        Object.entries(init.headers || {}).map(([k, v]) => [k.toLowerCase(), v])
      );
      const acctId = headers['chatgpt-account-id'] || '';
      seenAccountHeaders.push(acctId);
      return {
        ok: true,
        status: 200,
        json: async () => ({
          plan_type: 'team',
          rate_limit: {
            primary_window: { used_percent: acctId === 'ws-2' ? 42 : 88, limit_window_seconds: 18000 },
            secondary_window: { used_percent: 15, limit_window_seconds: 604800 }
          }
        })
      };
    };

    const env = { CODEX_HOME: liveCodexHome, ORCA_USER_DATA_PATH: orcaDir };
    const rows = await fetchCodexLimits(
      { orcaAccountSyncEnabled: true },
      {
        env,
        platform: 'win32',
        fetch: mockFetch,
        readOrcaAccountSnapshot: async () => ({
          codex: {
            accounts: [
              { id: 'orca-cx-1', email: 'one@example.com', workspaceAccountId: 'ws-1', workspaceLabel: 'Team Alpha' },
              { id: 'orca-cx-2', email: 'two@example.com', workspaceAccountId: 'ws-2', workspaceLabel: 'Team Beta' }
            ]
          }
        })
      }
    );

    assert.equal(rows.length, 2);
    // Live + Orca profile 1 collapsed into 1 fetch; profile 2 fetched once.
    assert.deepEqual(seenAccountHeaders.sort(), ['ws-1', 'ws-2']);
    const liveRow = rows.find((r) => r.accountEmail === 'one@example.com');
    const orcaRow = rows.find((r) => r.accountEmail === 'two@example.com');
    assert.equal(liveRow.accountName, 'Team Alpha');
    assert.equal(orcaRow.source, 'oauth');
    assert.equal(orcaRow.sourceDetail, 'orca');
    assert.equal(orcaRow.accountName, 'Team Beta');
    assert.equal(orcaRow.windows.find((w) => w.kind === 'session')?.usedPercent, 42);

    // Turning Orca sync off retires the Orca-sourced Codex row.
    const disabledRows = await fetchCodexLimits(
      { orcaAccountSyncEnabled: false, previousLimits: { providers: rows } },
      { env, platform: 'win32', fetch: mockFetch }
    );
    assert.ok(Array.isArray(disabledRows));
    assert.ok(disabledRows.some((r) => r.accountKey === orcaRow.accountKey && r.removed === true));
  });
});

test('fetchAntigravityLimits syncs Orca Antigravity accounts, retains when Orca closes, and retires on removal or disable', async () => {
  const nowMs = Date.parse('2026-12-27T08:00:00.000Z');
  const orcaSnapshot = {
    antigravity: {
      accounts: [
        { id: 'a1', email: 'ag1@example.com' },
        { id: 'a2', email: 'ag2@example.com' }
      ]
    },
    rateLimits: {
      antigravityAccounts: [
        {
          accountId: 'a1',
          email: 'ag1@example.com',
          rateLimits: {
            status: 'ok',
            updatedAt: nowMs,
            buckets: [{ id: 'gemini-5h', group: 'Gemini Models', windowMinutes: 300, usedPercent: 12 }]
          }
        },
        {
          accountId: 'a2',
          email: 'ag2@example.com',
          rateLimits: {
            status: 'ok',
            updatedAt: nowMs,
            buckets: [{ id: 'gemini-5h', group: 'Gemini Models', windowMinutes: 300, usedPercent: 55 }]
          }
        }
      ]
    }
  };

  // Works out of the box even with default antigravityQuotaSource: 'cli'.
  const initial = await fetchAntigravityLimits(
    { antigravityQuotaSource: 'cli', orcaAccountSyncEnabled: true },
    {
      now: () => nowMs,
      readOrcaAccountSnapshot: async () => orcaSnapshot,
      antigravityCliQuota: async () => null
    }
  );
  assert.equal(initial.length, 2);
  assert.ok(initial.every((row) => row.source === 'oauth' && row.sourceDetail === 'orca' && row.status === 'ok'));

  // Orca temporarily closed (snapshot === null): must NOT emit removal markers for synced Orca rows.
  const whileClosed = await fetchAntigravityLimits(
    {
      antigravityQuotaSource: 'cli',
      orcaAccountSyncEnabled: true,
      previousLimits: { providers: initial }
    },
    {
      now: () => nowMs + 60_000,
      readOrcaAccountSnapshot: async () => null,
      antigravityCliQuota: async () => null
    }
  );
  const closedList = Array.isArray(whileClosed) ? whileClosed : [whileClosed];
  assert.equal(closedList.some((row) => row.removed === true), false);

  // Orca running with ag2 removed -> explicitly retires ag2.
  const afterRemove = await fetchAntigravityLimits(
    {
      antigravityQuotaSource: 'cli',
      orcaAccountSyncEnabled: true,
      previousLimits: { providers: initial }
    },
    {
      now: () => nowMs + 120_000,
      readOrcaAccountSnapshot: async () => ({
        antigravity: { accounts: [{ id: 'a1', email: 'ag1@example.com' }] },
        rateLimits: { antigravityAccounts: [orcaSnapshot.rateLimits.antigravityAccounts[0]] }
      }),
      antigravityCliQuota: async () => null
    }
  );
  const ag2Key = antigravityOAuth.accountKey('ag2@example.com');
  assert.ok(afterRemove.some((row) => row.accountKey === ag2Key && row.removed === true));

  // User disables Orca sync -> explicitly retires all Orca rows.
  const afterDisable = await fetchAntigravityLimits(
    {
      antigravityQuotaSource: 'cli',
      orcaAccountSyncEnabled: false,
      previousLimits: { providers: initial }
    },
    {
      now: () => nowMs + 180_000,
      antigravityCliQuota: async () => null
    }
  );
  const disableList = Array.isArray(afterDisable) ? afterDisable : [afterDisable];
  assert.equal(disableList.filter((row) => row.removed === true).length, 2);
});

test('limits core, runtimeConfig, and presentation recognize sourceDetail orca and orcaAccountSyncEnabled', () => {
  const row = normalizeLimitProvider({
    provider: 'codex',
    accountKey: 'acct-orca',
    accountEmail: 'user@example.com',
    source: 'oauth',
    sourceDetail: 'orca',
    status: 'ok',
    updatedAt: '2026-12-27T08:00:00.000Z',
    windows: [{ kind: 'session', usedPercent: 10 }]
  });
  assert.equal(row.sourceDetail, 'orca');
  assert.equal(limitProviderSourceLabel(row), 'Orca');
  assert.equal(limitProviderSourceLabel({ provider: 'claude', source: 'oauth', sourceDetail: 'orca' }), 'Orca');
  assert.equal(limitProviderSourceLabel({ provider: 'claude', source: 'oauth', sourceDetail: 'opencode' }), 'OpenCode');
  assert.equal(limitProviderSourceLabel({ provider: 'codex', source: 'oauth', sourceDetail: 'pi' }), 'Pi');
  assert.equal(limitProviderSourceLabel({ provider: 'antigravity', source: 'oauth', sourceDetail: 'pi' }), 'Pi');
  assert.equal(limitProviderSourceLabel({ provider: 'copilot', source: 'api', sourceDetail: 'opencode' }), 'OpenCode');
  assert.equal(limitProviderSourceLabel({ provider: 'opencode', source: 'oauth', sourceDetail: 'orca' }), 'Orca');

  assert.equal(limitsConfigFromSettings({}).orcaAccountSyncEnabled, true);
  assert.equal(limitsConfigFromSettings({ orcaAccountSyncEnabled: false }).orcaAccountSyncEnabled, false);

  const change = classifySettingsChange(
    { orcaAccountSyncEnabled: true },
    { orcaAccountSyncEnabled: false }
  );
  assert.equal(change.limitsReconfigure, true);
  assert.deepEqual(change.limitScopes, [
    { provider: 'claude', preserveReadings: true },
    { provider: 'codex', preserveReadings: true },
    { provider: 'opencode', preserveReadings: true },
    { provider: 'antigravity', preserveReadings: true },
    { provider: 'copilot', preserveReadings: true }
  ]);
});

test('discoverPiOAuthEntries and OpenCode SQLite/auth.json discovery extract OAuth accounts for all 5 providers', async () => {
  await withTempDir((root) => {
    const { DatabaseSync } = require('node:sqlite');
    const piDir = path.join(root, 'pi-agent');
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(path.join(piDir, 'auth.json'), JSON.stringify({
      anthropic: { type: 'oauth', access: 'pi-claude-tok', refresh: 'pi-claude-ref', expires: Date.now() + 3_600_000 },
      'openai-codex': {
        type: 'oauth',
        access: 'pi-codex-tok',
        refresh: 'pi-codex-ref',
        accountId: 'ws-pi',
        idToken: makeJwt({ email: 'pi-codex@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'ws-pi' } })
      },
      'github-copilot': { type: 'oauth', access: 'tid=short-lived', refresh: 'gho_pi_copilot_token', expires: Date.now() + 3_600_000 },
      'google-antigravity': { type: 'oauth', access: 'pi-ag-tok', refresh: 'pi-ag-ref', expires: Date.now() + 3_600_000, email: 'pi-ag@example.com', projectId: 'proj-pi' }
    }));

    const xdgData = path.join(root, 'xdg-data');
    const ocDir = path.join(xdgData, 'opencode');
    fs.mkdirSync(ocDir, { recursive: true });
    const db = new DatabaseSync(path.join(ocDir, 'opencode.db'));
    db.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, active INTEGER, time_created INTEGER, value TEXT)');
    const insert = db.prepare('INSERT INTO credential (id, integration_id, active, time_created, value) VALUES (?, ?, 1, 1, ?)');
    insert.run('c1', 'anthropic', JSON.stringify({ type: 'oauth', access: 'oc-claude-tok', refresh: 'oc-claude-ref', expires: Date.now() + 3_600_000 }));
    insert.run('c2', 'github-copilot', JSON.stringify({ type: 'oauth', access: 'tid=short', refresh: 'gho_oc_copilot_token' }));
    db.close();

    // Orca-managed OpenCode profile with its own private opencode.db
    const orcaDir = path.join(root, 'orca');
    const orcaOcDir = path.join(orcaDir, 'opencode-accounts', 'oc-prof-1', 'xdg-data', 'opencode');
    fs.mkdirSync(orcaOcDir, { recursive: true });
    fs.writeFileSync(path.join(orcaDir, 'opencode-accounts', 'oc-prof-1', 'profile.json'), JSON.stringify({ label: 'Work Go' }));
    const orcaDb = new DatabaseSync(path.join(orcaOcDir, 'opencode.db'));
    orcaDb.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, active INTEGER, time_created INTEGER, value TEXT)');
    orcaDb.prepare('INSERT INTO credential (id, integration_id, active, time_created, value) VALUES (?, ?, 1, 1, ?)').run(
      'oc-cred-1',
      'opencode',
      JSON.stringify({ type: 'oauth', access: 'orca-oc-access', expires: Date.now() + 3_600_000, metadata: { orgID: 'wrk_orca123', accountID: 'acct_orca1' } })
    );
    orcaDb.close();

    const env = { PI_CODING_AGENT_DIR: piDir, XDG_DATA_HOME: xdgData, ORCA_USER_DATA_PATH: orcaDir };
    assert.equal(hasOpenCodeOrPiInstalled({ env: {} }), false);
    assert.equal(hasOpenCodeOrPiInstalled({ env }), true);

    const piEntries = discoverPiOAuthEntries({ env });
    assert.equal(piEntries.length, 4);
    assert.equal(piEntries.find((e) => e.provider === 'copilot')?.token, 'gho_pi_copilot_token');

    const orcaOcProfiles = discoverOrcaOpenCodeProfiles({ env });
    assert.equal(orcaOcProfiles.length, 1);
    assert.equal(orcaOcProfiles[0].label, 'Work Go');

    const claudeExternal = discoverExternalOAuthForProvider('claude', { env });
    assert.deepEqual(claudeExternal.map((e) => e.sourceDetail).sort(), ['opencode', 'pi']);

    const codexExternal = discoverExternalOAuthForProvider('codex', { env });
    assert.equal(codexExternal.length, 1);
    assert.equal(codexExternal[0].sourceDetail, 'pi');
    assert.equal(codexExternal[0].email, 'pi-codex@example.com');

    const copilotExternal = discoverExternalOAuthForProvider('copilot', { env });
    assert.deepEqual(copilotExternal.map((e) => e.sourceDetail).sort(), ['opencode', 'pi']);

    const agExternal = discoverExternalOAuthForProvider('antigravity', { env });
    assert.equal(agExternal.length, 1);
    assert.equal(agExternal[0].sourceDetail, 'pi');
    assert.equal(agExternal[0].email, 'pi-ag@example.com');

    const ocExternal = discoverExternalOAuthForProvider('opencode', { env });
    assert.equal(ocExternal.length, 1);
    assert.equal(ocExternal[0].sourceDetail, 'orca');
    assert.equal(ocExternal[0].profileLabel, 'Work Go');
  });
});

test('OpenCode, Copilot, Claude, Codex, and Antigravity collectors sync Pi and OpenCode OAuth accounts end-to-end', async () => {
  await withTempDir(async (root) => {
    const { DatabaseSync } = require('node:sqlite');
    const piDir = path.join(root, 'pi-agent');
    fs.mkdirSync(piDir, { recursive: true });
    fs.writeFileSync(path.join(piDir, 'auth.json'), JSON.stringify({
      anthropic: { type: 'oauth', access: 'pi-claude-access', refresh: 'pi-claude-ref', expires: Date.now() + 3_600_000 },
      'openai-codex': {
        type: 'oauth',
        access: 'pi-codex-access',
        accountId: 'ws-pi-1',
        idToken: makeJwt({ email: 'pi-user@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'ws-pi-1', chatgpt_plan_type: 'plus' } })
      },
      'github-copilot': { type: 'oauth', access: 'tid=ephemeral', refresh: 'gho_pi_copilot_123' },
      'google-antigravity': { type: 'oauth', access: 'pi-ag-access', refresh: 'pi-ag-ref', expires: Date.now() + 3_600_000, email: 'pi-ag@example.com', projectId: 'proj-pi' }
    }));

    const orcaDir = path.join(root, 'orca');
    const orcaOcDir = path.join(orcaDir, 'opencode-accounts', 'oc-1', 'xdg-data', 'opencode');
    fs.mkdirSync(orcaOcDir, { recursive: true });
    fs.writeFileSync(path.join(orcaDir, 'opencode-accounts', 'oc-1', 'profile.json'), JSON.stringify({ label: 'Orca Go' }));
    const orcaDb = new DatabaseSync(path.join(orcaOcDir, 'opencode.db'));
    orcaDb.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, active INTEGER, time_created INTEGER, value TEXT)');
    orcaDb.prepare('INSERT INTO credential (id, integration_id, active, time_created, value) VALUES (?, ?, 1, 1, ?)').run(
      'c-go',
      'opencode',
      JSON.stringify({ type: 'oauth', access: 'orca-go-oauth', expires: Date.now() + 3_600_000, metadata: { orgID: 'wrk_go_1', accountID: 'acc_go_1' } })
    );
    orcaDb.close();

    const env = {
      PI_CODING_AGENT_DIR: piDir,
      ORCA_USER_DATA_PATH: orcaDir,
      CLAUDE_CONFIG_DIR: path.join(root, 'empty-claude'),
      CODEX_HOME: path.join(root, 'empty-codex'),
      XDG_DATA_HOME: path.join(root, 'empty-xdg')
    };

    // 1. OpenCode syncs Orca-managed OpenCode profile with sourceDetail: 'orca'
    const ocRow = await fetchOpenCodeLimits(
      { orcaAccountSyncEnabled: true },
      {
        env,
        readOrcaAccountSnapshot: async () => null,
        fetch: async (url) => {
          assert.ok(url.includes('/zen/go/v1/usage'));
          return {
            ok: true,
            status: 200,
            json: async () => ({
              usage: {
                rolling: { percent: 18, resetsAt: '2026-12-27T12:00:00Z' },
                weekly: { percent: 32, resetsAt: '2027-01-01T00:00:00Z' }
              }
            })
          };
        }
      }
    );
    const ocList = Array.isArray(ocRow) ? ocRow : [ocRow];
    assert.equal(ocList[0].status, 'ok');
    assert.equal(ocList[0].source, 'oauth');
    assert.equal(ocList[0].sourceDetail, 'orca');
    assert.equal(ocList[0].accountName, 'Orca Go');

    // 2. Copilot discovers Pi token via accountSlotFetcher with sourceDetail: 'pi'
    assert.equal(copilotLimits.discoverAccountSlots({ env }, { orcaAccountSyncEnabled: false }).length, 0);
    const copilotRows = await LIMIT_PROVIDER_FETCHERS.copilot(
      { orcaAccountSyncEnabled: true },
      {
        env,
        providerRuntimeState: new Map(),
        fetch: async (url) => {
          if (url.includes('/copilot_internal/user')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                copilot_plan: 'pro',
                quota_reset_date: '2027-01-01',
                quota_snapshots: {
                  premium_interactions: { entitlement: 300, remaining: 210, percent_remaining: 70 },
                  chat: { entitlement: 100, remaining: 90, percent_remaining: 90 }
                }
              })
            };
          }
          return { ok: true, status: 200, json: async () => ({ login: 'pi-octocat', id: 42 }) };
        }
      }
    );
    const cpList = Array.isArray(copilotRows) ? copilotRows : [copilotRows];
    const piCopilot = cpList.find((r) => r.accountName === 'pi-octocat');
    assert.ok(piCopilot);
    assert.equal(piCopilot.status, 'ok');
    assert.equal(piCopilot.sourceDetail, 'pi');

    // 3. Claude discovers Pi Claude OAuth with sourceDetail: 'pi'
    const claudeRows = await fetchClaudeAccountsLimits(
      { orcaAccountSyncEnabled: true, claudeCliFallbackEnabled: false },
      {
        env,
        platform: 'win32',
        readWindowsCredential: false,
        readOrcaAccountSnapshot: async () => null,
        providerRuntimeState: new Map(),
        fetch: async (url) => {
          if (url.includes('/api/oauth/usage')) {
            return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 33 }, seven_day: { utilization: 12 } }) };
          }
          return { ok: true, status: 200, json: async () => ({ account: { uuid: 'pi-u1', email: 'pi-claude@example.com' }, organization: { uuid: 'pi-org1' } }) };
        }
      }
    );
    const piClaude = claudeRows.find((r) => r.accountEmail === 'pi-claude@example.com');
    assert.ok(piClaude);
    assert.equal(piClaude.source, 'oauth');
    assert.equal(piClaude.sourceDetail, 'pi');

    // 4. Codex discovers Pi Codex OAuth with sourceDetail: 'pi'
    const codexRows = await fetchCodexLimits(
      { orcaAccountSyncEnabled: true, includeLiveCodexAccount: false },
      {
        env,
        platform: 'win32',
        readOrcaAccountSnapshot: async () => null,
        fetch: async (url) => {
          if (url.includes('rate-limit-reset-credits')) return { ok: true, status: 200, json: async () => ({ available_count: 0, credits: [] }) };
          return {
            ok: true,
            status: 200,
            json: async () => ({
              plan_type: 'plus',
              rate_limit: {
                primary_window: { used_percent: 21, limit_window_seconds: 18000 },
                secondary_window: { used_percent: 9, limit_window_seconds: 604800 }
              }
            })
          };
        }
      }
    );
    const piCodex = codexRows.find((r) => r.accountEmail === 'pi-user@example.com');
    assert.ok(piCodex);
    assert.equal(piCodex.source, 'oauth');
    assert.equal(piCodex.sourceDetail, 'pi');

    // 5. Antigravity discovers Pi Google Antigravity OAuth with sourceDetail: 'pi'
    const agRows = await fetchAntigravityLimits(
      { antigravityQuotaSource: 'cli', orcaAccountSyncEnabled: true },
      {
        env,
        readOrcaAccountSnapshot: async () => null,
        antigravityCliQuota: async () => null,
        fetch: async (url) => {
          if (url.includes('loadCodeAssist')) {
            return { ok: true, status: 200, json: async () => ({ cloudaicompanionProject: 'proj-pi', currentTier: { name: 'Pro' } }) };
          }
          if (url.includes('retrieveUserQuotaSummary')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                groups: [{
                  displayName: 'Gemini Models',
                  buckets: [{ bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.75, resetTime: '2026-12-27T14:00:00Z' }]
                }]
              })
            };
          }
          return { ok: false, status: 404, json: async () => ({}) };
        }
      }
    );
    const piAg = agRows.find((r) => r.accountEmail === 'pi-ag@example.com');
    assert.ok(piAg);
    assert.equal(piAg.status, 'ok');
    assert.equal(piAg.source, 'oauth');
    assert.equal(piAg.sourceDetail, 'pi');
  });
});
