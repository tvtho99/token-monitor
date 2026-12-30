'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  checkNodeModulesSync,
  isRequiredForHost,
  matchesHostPlatform,
  matchesList
} = require('../../scripts/check-node-modules-sync');

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
}

function createFixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tm-nm-sync-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const pkgJson = 'pkgJson' in overrides ? overrides.pkgJson : {
    name: 'token-monitor',
    version: '0.108.0',
    dependencies: {
      koffi: '^3.5.0',
      tokscale: '^4.25.0'
    },
    devDependencies: {
      electron: '45.7.0'
    }
  };

  const lockfile = 'lockfile' in overrides ? overrides.lockfile : {
    name: 'token-monitor',
    version: '0.108.0',
    lockfileVersion: 3,
    packages: {
      '': {
        name: 'token-monitor',
        version: '0.108.0',
        dependencies: {
          koffi: '^3.5.0',
          tokscale: '^4.25.0'
        },
        devDependencies: {
          electron: '45.7.0'
        }
      },
      'node_modules/electron': {
        version: '45.7.0',
        integrity: 'sha512-electron-4570',
        dev: true
      },
      'node_modules/koffi': {
        version: '3.5.0',
        integrity: 'sha512-koffi-350'
      },
      'node_modules/tokscale': {
        version: '4.25.0',
        integrity: 'sha512-tokscale-4250'
      },
      'node_modules/@tokscale/cli-win32-x64-msvc': {
        version: '4.25.0',
        integrity: 'sha512-tokscale-win32-x64',
        os: ['win32'],
        cpu: ['x64'],
        optional: true
      },
      'node_modules/@tokscale/cli-darwin-arm64': {
        version: '4.25.0',
        integrity: 'sha512-tokscale-darwin-arm64',
        os: ['darwin'],
        cpu: ['arm64'],
        optional: true
      },
      'node_modules/@koromix/koffi-win32-x64': {
        version: '3.5.0',
        integrity: 'sha512-koffi-win32-x64',
        os: ['win32'],
        cpu: ['x64'],
        optional: true
      },
      'node_modules/hoisted-optional-only': {
        version: '1.0.0',
        integrity: 'sha512-optional-only',
        optional: true
      }
    }
  };

  const installedLock = 'installedLock' in overrides ? overrides.installedLock : {
    name: 'token-monitor',
    version: '0.108.0',
    lockfileVersion: 3,
    packages: {
      'node_modules/electron': {
        version: '45.7.0',
        integrity: 'sha512-electron-4570',
        dev: true
      },
      'node_modules/koffi': {
        version: '3.5.0',
        integrity: 'sha512-koffi-350'
      },
      'node_modules/tokscale': {
        version: '4.25.0',
        integrity: 'sha512-tokscale-4250'
      },
      'node_modules/@tokscale/cli-win32-x64-msvc': {
        version: '4.25.0',
        integrity: 'sha512-tokscale-win32-x64',
        os: ['win32'],
        cpu: ['x64'],
        optional: true
      },
      'node_modules/@koromix/koffi-win32-x64': {
        version: '3.5.0',
        integrity: 'sha512-koffi-win32-x64',
        os: ['win32'],
        cpu: ['x64'],
        optional: true
      }
    }
  };

  if (pkgJson !== null) {
    writeJson(path.join(root, 'package.json'), pkgJson);
  }
  if (lockfile !== null) {
    writeJson(path.join(root, 'package-lock.json'), lockfile);
  }
  if (installedLock !== null) {
    writeJson(path.join(root, 'node_modules', '.package-lock.json'), installedLock);
  }

  if (overrides.createBin !== false) {
    const binPath = path.join(root, 'node_modules', '.bin', 'electron-builder.cmd');
    fs.mkdirSync(path.dirname(binPath), { recursive: true });
    fs.writeFileSync(binPath, '@echo off\r\n');
  }

  const diskPackages = overrides.diskPackages ?? (installedLock ? Object.keys(installedLock.packages) : []);
  for (const pkgPath of diskPackages) {
    if (!pkgPath) continue;
    const version = installedLock?.packages?.[pkgPath]?.version ?? '1.0.0';
    writeJson(path.join(root, ...pkgPath.split('/'), 'package.json'), { name: pkgPath, version });
  }

  return { root, pkgJson, lockfile, installedLock };
}

