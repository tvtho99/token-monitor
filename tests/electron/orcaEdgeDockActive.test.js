'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildEdgeDockCells } = require('../../src/electron/renderer/edgeDock/presentation');

function makeStats(providers) {
  return {
    updatedAt: new Date().toISOString(),
    periods: { today: { totalTokens: 0, costUsd: 0, sessions: [], devices: [] } },
    devices: [{ deviceId: 'local', limits: { providers } }],
    limits: { providers }
  };
}

test('Edge Dock follows Orca active key for Codex and Claude and respects lowest mode', () => {
  const codexRows = [
    { provider: 'codex', accountKey: 'cx-key-1', accountEmail: 'one@example.test', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 90, windowMinutes: 300 }] },
    { provider: 'codex', accountKey: 'cx-key-2', accountEmail: 'two@example.test', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 20, windowMinutes: 300 }] }
  ];
  const claudeRows = [
    { provider: 'claude', accountKey: 'cl-key-1', accountEmail: 'c1@example.test', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 85, windowMinutes: 300 }] },
    { provider: 'claude', accountKey: 'cl-key-2', accountEmail: 'c2@example.test', status: 'ok', sourceDetail: 'orca', windows: [{ kind: 'session', usedPercent: 10, windowMinutes: 300 }] }
  ];
  const stats = makeStats([...codexRows, ...claudeRows]);

  const activeCells = buildEdgeDockCells(stats, {
    limitsEnabled: true,
    limitProviders: 'codex,claude',
    items: [{ type: 'limit', provider: 'codex' }, { type: 'limit', provider: 'claude' }],
    localDeviceId: 'local',
    activeCodexAccountKey: 'cx-key-2',
    activeClaudeAccountKey: 'cl-key-2'
  });
  const codexCell = activeCells.find(cell => cell.provider === 'codex');
  const claudeCell = activeCells.find(cell => cell.provider === 'claude');
  assert.equal(codexCell.accounts.find(a => a.active)?.accountKey, 'cx-key-2');
  assert.equal(codexCell.remainingPercent, 80);
  assert.equal(claudeCell.accounts.find(a => a.active)?.accountKey, 'cl-key-2');
  assert.equal(claudeCell.remainingPercent, 90);

  // In lowest mode, headline uses tightest account (10% / 15% remaining) even though #2 is active.
  const lowestCells = buildEdgeDockCells(stats, {
    limitsEnabled: true,
    limitProviders: 'codex,claude',
    items: [
      { type: 'limit', provider: 'codex', accountMode: 'lowest' },
      { type: 'limit', provider: 'claude', accountMode: 'lowest' }
    ],
    localDeviceId: 'local',
    activeCodexAccountKey: 'cx-key-2',
    activeClaudeAccountKey: 'cl-key-2'
  });
  assert.equal(lowestCells.find(cell => cell.provider === 'codex').remainingPercent, 10);
  assert.equal(lowestCells.find(cell => cell.provider === 'claude').remainingPercent, 15);
});
