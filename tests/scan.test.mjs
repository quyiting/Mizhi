import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, writeDefaultConfig } from '../src/config.mjs';
import { scanJobs } from '../src/scan.mjs';
import { createInitialState, saveState } from '../src/store.mjs';

test('冷却期间 scan 在打开浏览器前直接拒绝', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mizhi-scan-'));
  try {
    writeDefaultConfig(root);
    const config = loadConfig(root);
    const now = new Date('2026-12-18T15:00:00+08:00');
    const state = createInitialState(config, now);
    state.cooldown = {
      until: '2027-01-02T13:44:00+08:00',
      reason: '账号受限',
      setAt: now.toISOString(),
    };
    saveState(root, state);
    const result = await scanJobs({ root, config, now });
    assert.equal(result.skippedByGate, true);
    assert.equal(result.gate.kind, 'cooldown');
    assert.equal(result.cards, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