test('returns inSync true when lockfiles, host optional packages, and binaries match', (t) => {
  const { root } = createFixture(t);
  const result = checkNodeModulesSync({ root, platform: 'win32', arch: 'x64', expectedBin: 'electron-builder.cmd' });
  assert.deepEqual(result, { inSync: true });
});

test('ignores pure package.json app version bumps when dependency maps match package-lock.json', (t) => {
  const { root, pkgJson, lockfile } = createFixture(t);
  writeJson(path.join(root, 'package.json'), { ...pkgJson, version: '0.109.0' });
  writeJson(path.join(root, 'package-lock.json'), { ...lockfile, version: '0.109.0' });

  const result = checkNodeModulesSync({ root, platform: 'win32', arch: 'x64', expectedBin: 'electron-builder.cmd' });
  assert.deepEqual(result, { inSync: true });
});

test('returns inSync false when expected .bin executable is missing', (t) => {
  const { root } = createFixture(t, { createBin: false });
  const result = checkNodeModulesSync({ root, platform: 'win32', arch: 'x64', expectedBin: 'electron-builder.cmd' });
  assert.equal(result.inSync, false);
  assert.match(result.reason, /electron-builder\.cmd/);
});

test('returns inSync false when node_modules/.package-lock.json is missing', (t) => {
  const { root } = createFixture(t, { installedLock: null });
  const result = checkNodeModulesSync({ root, platform: 'win32', arch: 'x64', expectedBin: 'electron-builder.cmd' });
  assert.equal(result.inSync, false);
  assert.match(result.reason, /\.package-lock\.json/);
});

test('returns inSync false on required package or host-matching optional package version mismatch', (t) => {
  const { root, installedLock } = createFixture(t);
  installedLock.packages['node_modules/electron'].version = '45.6.0';
  writeJson(path.join(root, 'node_modules', '.package-lock.json'), installedLock);

  const electronMismatch = checkNodeModulesSync({ root, platform: 'win32', arch: 'x64', expectedBin: 'electron-builder.cmd' });
  assert.equal(electronMismatch.inSync, false);
  assert.match(electronMismatch.reason, /electron/);

  installedLock.packages['node_modules/electron'].version = '45.7.0';
  installedLock.packages['node_modules/@tokscale/cli-win32-x64-msvc'].version = '4.24.0';
  writeJson(path.join(root, 'node_modules', '.package-lock.json'), installedLock);

  const tokscaleMismatch = checkNodeModulesSync({ root, platform: 'win32', arch: 'x64', expectedBin: 'electron-builder.cmd' });
  assert.equal(tokscaleMismatch.inSync, false);
  assert.match(tokscaleMismatch.reason, /@tokscale\/cli-win32-x64-msvc/);
});

test('returns inSync false on integrity mismatch', (t) => {
  const { root, installedLock } = createFixture(t);
  installedLock.packages['node_modules/koffi'].integrity = 'sha512-stale';
  writeJson(path.join(root, 'node_modules', '.package-lock.json'), installedLock);

  const result = checkNodeModulesSync({ root, platform: 'win32', arch: 'x64', expectedBin: 'electron-builder.cmd' });
  assert.equal(result.inSync, false);
  assert.match(result.reason, /integrity mismatch/);
});

test('returns inSync false when a newly added host-matching optional package is missing', (t) => {
  const { root, installedLock } = createFixture(t);
  delete installedLock.packages['node_modules/@koromix/koffi-win32-x64'];
  writeJson(path.join(root, 'node_modules', '.package-lock.json'), installedLock);

  const result = checkNodeModulesSync({ root, platform: 'win32', arch: 'x64', expectedBin: 'electron-builder.cmd' });
  assert.equal(result.inSync, false);
  assert.match(result.reason, /@koromix\/koffi-win32-x64/);
});

