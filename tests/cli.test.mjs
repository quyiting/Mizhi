import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/mizhi.mjs', import.meta.url));

function run(root, args) {
  return execFileSync(process.execPath, [bin, ...args, '--root', root], {
    encoding: 'utf8',
    env: { ...process.env, TZ: 'Asia/Shanghai' },
  });
}

test('CLI 初始化、状态、冷却和 dry-run 可以离线运行', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mizhi-cli-'));
  try {
    const init = run(root, ['init']);
    assert.match(init, /config\.json/);
    assert.equal(fs.existsSync(path.join(root, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(root, 'data', 'state.json')), true);

    const status = JSON.parse(run(root, ['status', '--json']));
    assert.equal(status.target, 100);
    assert.equal(status.completed, 0);
    assert.equal(status.dailyMax, 50);
    assert.equal(status.runMax, 20);

    run(root, ['cooldown', 'set', '--until', '2099-01-01T00:00:00+08:00', '--reason', 'test']);
    const cooling = JSON.parse(run(root, ['status', '--json']));
    assert.equal(cooling.gate.kind, 'cooldown');
    assert.equal(cooling.cooldown.until, '2098-12-31T16:00:00.000Z');

    const dryRun = run(root, ['apply', '--dry-run']);
    assert.match(dryRun, /门禁：不可投递/);
    assert.match(dryRun, /候选预览|没有符合条件的候选/);

    run(root, ['cooldown', 'clear']);
    const cleared = JSON.parse(run(root, ['status', '--json']));
    assert.equal(cleared.cooldown.until, null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI 可以选择和切换投递节奏预设', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mizhi-preset-'));
  try {
    run(root, ['init', '--preset', 'conservative']);
    let config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    assert.equal(config.apply.dailyMax, 15);
    assert.equal(config.apply.runMax, 10);

    run(root, ['preset', '日常']);
    config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    assert.equal(config.apply.dailyMax, 50);
    assert.equal(config.apply.runMax, 20);
    assert.equal(config.apply.minDelaySec, 45);

    const listed = run(root, ['preset', 'show']);
    assert.match(listed, /当前节奏/);
    assert.match(listed, /aggressive（激进）/);
    assert.match(listed, /turbo（极速）/);

    run(root, ['preset', '极速']);
    config = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
    assert.equal(config.apply.minDelaySec, 30);
    assert.equal(config.apply.maxDelaySec, 40);
    assert.equal(config.apply.longBreakEvery, 10);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
