import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultConfig } from '../src/config.mjs';
import {
  addApplication,
  addToBlocklist,
  createInitialState,
  isBlocked,
  queueCandidates,
} from '../src/store.mjs';

const config = createDefaultConfig();

function candidate(company, score, status = 'new') {
  return {
    company,
    title: 'Java 后端',
    jobId: `job-${company}`,
    url: `https://www.zhipin.com/job_detail/job-${company}.html`,
    status,
    score,
  };
}

test('投递后加入屏蔽名单，且不会重复投递', () => {
  const state = createInitialState(config);
  const item = candidate('杭州甲科技', 80);
  state.candidates.push(item);
  const first = addApplication(state, item, new Date());
  assert.equal(first.added, true);
  assert.equal(state.daily.applied, 0);
  assert.equal(isBlocked(state, '杭州甲科技'), true);
  const second = addApplication(state, item, new Date());
  assert.equal(second.added, false);
});

test('屏蔽名单阻止新公司投递', () => {
  const state = createInitialState(config);
  addToBlocklist(state, '杭州乙科技');
  const item = candidate('杭州乙科技', 80);
  state.candidates.push(item);
  const result = addApplication(state, item, new Date());
  assert.equal(result.added, false);
  assert.equal(result.blocked, true);
});

test('队列优先处理已发招呼语的候选，再按分数排序', () => {
  const state = createInitialState(config);
  state.candidates.push(
    candidate('杭州高分', 95),
    candidate('杭州低分', 40),
    candidate('杭州补常用语', 20, 'greeting_sent'),
    candidate('杭州已跳过', 99, 'skipped')
  );
  const queue = queueCandidates(state);
  assert.deepEqual(
    queue.map((item) => item.company),
    ['杭州补常用语', '杭州高分', '杭州低分']
  );
});