test('returns inSync false when a removed stale package remains in node_modules/.package-lock.json', (t) => {
  const { root, installedLock } = createFixture(t);
  installedLock.packages['node_modules/@xhayper/discord-rpc'] = {
    version: '1.5.1',
    integrity: 'sha512-discord-rpc'
  };
  writeJson(path.join(root, 'node_modules', '.package-lock.json'), installedLock);

  const result = checkNodeModulesSync({ root, platform: 'win32', arch: 'x64', expectedBin: 'electron-builder.cmd' });
  assert.equal(result.inSync, false);
  assert.match(result.reason, /@xhayper\/discord-rpc/);
});

test('returns inSync false when an installed package directory is missing package.json on disk', (t) => {
  const { root } = createFixture(t, {
    diskPackages: [
      'node_modules/electron',
      'node_modules/koffi',
      'node_modules/@tokscale/cli-win32-x64-msvc',
      'node_modules/@koromix/koffi-win32-x64'
    ]
  });

  const result = checkNodeModulesSync({ root, platform: 'win32', arch: 'x64', expectedBin: 'electron-builder.cmd' });
  assert.equal(result.inSync, false);
  assert.match(result.reason, /node_modules\/tokscale/);
});

test('returns inSync false when on-disk package.json version diverges from lockfile metadata', (t) => {
  const { root } = createFixture(t);
  writeJson(path.join(root, 'node_modules', '@tokscale', 'cli-win32-x64-msvc', 'package.json'), {
    name: '@tokscale/cli-win32-x64-msvc',
    version: '4.24.0'
  });

  const result = checkNodeModulesSync({ root, platform: 'win32', arch: 'x64', expectedBin: 'electron-builder.cmd' });
  assert.equal(result.inSync, false);
  assert.match(result.reason, /@tokscale\/cli-win32-x64-msvc on-disk version mismatch: installed 4\.24\.0, expected 4\.25\.0/);
});

test('returns inSync false when on-disk package.json is invalid JSON', (t) => {
  const { root } = createFixture(t);
  fs.writeFileSync(path.join(root, 'node_modules', 'koffi', 'package.json'), '{not-json');

  const result = checkNodeModulesSync({ root, platform: 'win32', arch: 'x64', expectedBin: 'electron-builder.cmd' });
  assert.equal(result.inSync, false);
  assert.match(result.reason, /node_modules\/koffi.*Failed to parse/);
});

test('returns inSync false when package.json dependencies diverge from package-lock.json', (t) => {
  const { root, pkgJson } = createFixture(t);
  writeJson(path.join(root, 'package.json'), {
    ...pkgJson,
    dependencies: {
      ...pkgJson.dependencies,
      tokscale: '^4.26.0'
    }
  });

  const result = checkNodeModulesSync({ root, platform: 'win32', arch: 'x64', expectedBin: 'electron-builder.cmd' });
  assert.equal(result.inSync, false);
  assert.match(result.reason, /dependencies\.tokscale/);
});

test('matchesList and matchesHostPlatform honor negations and linux-only libc entries', () => {
  assert.equal(matchesList(['!darwin'], 'win32'), true);
  assert.equal(matchesList(['!darwin'], 'darwin'), false);
  assert.equal(matchesList(['win32', 'linux'], 'win32'), true);
  assert.equal(matchesList(['win32', 'linux'], 'darwin'), false);

  assert.equal(matchesHostPlatform({ os: ['linux'], cpu: ['x64'], libc: ['glibc'] }, 'win32', 'x64'), false);
  assert.equal(matchesHostPlatform({ os: ['linux'], cpu: ['x64'], libc: ['glibc'] }, 'linux', 'x64'), true);

  assert.equal(isRequiredForHost({ optional: true }, 'win32', 'x64'), false);
  assert.equal(isRequiredForHost({ optional: true, os: ['win32'], cpu: ['x64'] }, 'win32', 'x64'), true);
  assert.equal(isRequiredForHost({ optional: true, os: ['win32'], cpu: ['x64'], link: true }, 'win32', 'x64'), false);
  assert.equal(isRequiredForHost({ optional: true, os: ['win32'], cpu: ['x64'], inBundle: true }, 'win32', 'x64'), false);
});
