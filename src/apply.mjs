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

  if (detail.companyName) {
    const target = normalizeCompany(candidate.company);
    const actual = normalizeCompany(detail.companyName);
    if (target && actual && !target.includes(actual) && !actual.includes(target)) {
      reasons.push(`详情页公司名不一致：${detail.companyName}`);
      return { ok: false, kind: 'mismatch', reasons };
    }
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
