import {
  assertVisibleBrowser,
  connectToPage,
  ensureChatPage,
  ensureJobsPage,
} from './browser.mjs';
import {
  chatHasConversation,
  inspectJobDetail,
  sendChatMessage,
  waitForChatPage,
  waitForJobDetailInfo,
} from './pages.mjs';
import { evaluateCandidate, parseCompanySize, parseSalary } from './matcher.mjs';
import {
  addApplication,
  addToBlocklist,
  appendEvent,
  ensureDaily,
  loadState,
  markCandidateStatus,
  queueCandidates,
  saveState,
} from './store.mjs';
import {
  applyRiskToState,
  checkApplyGate,
  detectRisk,
  getTodayApplied,
  RiskError,
  riskToError,
} from './safety.mjs';
import {
  clampNumber,
  interruptibleSleep,
  normalizeCompany,
  randomIntInclusive,
  shortText,
} from './util.mjs';

function skipCandidate(state, candidate, reason, { block = false } = {}) {
  markCandidateStatus(state, candidate, 'skipped', { reason, skippedAt: new Date().toISOString() });
  if (block) addToBlocklist(state, candidate.company);
}

function companySizeText(detail, candidate) {
  const sources = [
    detail?.companySize,
    detail?.companyText,
    candidate.companySize,
    candidate.scale,
  ].filter(Boolean);
  for (const source of sources) {
    if (parseCompanySize(source)) return source;
  }
  return sources[0] || '';
}

const COMPANY_REGION = /(?:杭州|北京|上海|深圳|广州|浙江|江苏|南京|苏州|成都|武汉|西安|天津|重庆|长沙|郑州|厦门|青岛|济南|合肥|福州|东莞|佛山|中山|惠州|宁波|无锡|常州|嘉兴|绍兴|金华|台州|温州|汕头|珠海|海口|贵阳|昆明|南宁|沈阳|大连|哈尔滨|长春|石家庄|太原|兰州|银川|西宁|乌鲁木齐|呼和浩特|拉萨|香港|澳门|台湾)/gu;
const COMPANY_GENERIC = /(?:网络科技|信息技术|信息科技|智能科技|人工智能科技|教育科技|影视传媒|新媒体|电子商务|股份有限公司|有限责任公司|有限公司|分公司|集团|控股|技术|科技|网络|信息|智能|人工|数据|数科|软件|文化|传媒|影视|教育|学院|校区|媒体|电商|商务|实业|发展|投资|管理|咨询|服务|平台|中心|总部|公司)/gu;

function companyCore(value) {
  let core = normalizeCompany(value).replace(/\.{2,}|…/gu, '');
  core = core.replace(COMPANY_REGION, '');
  for (let i = 0; i < 6; i += 1) {
    const next = core.replace(COMPANY_GENERIC, '');
    if (next === core) break;
    core = next;
  }
  return core;
}

function longestCommonSubstring(a, b) {
  let best = 0;
  for (let i = 0; i < a.length; i += 1) {
    for (let j = 0; j < b.length; j += 1) {
      let size = 0;
      while (i + size < a.length && j + size < b.length && a[i + size] === b[j + size]) size += 1;
      if (size > best) best = size;
    }
  }
  return best;
}

export function companyNamesCompatible(candidate, detail) {
  const target = normalizeCompany(candidate.company).replace(/\.{2,}|…/gu, '');
  const actual = normalizeCompany(detail.companyName).replace(/\.{2,}|…/gu, '');
  if (!target || !actual) return true;
  if (target.includes(actual) || actual.includes(target)) return true;

  const context = `${normalizeCompany(detail.title)}|${normalizeCompany(detail.companyText)}`;
  if (context.includes(target)) return true;

  const targetCore = companyCore(candidate.company);
  const actualCore = companyCore(detail.companyName);
  if (targetCore && actualCore) {
    if (targetCore.includes(actualCore) || actualCore.includes(targetCore)) return true;
    if (longestCommonSubstring(targetCore, actualCore) >= 2) return true;
  }
  return Boolean(targetCore && context.includes(targetCore));
}

