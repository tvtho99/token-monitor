'use strict';

const { buildWindowsDock } = require('./build-windows-dock');

async function beforePack(context) {
  if (context.electronPlatformName !== 'win32') return;
  const root = context.packager.projectDir;
  buildWindowsDock({ root });
}

module.exports = { default: beforePack };
