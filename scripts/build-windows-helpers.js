'use strict';

const { buildWindowsAgy } = require('./build-windows-agy');
const { buildWindowsDock } = require('./build-windows-dock');

async function beforePack(context) {
  if (context.electronPlatformName !== 'win32') return;
  const root = context.packager.projectDir;
  buildWindowsAgy({ root });
  buildWindowsDock({ root });
}

module.exports = { default: beforePack };