function validateJobDetail(detail, candidate, config) {
  const reasons = [];
  if (detail.closed) {
    reasons.push('职位已关闭或下线');
    return { ok: false, kind: 'closed', reasons };
  }
  if (!detail.btnText) {
    reasons.push('页面没有立即沟通按钮');
    return { ok: false, kind: 'unavailable', reasons };
  }
  if (!detail.btnText.includes('立即沟通')) {
    if (/继续沟通|已沟通/.test(detail.btnText)) {
      reasons.push('该岗位已在沟通列表中');
      return { ok: false, kind: 'already_chat', reasons };
    }
    reasons.push(`按钮文案不是“立即沟通”：${shortText(detail.btnText, 40)}`);
    return { ok: false, kind: 'unavailable', reasons };
  }

  const salary = parseSalary(detail.salaryText);
  if (!salary) {
    reasons.push('未能确认详情页薪资，按约定不投递');
    return { ok: false, kind: 'salary_unknown', reasons };
  }
  if (salary.maxK < config.profile.minSalaryK) {
    reasons.push(`详情页薪资 ${shortText(detail.salaryText, 40)} 低于 ${config.profile.minSalaryK}K`);
    return { ok: false, kind: 'salary_low', reasons, salary };
  }

  if (detail.companyName && !companyNamesCompatible(candidate, detail)) {
    reasons.push(`详情页公司名不一致：${detail.companyName}`);
    return { ok: false, kind: 'mismatch', reasons };
  }

  const size = parseCompanySize(companySizeText(detail, candidate));
  if (!size) {
    reasons.push('未能确认公司规模，按约定不投递');
    return { ok: false, kind: 'size_unknown', reasons };
  }
  if (size.max > config.profile.maxCompanySize) {
    reasons.push(`公司规模 ${size.raw} 超过 ${config.profile.maxCompanySize} 人`);
    return { ok: false, kind: 'size_too_large', reasons, sizeTooLarge: true };
  }
  return { ok: true, size, salary };
}

async function confirmGreeting(client, candidate) {
  const deadline = Date.now() + 20000;
  let last = null;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 650));
    last = await inspectJobDetail(client);
    const risk = detectRisk({ url: last.url, title: last.title, body: last.bodyStart });
    if (risk) throw riskToError(risk);
    if (
      /已向BOSS发送消息|已向.*发送消息/.test(last.bodyStart) ||
      (last.btnText && last.btnText.includes('继续沟通'))
    ) {
      await client.evaluate(`(() => {
        const el = [...document.querySelectorAll('button,a,span,div')]
          .find((node) => node.children.length === 0 && node.innerText?.trim() === '留在此页');
        if (el) el.click();
        return !!el;
      })()`);
      return last;
    }
  }
  throw new Error(`问候未能确认：${candidate.company}：${last?.bodyStart?.slice(0, 120) ?? '无页面内容'}`);
}

async function sendPhrase({ root, chatClient, candidate, config, state, save }) {
  try {
    await sendChatMessage(chatClient, candidate.company, config.apply.phrase);
  } catch (error) {
    if (error instanceof RiskError) throw error;
    // Candidate is already marked greeting_sent; a later run can safely retry the phrase only.
    throw new Error(`发送常用语失败：${candidate.company}：${error.message}`);
  }
  const added = addApplication(state, candidate, new Date(), {
    countDaily: true,
    timezone: config.timezone,
  });
  if (!added.added) {
    throw new Error(`应用记录写入失败：${candidate.company}（可能已被屏蔽或已投递）`);
  }
  save();
  appendEvent(root, 'application', {
    company: candidate.company,
    jobId: candidate.jobId,
    title: candidate.title,
    url: candidate.url,
  });
  return added.application;
}

