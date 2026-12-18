import { addHours, dateKey, formatDateTime, hourOfDay, parseDateTime } from './time.mjs';
import { shortText } from './util.mjs';

export class RiskError extends Error {
  constructor(kind, message, { until = null, evidence = {} } = {}) {
    super(message);
    this.name = 'RiskError';
    this.kind = kind;
    this.until = until;
    this.evidence = evidence;
  }
}

export function extractBanUntil(text) {
  const source = String(text ?? '');
  const patterns = [
    /(?:将于|恢复(?:正常)?(?:时间)?[:：]?|解封(?:时间)?[:：]?|预计)\s*(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})日?\s*(\d{1,2})[:：](\d{2})/,
    /(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})日?\s*(\d{1,2})[:：](\d{2})[^\n]{0,30}恢复正常/,
  ];
  for (const pattern of patterns) {
    const match = source.match(pattern);
    if (!match) continue;
    const [, y, mo, d, h, mi] = match;
    const parsed = parseDateTime(
      `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')} ${String(h).padStart(
        2,
        '0'
      )}:${mi}`
    );
    if (parsed) return parsed;
  }
  return null;
}

export function detectRisk({ url = '', title = '', body = '' } = {}) {
  const text = `${title}\n${body}`;
  const prefix = body.slice(0, 2200);
  const snippet = shortText(text, 260);
  const meta = {
    evidence: {
      url,
      title,
      snippet,
    },
  };

  if (
    /访问受限|暂时被禁止访问|存在异常行为|行为异常|多次违规访问|违规访问|被限制访问|账号异常|暂停访问|禁止访问/.test(
      `${title}\n${prefix}`
    )
  ) {
    return {
      kind: 'restricted',
      message: '检测到 BOSS 账号/IP 访问受限',
      until: extractBanUntil(text),
      ...meta,
    };
  }

  if (
    /\/web\/user\b|\/web\/login|login\.zhipin/i.test(url) ||
    /扫码登录|请先登录|登录后查看|登录\s*\/\s*注册|登录\/注册|手机号登录|验证码登录/.test(
      prefix
    ) ||
    (prefix.slice(0, 400).includes('登录') &&
      !/退出|我的|消息|简历|沟通过/.test(prefix))
  ) {
    return {
      kind: 'login',
      message: 'BOSS 登录状态已失效或尚未登录',
      until: null,
      ...meta,
    };
  }

  if (
    /安全验证|请完成安全验证|滑动验证|拖动滑块|滑块验证|人机验证|验证码|verify\.html|安全检查/.test(
      `${title}\n${prefix.slice(0, 1500)}`
    )
  ) {
    return {
      kind: 'security',
      message: '检测到 BOSS 安全验证/验证码',
      until: null,
      ...meta,
    };
  }

  if (/您已达到沟通上限|今天已与\s*\d+\s*位BOSS沟通|今日已与\s*\d+\s*位BOSS沟通/.test(prefix)) {
    return {
      kind: 'daily_limit',
      message: 'BOSS 提示今日沟通/招呼已达上限',
      until: null,
      ...meta,
    };
  }

  if (/操作过于频繁|操作频繁|请求过于频繁|访问过于频繁|当前人数较多|系统繁忙/.test(prefix)) {
    return {
      kind: 'rate',
      message: '检测到 BOSS 操作频繁限制',
      until: null,
      ...meta,
    };
  }

  if (
    /ERR_INTERNET_DISCONNECTED|ERR_CONNECTION_|ERR_NAME_NOT_RESOLVED|ERR_PROXY|chrome-error:\/\//.test(
      `${url}\n${title}\n${prefix}`
    ) ||
    /无法访问此网站|没有 Internet|检查互联网连接|无法连接/.test(prefix)
  ) {
    return {
      kind: 'network',
      message: '浏览器当前无法连接 BOSS（网络错误）',
      until: null,
      ...meta,
    };
  }

  return null;
}

export function riskToError(risk) {
  if (!risk) return null;
  return new RiskError(risk.kind, risk.message, { until: risk.until, evidence: risk.evidence });
}

export function getTodayApplied(state, timezone, now = new Date()) {
  return state.daily?.date === dateKey(now, timezone) ? Number(state.daily.applied ?? 0) : 0;
}

export function applyRiskToState(state, config, risk, now = new Date()) {
  if (!risk) return null;
  if (risk.kind === 'daily_limit') {
    state.platformLimit = {
      date: dateKey(now, config.timezone),
      hitAt: now.toISOString(),
      message: risk.message,
    };
    return state.platformLimit;
  }
  if (!['restricted', 'security', 'rate'].includes(risk.kind)) return null;
  const until = risk.until ?? addHours(now, config.apply.riskCooldownHours);
  state.cooldown = {
    until: until.toISOString(),
    reason: `${risk.message}${risk.until ? '' : `（自动冷却 ${config.apply.riskCooldownHours} 小时）`}`,
    setAt: now.toISOString(),
  };
  return state.cooldown;
}

export function checkApplyGate({ config, state, now = new Date() }) {
  const timezone = config.timezone;
  const remaining = config.target - state.applications.length;
  if (remaining <= 0) {
    return { ok: false, kind: 'target', reason: `已完成目标 ${config.target} 家` };
  }

  if (state.cooldown?.until) {
    const until = new Date(state.cooldown.until);
    if (!Number.isNaN(until.getTime()) && until > now) {
      return {
        ok: false,
        kind: 'cooldown',
        reason: `冷却中，至 ${formatDateTime(until, timezone)}：${state.cooldown.reason ?? ''}`.trim(),
        until,
      };
    }
  }

  if (state.platformLimit?.date === dateKey(now, timezone)) {
    return {
      ok: false,
      kind: 'platform_limit',
      reason: `${state.platformLimit.message ?? 'BOSS 提示今日沟通已达上限'}，明天继续`,
    };
  }

  const todayApplied = getTodayApplied(state, timezone, now);
  if (todayApplied >= config.apply.dailyMax) {
    return {
      ok: false,
      kind: 'daily',
      reason: `今日已投 ${todayApplied}/${config.apply.dailyMax} 家，明天继续`,
    };
  }

  const hour = hourOfDay(now, timezone);
  if (hour < config.apply.workStartHour || hour >= config.apply.workEndHour) {
    return {
      ok: false,
      kind: 'hours',
      reason: `当前不在可投递时段（${config.apply.workStartHour}:00–${config.apply.workEndHour}:00）`,
    };
  }

  return { ok: true, remaining, todayApplied };
}
