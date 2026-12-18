import test from 'node:test';
import assert from 'node:assert/strict';
import { companyNamesCompatible } from '../src/apply.mjs';

test('公司名支持品牌名、简称和截断名称', () => {
  const cases = [
    [{ company: '问顶科技' }, { companyName: '杭州问顶信息科技有限公司' }],
    [{ company: '杭州超会联网络科技' }, { companyName: '杭州超会联技术有限公司' }],
    [{ company: '脚本科技' }, { companyName: '杭州脚本信息技术有限公司' }],
    [{ company: '德儿电子商务' }, { companyName: '杭州德儿网络科技有限公司' }],
    [{ company: '杭州蜜鹞媒体有限公司' }, { companyName: '杭州蜜鹞新媒体科技有限公司' }],
    [{ company: '米德尔顿学院杭州校区' }, { companyName: '杭州米德尔顿教育科技有限公司' }],
    [{ company: '北京挖金客信息科...' }, { companyName: '北京挖金客信息科技股份有限公司杭州分公司' }],
    [{ company: 'Zilliz' }, { companyName: '上海徐毓智能科技有限公司', title: '「云平台研发工程师」_Zilliz招聘-BOSS直聘' }],
  ];
  for (const [candidate, detail] of cases) {
    assert.equal(companyNamesCompatible(candidate, detail), true, `${candidate.company} / ${detail.companyName}`);
  }
});

test('公司名明显不一致时仍然拒绝', () => {
  assert.equal(
    companyNamesCompatible({ company: '完全不同的公司' }, { companyName: '杭州问顶信息科技有限公司' }),
    false
  );
});