async function applyOne({
  root,
  jobClient,
  chatClient,
  candidate,
  config,
  state,
  save,
  log,
}) {
  if (candidate.status === 'greeting_sent') {
    const application = await sendPhrase({ root, chatClient, candidate, config, state, save });
    log({ event: 'applied', company: candidate.company, title: candidate.title, recoveredFrom: 'greeting_sent' });
    return { applied: true, application };
  }

  if (!candidate.url) {
    skipCandidate(state, candidate, '缺少职位链接');
    save();
    log({ event: 'skip', company: candidate.company, reason: '缺少职位链接' });
    return { applied: false, skipped: true };
  }

  await jobClient.send('Page.navigate', { url: candidate.url });
  const detail = await waitForJobDetailInfo(jobClient, { expectedUrl: candidate.url });
  const validation = validateJobDetail(detail, candidate, config);
  if (!validation.ok) {
    skipCandidate(state, candidate, validation.reasons.join('；'), {
      block: validation.kind === 'already_chat' || validation.kind === 'size_too_large',
    });
    save();
    log({
      event: 'skip',
      company: candidate.company,
      title: candidate.title,
      reason: validation.reasons.join('；'),
    });
    return { applied: false, skipped: true };
  }

  // Re-check the job content after seeing the detail page; search cards can be stale.
  const merged = {
    ...candidate,
    companySize: validation.size?.raw ?? candidate.companySize,
    salary: detail.salaryText || candidate.salary,
    btnText: detail.btnText,
  };
  const evaluation = evaluateCandidate(merged, config);
  if (!evaluation.eligible) {
    skipCandidate(state, candidate, `详情页复核未通过：${evaluation.rejectReasons.join('；')}`);
    save();
    log({
      event: 'skip',
      company: candidate.company,
      reason: `详情页复核未通过：${evaluation.rejectReasons.join('；')}`,
    });
    return { applied: false, skipped: true };
  }

  if (await chatHasConversation(chatClient, candidate.company)) {
    skipCandidate(state, candidate, '聊天列表已存在该公司', { block: true });
    save();
    log({ event: 'skip', company: candidate.company, reason: '聊天列表已存在该公司' });
    return { applied: false, skipped: true };
  }

  const greetingAt = new Date().toISOString();
  const clicked = await jobClient.evaluate(`(() => {
    const btn = document.querySelector('.btn-startchat');
    if (!btn || !btn.innerText.includes('立即沟通')) return false;
    btn.click();
    return true;
  })()`);
  if (!clicked) throw new Error(`立即沟通按钮消失：${candidate.company}`);

  try {
    await confirmGreeting(jobClient, candidate);
  } catch (error) {
    if (error instanceof RiskError && error.kind === 'daily_limit') {
      // 平台日上限不是“问候状态不确定”：不要污染候选状态，由上层记录 platformLimit 并停止。
      throw error;
    }
    if (error instanceof RiskError) {
      markCandidateStatus(state, candidate, 'greeting_uncertain', {
        greetingAt,
        reason: `点击问候后遇到风控：${error.message}`,
      });
      save();
    } else {
      markCandidateStatus(state, candidate, 'greeting_uncertain', {
        greetingAt,
        reason: error.message,
      });
      save();
    }
    throw error;
  }

  markCandidateStatus(state, candidate, 'greeting_sent', { greetingAt });
  save();
  appendEvent(root, 'greeting_sent', {
    company: candidate.company,
    jobId: candidate.jobId,
  });
  log({ event: 'greeting_sent', company: candidate.company, title: candidate.title });

  const application = await sendPhrase({ root, chatClient, candidate, config, state, save });
  log({ event: 'applied', company: candidate.company, title: candidate.title });
  return { applied: true, application };
}

