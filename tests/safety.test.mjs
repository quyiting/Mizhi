import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultConfig } from '../src/config.mjs';
import {
  applyRiskToState,
  checkApplyGate,
  detectRisk,
  extractBanUntil,
  getTodayApplied,
} from '../src/safety.mjs';
import { createInitialState } from '../src/store.mjs';

const config = createDefaultConfig();
const at = (value) => new Date(value);

test('从访问受限文案中提取恢复时间', () => {
  const text =
    '访问受限，您的 IP 存在异常行为，将于 2027-01-02 13:44 恢复正常。当前IP：127.0.0.1';
  const until = extractBanUntil(text);
  assert.ok(until);
  assert.equal(until.getHours(), 13);
  assert.equal(until.getMinutes(), 44);
});

test('detectRisk 识别受限、登录和验证码', () => {
  assert.equal(
    detectRisk({ title: '访问受限', body: '您的账号存在异常行为' }).kind,
    'restricted'
  );
  assert.equal(
    detectRisk({ url: 'https://www.zhipin.com/web/user/?ka=header-login', body: '扫码登录' }).kind,
    'login'
  );
  assert.equal(detectRisk({ title: '安全验证', body: '请完成安全验证' }).kind, 'security');
  assert.equal(detectRisk({ title: '正常职位', body: 'Java 后端 12-18K' }), null);
});

test('识别 BOSS 每日沟通上限并作为次日自动恢复的平台限额', () => {
  const risk = detectRisk({
    title: '职位详情',
    body: '您已达到沟通上限\n您今天已与150位BOSS沟通，休息一下，明天再来吧～',
  });
  assert.equal(risk.kind, 'daily_limit');

  const now = at('2026-12-18T15:00:00+08:00');
  const state = createInitialState(config, now);
  applyRiskToState(state, config, risk, now);

  assert.equal(state.platformLimit.date, '2026-12-18');
  assert.equal(state.cooldown.until, null);
  assert.equal(checkApplyGate({ config, state, now }).kind, 'platform_limit');
  assert.equal(
    checkApplyGate({ config, state, now: at('2026-12-19T10:00:00+08:00') }).ok,
    true
  );
});

test('门禁在正常白天可通过', () => {
  const state = createInitialState(config, at('2026-12-18T15:00:00+08:00'));
  const gate = checkApplyGate({
    config,
    state,
    now: at('2026-12-18T15:00:00+08:00'),
  });
  assert.equal(gate.ok, true);
});

test('门禁受目标、冷却、日限额和时段限制', () => {
  const now = at('2026-12-18T15:00:00+08:00');
  const targetState = createInitialState(config, now);
  targetState.applications = Array.from({ length: 100 }, (_, i) => ({ company: `c${i}` }));
  assert.equal(checkApplyGate({ config, state: targetState, now }).kind, 'target');

  const cooldownState = createInitialState(config, now);
  cooldownState.cooldown = {
    until: at('2027-01-02T13:44:00+08:00').toISOString(),
    reason: 'test',
    setAt: now.toISOString(),
  };
  assert.equal(checkApplyGate({ config, state: cooldownState, now }).kind, 'cooldown');

  const dailyState = createInitialState(config, now);
  dailyState.daily.applied = config.apply.dailyMax;
  assert.equal(getTodayApplied(dailyState, config.timezone, now), config.apply.dailyMax);
  assert.equal(checkApplyGate({ config, state: dailyState, now }).kind, 'daily');

  const nightState = createInitialState(config, now);
  assert.equal(
    checkApplyGate({
      config,
      state: nightState,
      now: at('2026-12-18T22:00:00+08:00'),
    }).kind,
    'hours'
  );
});

test('风控会写入冷却并保留恢复时间', () => {
  const now = at('2026-12-18T15:00:00+08:00');
  const state = createInitialState(config, now);
  applyRiskToState(
    state,
    config,
    { kind: 'restricted', message: '访问受限', until: at('2027-01-02T13:44:00+08:00') },
    now
  );
  assert.equal(state.cooldown.until, at('2027-01-02T13:44:00+08:00').toISOString());
  assert.match(state.cooldown.reason, /访问受限/);
});
