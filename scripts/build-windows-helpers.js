'use strict';

const { buildWindowsDock } = require('./build-windows-dock');
const { buildWindowsAgy } = require('./build-windows-agy');

async function beforePack(context) {
  if (context.electronPlatformName !== 'win32') return;
  const root = context.packager.projectDir;
  buildWindowsDock({ root });
  buildWindowsAgy({ root });
}

module.exports = { default: beforePack };