export async function applyBatch({
  root,
  config,
  count = config.apply.runMax,
  dryRun = false,
  shouldStop,
  log = (entry) => console.log(typeof entry === 'string' ? entry : JSON.stringify(entry)),
  now = new Date(),
}) {
  const state = loadState(root, config);
  ensureDaily(state, config.timezone, now);
  const gate = checkApplyGate({ config, state, now });
  const remaining = Math.max(0, config.target - state.applications.length);
  const dailyRemaining = Math.max(0, config.apply.dailyMax - getTodayApplied(state, config.timezone, now));
  const requested = clampNumber(count, 1, config.apply.runMax, config.apply.runMax);
  const runLimit = Math.min(requested, config.apply.runMax, remaining, dailyRemaining);
  const queue = queueCandidates(state);

  if (dryRun) {
    return {
      dryRun: true,
      gate,
      remaining,
      dailyRemaining,
      requested,
      runLimit,
      eligibleQueue: queue.length,
      queue: queue.slice(0, Math.max(0, Math.max(runLimit, 1))).map((candidate) => ({
        company: candidate.company,
        title: candidate.title,
        salary: candidate.salary,
        score: candidate.score,
        status: candidate.status,
        url: candidate.url,
      })),
      phrase: config.apply.phrase,
    };
  }

  if (!gate.ok) {
    return { applied: 0, skipped: 0, gate, remaining, dailyRemaining, queue: queue.length };
  }
  if (runLimit <= 0) {
    return {
      applied: 0,
      skipped: 0,
      gate: { ok: false, kind: 'limit', reason: '没有剩余投递额度' },
      remaining,
      dailyRemaining,
      queue: queue.length,
    };
  }

  const port = config.browser.cdpPort;
  await assertVisibleBrowser(port);
  const jobTarget = await ensureJobsPage(port, config);
  const chatTarget = await ensureChatPage(port);
  const jobClient = await connectToPage(jobTarget);
  const chatClient = await connectToPage(chatTarget);
  let applied = 0;
  let skipped = 0;
  let processed = 0;
  let lastApplication = null;
  const save = () => saveState(root, state);

  try {
    await waitForChatPage(chatClient);
    for (const candidate of queue) {
      if (applied >= runLimit) break;
      if (shouldStop?.()) break;
      if (state.applications.length >= config.target) break;
      if (getTodayApplied(state, config.timezone, new Date()) >= config.apply.dailyMax) break;
      if (!candidate || !['new', 'greeting_sent'].includes(candidate.status)) continue;
      processed += 1;
      log({
        event: 'processing',
        index: processed,
        company: candidate.company,
        title: candidate.title,
        status: candidate.status,
      });

      const result = await applyOne({
        root,
        jobClient,
        chatClient,
        candidate,
        config,
        state,
        save,
        log,
      });
      if (result.applied) {
        applied += 1;
        lastApplication = result.application;
        if (applied >= runLimit) break;
        if (state.applications.length >= config.target) break;
        if (getTodayApplied(state, config.timezone, new Date()) >= config.apply.dailyMax) break;
        const delay = randomIntInclusive(
          config.apply.minDelaySec * 1000,
          config.apply.maxDelaySec * 1000
        );
        log({ event: 'wait', ms: delay });
        await interruptibleSleep(delay, shouldStop);
        if (applied % config.apply.longBreakEvery === 0) {
          const longDelay = randomIntInclusive(
            config.apply.longBreakMinSec * 1000,
            config.apply.longBreakMaxSec * 1000
          );
          log({ event: 'long_break', ms: longDelay });
          await interruptibleSleep(longDelay, shouldStop);
        }
      } else if (result.skipped) {
        skipped += 1;
        await interruptibleSleep(2000, shouldStop);
      }
    }
  } catch (error) {
    if (error instanceof RiskError || error?.kind) {
      applyRiskToState(
        state,
        config,
        { kind: error.kind, message: error.message, until: error.until },
        new Date()
      );
      appendEvent(root, 'risk', {
        command: 'apply',
        kind: error.kind,
        message: shortText(error.message, 200),
        cooldownUntil: state.cooldown?.until ?? null,
      });
    }
    save();
    appendEvent(root, 'apply_error', {
      message: shortText(error.message, 300),
      applied,
      processed,
    });
    throw error;
  } finally {
    jobClient.close();
    chatClient.close();
  }

  save();
  appendEvent(root, 'apply_run', {
    applied,
    skipped,
    processed,
    remaining: Math.max(0, config.target - state.applications.length),
  });
  return {
    applied,
    skipped,
    processed,
    remaining: Math.max(0, config.target - state.applications.length),
    lastApplication,
    queueRemaining: queueCandidates(state).length,
  };
}
