'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies'];

function readJsonFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return { error: `Missing ${filePath}` };
  }
  try {
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!data || typeof data !== 'object') {
      return { error: `Invalid JSON object in ${filePath}` };
    }
    return { data };
  } catch (error) {
    return { error: `Failed to parse ${filePath}: ${error.message}` };
  }
}

function matchesList(list, value) {
  if (!Array.isArray(list) || list.length === 0) return true;
  const positive = [];
  const negated = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    if (item.startsWith('!')) {
      negated.push(item.slice(1));
    } else {
      positive.push(item);
    }
  }
  if (negated.includes(value)) return false;
  if (positive.length > 0 && !positive.includes(value)) return false;
  return true;
}

function matchesHostPlatform(entry, platform, arch) {
  if (Array.isArray(entry.libc) && entry.libc.length > 0 && platform !== 'linux') {
    return false;
  }
  return matchesList(entry.os, platform) && matchesList(entry.cpu, arch);
}

function isRequiredForHost(entry, platform, arch) {
  if (!entry || entry.link || entry.inBundle) return false;
  if (!entry.optional) return true;
  return (Array.isArray(entry.os) || Array.isArray(entry.cpu)) && matchesHostPlatform(entry, platform, arch);
}

function compareDependencyMaps(pkgJson, lockRoot) {
  for (const field of DEPENDENCY_FIELDS) {
    const pkgMap = pkgJson[field] && typeof pkgJson[field] === 'object' ? pkgJson[field] : {};
    const lockMap = lockRoot[field] && typeof lockRoot[field] === 'object' ? lockRoot[field] : {};
    const pkgKeys = Object.keys(pkgMap);
    const lockKeys = Object.keys(lockMap);
    if (pkgKeys.length !== lockKeys.length) {
      return `package.json ${field} differs from package-lock.json`;
    }
    for (const key of pkgKeys) {
      if (!Object.hasOwn(lockMap, key) || lockMap[key] !== pkgMap[key]) {
        return `package.json ${field}.${key} differs from package-lock.json`;
      }
    }
  }
  return null;
}

function checkNodeModulesSync({
  root = path.resolve(__dirname, '..'),
  platform = process.platform,
  arch = process.arch,
  expectedBin = platform === 'win32' ? 'electron-builder.cmd' : 'electron-builder'
} = {}) {
  const pkgResult = readJsonFile(path.join(root, 'package.json'));
  if (pkgResult.error) return { inSync: false, reason: pkgResult.error };

  const lockResult = readJsonFile(path.join(root, 'package-lock.json'));
  if (lockResult.error) return { inSync: false, reason: lockResult.error };

  const lockPackages = lockResult.data.packages;
  if (!lockPackages || typeof lockPackages !== 'object') {
    return { inSync: false, reason: 'package-lock.json is missing packages map' };
  }

  const rootLockEntry = lockPackages[''];
  if (!rootLockEntry || typeof rootLockEntry !== 'object') {
    return { inSync: false, reason: 'package-lock.json is missing root entry ""' };
  }

  const depMismatch = compareDependencyMaps(pkgResult.data, rootLockEntry);
  if (depMismatch) {
    return { inSync: false, reason: depMismatch };
  }

  if (expectedBin) {
    const binPath = path.join(root, 'node_modules', '.bin', expectedBin);
    if (!fs.existsSync(binPath)) {
      return { inSync: false, reason: `Missing ${path.join('node_modules', '.bin', expectedBin)}` };
    }
  }

  const installedResult = readJsonFile(path.join(root, 'node_modules', '.package-lock.json'));
  if (installedResult.error) return { inSync: false, reason: installedResult.error };

  const installedPackages = installedResult.data.packages;
  if (!installedPackages || typeof installedPackages !== 'object') {
    return { inSync: false, reason: 'node_modules/.package-lock.json is missing packages map' };
  }

  for (const [pkgPath, lockEntry] of Object.entries(lockPackages)) {
    if (!pkgPath || !isRequiredForHost(lockEntry, platform, arch)) continue;

    const nmEntry = Object.hasOwn(installedPackages, pkgPath) ? installedPackages[pkgPath] : null;
    if (!nmEntry) {
      return { inSync: false, reason: `${pkgPath} (${lockEntry.version}) is missing from node_modules` };
    }
    if (nmEntry.version !== lockEntry.version) {
      return {
        inSync: false,
        reason: `${pkgPath} version mismatch: installed ${nmEntry.version}, expected ${lockEntry.version}`
      };
    }
    if (lockEntry.integrity && nmEntry.integrity !== lockEntry.integrity) {
      return { inSync: false, reason: `${pkgPath} integrity mismatch against package-lock.json` };
    }

    const diskPkgJson = path.join(root, ...pkgPath.split('/'), 'package.json');
    const diskPkgResult = readJsonFile(diskPkgJson);
    if (diskPkgResult.error) {
      return { inSync: false, reason: `${pkgPath} is missing or unreadable on disk: ${diskPkgResult.error}` };
    }
    if (lockEntry.version && diskPkgResult.data.version !== lockEntry.version) {
      return {
        inSync: false,
        reason: `${pkgPath} on-disk version mismatch: installed ${diskPkgResult.data.version}, expected ${lockEntry.version}`
      };
    }
  }

  for (const [pkgPath, nmEntry] of Object.entries(installedPackages)) {
    if (!pkgPath) continue;
    const lockEntry = Object.hasOwn(lockPackages, pkgPath) ? lockPackages[pkgPath] : null;
    if (!lockEntry) {
      return { inSync: false, reason: `Stale package ${pkgPath} (${nmEntry.version}) is not in package-lock.json` };
    }
    if (nmEntry.version !== lockEntry.version) {
      return {
        inSync: false,
        reason: `Stale package ${pkgPath} version ${nmEntry.version} (expected ${lockEntry.version})`
      };
    }
    if (lockEntry.integrity && nmEntry.integrity !== lockEntry.integrity) {
      return { inSync: false, reason: `Stale package ${pkgPath} integrity mismatch` };
    }
  }

  return { inSync: true };
}

if (require.main === module) {
  const result = checkNodeModulesSync();
  if (!result.inSync) {
    console.error(`[build-deps] ${result.reason}`);
    process.exit(1);
  }
}

module.exports = {
  checkNodeModulesSync,
  isRequiredForHost,
  matchesHostPlatform,
  matchesList
};
