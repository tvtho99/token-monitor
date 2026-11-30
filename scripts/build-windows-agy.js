'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const SOURCES = ['helper', 'base', 'json', 'timeutil', 'store', 'procguard', 'switch', 'cred'];
const ALLOWED_IMPORT = /^(kernel32|advapi32|ucrtbase|msvcrt|api-ms-win-crt-[\w-]+)\.dll$/i;

function buildWindowsAgy({ root = path.resolve(__dirname, '..') } = {}) {
  if (process.platform !== 'win32') throw new Error('The AGY Switcher helper must be built on Windows.');
  const output = path.join(root, 'build', 'windows-agy', 'TokenMonitor.AgySwitcher.exe');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  execFileSync('gcc', [
    '-std=c11', '-O2', '-Wall', '-Wextra', '-Werror', '-municode', '-mwindows', '-static',
    '-o', output, ...SOURCES.map(name => path.join(root, 'src', 'windows-agy', name + '.c')),
    '-lkernel32', '-ladvapi32'
  ], { stdio: 'inherit', windowsHide: true });
  const details = execFileSync('objdump', ['-p', output], { encoding: 'utf8', windowsHide: true });
  const imports = [...details.matchAll(/DLL Name:\s+(\S+)/g)].map(match => match[1]);
  if (!details.includes('file format pei-x86-64') || imports.length === 0 || !imports.every(name => ALLOWED_IMPORT.test(name))) {
    throw new Error('AGY Switcher helper must be x64 and import only supported Windows system DLLs.');
  }
  return output;
}

if (require.main === module) console.log(buildWindowsAgy());
module.exports = { buildWindowsAgy };
