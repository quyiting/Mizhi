import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, writeDefaultConfig } from '../src/config.mjs';
import { migrateLegacy } from '../src/migrate.mjs';
import { countStatuses, createInitialState, loadState, queueCandidates, saveState } from '../src/store.mjs';

test('迁移旧候选、投递和屏蔽名单，重复运行保持幂等', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'mizhi-test-'));
  const root = path.join(parent, 'mizhi');
  fs.mkdirSync(root);
  writeDefaultConfig(root);
  const config = loadConfig(root);
  saveState(root, createInitialState(config, new Date()));

  const legacy = parent;
  fs.writeFileSync(
    path.join(legacy, 'boss-candidates.json'),
    JSON.stringify({
      generatedAt: new Date().toISOString(),
      jobs: [
        {
          company: '旧已投公司',
          title: 'Java 后端',
          salary: '12-18K',
          experience: '1-3年',
          degree: '本科',
          city: '杭州',
          companySize: '100-499人',
          jobId: 'old-1',
          url: 'https://www.zhipin.com/job_detail/old-1.html',
          status: 'applied',
        },
        {
          company: '旧待投公司',
          title: 'Java 开发',
          salary: '10-15K',
          experience: '经验不限',
          degree: '本科',
          city: '杭州',
          companySize: '20-99人',
          jobId: 'old-2',
          url: 'https://www.zhipin.com/job_detail/old-2.html',
          status: 'new',
        },
      ],
    })
  );
  fs.writeFileSync(
    path.join(legacy, 'boss-applied.json'),
    JSON.stringify({
      target: 100,
      completed: 1,
      applications: [
        {
          company: '旧已投公司',
          title: 'Java 后端',
          jobId: 'old-1',
          greetingAt: '2026-12-18T14:00:00+08:00',
          phraseAt: '2026-12-18T14:01:00+08:00',
        },
      ],
    })
  );
  fs.writeFileSync(path.join(legacy, 'boss-blocklist.json'), JSON.stringify(['旧已投公司', '旧屏蔽公司']));

  const first = migrateLegacy({ root, config, legacyDir: legacy });
  assert.equal(first.applicationsAdded, 1);
  assert.equal(first.candidatesAdded, 2);
  assert.equal(first.blocklistAdded, 1);
  const state = loadState(root, config);
  assert.equal(state.applications.length, 1);
  assert.equal(state.applications[0].source, 'legacy_import');
  assert.equal(queueCandidates(state).length, 1);
  assert.equal(isBlockedCompany(state, '旧屏蔽公司'), true);
  assert.equal(countStatuses(state).applied, 1);

  const second = migrateLegacy({ root, config, legacyDir: legacy });
  assert.equal(second.applicationsAdded, 0);
  assert.equal(second.candidatesAdded, 0);
  assert.equal(second.blocklistAdded, 0);
  fs.rmSync(parent, { recursive: true, force: true });
});

function isBlockedCompany(state, company) {
  return state.blocklist.includes(company);
}
