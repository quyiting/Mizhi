import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultConfig } from '../src/config.mjs';
import {
  containsKeyword,
  evaluateCandidate,
  parseCompanySize,
  parseSalary,
} from '../src/matcher.mjs';

const config = createDefaultConfig();

test('默认薪资下限为 13K', () => {
  assert.equal(config.profile.minSalaryK, 13);
});

function base(overrides = {}) {
  return {
    company: '杭州示例科技',
    title: 'Java 后端开发工程师',
    salary: '12-18K',
    experience: '1-3年',
    degree: '本科',
    city: '杭州',
    companySize: '100-499人',
    skills: ['Java', 'Spring'],
    labels: ['1-3年', '本科', 'Java'],
    ...overrides,
  };
}

test('containsKeyword 用词边界区分 Java 与 JavaScript', () => {
  assert.equal(containsKeyword('Java 后端', 'java'), true);
  assert.equal(containsKeyword('JavaScript 工程师', 'java'), false);
  assert.equal(containsKeyword('Go 语言后端', 'go'), true);
});

test('parseSalary 支持月薪、年薪和元/月', () => {
  const monthly = parseSalary('12-18K');
  assert.equal(monthly.kind, 'monthly');
  assert.equal(monthly.maxK, 18);

  const annual = parseSalary('20-35w');
  assert.equal(annual.kind, 'annual');
  assert.ok(Math.abs(annual.maxK - 35 / 12) < 0.0001);

  assert.equal(parseSalary('150-300元/天'), null);
});

test('parseCompanySize 解析区间、以上和以下', () => {
  assert.deepEqual(parseCompanySize('100-499人'), { min: 100, max: 499, raw: '100-499人' });
  assert.equal(parseCompanySize('1000人以上').max, Infinity);
  assert.equal(parseCompanySize('50人以下').max, 50);
  assert.equal(parseCompanySize('未公开'), null);
});

test('符合条件的 Java 后端岗位可投', () => {
  const result = evaluateCandidate(base(), config);
  assert.equal(result.eligible, true);
  assert.equal(result.salary.kind, 'monthly');
  assert.ok(result.score >= 50);
});

test('排除高级、校招、非杭州、超规模和低薪岗位', () => {
  const cases = [
    base({ title: '高级 Java 后端工程师' }),
    base({ title: '2027届 Java 后端' }),
    base({ city: '上海' }),
    base({ companySize: '1000-9999人' }),
    base({ salary: '5-7K' }),
    base({ salary: '10-12K' }),
  ];
  for (const candidate of cases) {
    const result = evaluateCandidate(candidate, config);
    assert.equal(result.eligible, false, JSON.stringify(candidate));
    assert.ok(result.rejectReasons.length > 0);
  }
});

test('纯 JavaScript 岗位不会因为标题里有 Java 字样被放行', () => {
  const result = evaluateCandidate(
    base({
      title: 'JavaScript 开发工程师',
      skills: ['JavaScript', 'Node.js'],
      labels: ['1-3年', '本科', 'JavaScript'],
    }),
    config
  );
  assert.equal(result.eligible, false);
});
