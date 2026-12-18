import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APPLY_PRESETS,
  createDefaultConfig,
  getApplyPreset,
  presetApplyFields,
  resolvePresetName,
  validateConfig,
} from '../src/config.mjs';

test('默认使用日常档：50 家/天、单次 20 家、30 秒硬下限以上', () => {
  const config = createDefaultConfig();
  assert.equal(config.apply.dailyMax, 50);
  assert.equal(config.apply.runMax, 20);
  assert.equal(config.apply.minDelaySec, 45);
  assert.equal(config.apply.maxDelaySec, 90);
  assert.equal(config.apply.longBreakEvery, 5);
});

test('预设名称支持英文、中文和快捷别名', () => {
  assert.equal(resolvePresetName('conservative'), 'conservative');
  assert.equal(resolvePresetName('保守'), 'conservative');
  assert.equal(resolvePresetName('日常'), 'balanced');
  assert.equal(resolvePresetName('fast'), 'aggressive');
  assert.equal(resolvePresetName('极速'), 'turbo');
  assert.equal(resolvePresetName('sprint'), 'turbo');
  assert.equal(resolvePresetName('unknown'), null);
  assert.throws(() => getApplyPreset('unknown'), /未知投递节奏档位/);
});

test('每个预设都能通过配置校验，且激进档仍不突破硬限制', () => {
  for (const key of Object.keys(APPLY_PRESETS)) {
    const config = createDefaultConfig({ preset: key });
    validateConfig(config);
    assert.ok(config.apply.minDelaySec >= 30);
    assert.ok(config.apply.dailyMax <= 150);
    assert.ok(config.apply.runMax <= 50);
  }
  const aggressive = createDefaultConfig({ preset: 'aggressive' });
  assert.equal(aggressive.apply.dailyMax, 150);
  assert.equal(aggressive.apply.runMax, 50);
  assert.equal(aggressive.apply.minDelaySec, 30);

  const turbo = createDefaultConfig({ preset: 'turbo' });
  assert.equal(turbo.apply.dailyMax, 150);
  assert.equal(turbo.apply.runMax, 50);
  assert.equal(turbo.apply.minDelaySec, 30);
  assert.equal(turbo.apply.maxDelaySec, 40);
  assert.equal(turbo.apply.longBreakEvery, 10);
});

test('预设字段可直接覆盖到已有配置，其他字段保持不变', () => {
  const config = createDefaultConfig();
  config.apply.phrase = '保留我的常用语';
  Object.assign(config.apply, presetApplyFields('激进'));
  validateConfig(config);
  assert.equal(config.apply.phrase, '保留我的常用语');
  assert.equal(config.apply.dailyMax, 150);
  assert.equal(config.apply.runMax, 50);
});

test('配置校验拒绝超过硬上限的节奏参数', () => {
  const daily = createDefaultConfig();
  daily.apply.dailyMax = 151;
  assert.throws(() => validateConfig(daily), /dailyMax/);

  const run = createDefaultConfig();
  run.apply.runMax = 51;
  assert.throws(() => validateConfig(run), /runMax/);

  const delay = createDefaultConfig();
  delay.apply.minDelaySec = 29;
  assert.throws(() => validateConfig(delay), /minDelaySec/);
});
