import fs from 'node:fs';
import path from 'node:path';
import { getPaths, PROJECT_ROOT } from './paths.mjs';
import { isValidTimeZone } from './time.mjs';

const MIN_SAFE_DELAY_SEC = 30;
const MAX_SAFE_DAILY = 150;
const MAX_SAFE_RUN = 50;

const APPLY_PRESET_FIELDS = [
  'minDelaySec',
  'maxDelaySec',
  'longBreakEvery',
  'longBreakMinSec',
  'longBreakMaxSec',
  'dailyMax',
  'runMax',
];

export const DEFAULT_PRESET = 'balanced';

// 参考社区项目的节奏：ghost-job 默认每天 1 轮、达到平台上限即停；
// boss-agent-cli 实测 15 秒间隔会触发 code37，30 秒以上才通过。
// 这里保留 30 秒硬下限；平台日上限约 150 次，需要显式选择高频档位才会用到。
export const APPLY_PRESETS = Object.freeze({
  conservative: Object.freeze({
    label: '保守',
    description: '刚解封或新账号先用；每天 15 家，单次 10 家。',
    minDelaySec: 60,
    maxDelaySec: 120,
    longBreakEvery: 5,
    longBreakMinSec: 300,
    longBreakMaxSec: 600,
    dailyMax: 15,
    runMax: 10,
  }),
  balanced: Object.freeze({
    label: '日常',
    description: '默认档；每天 50 家，单次 20 家，适合逐步投递。',
    minDelaySec: 45,
    maxDelaySec: 90,
    longBreakEvery: 5,
    longBreakMinSec: 240,
    longBreakMaxSec: 600,
    dailyMax: 50,
    runMax: 20,
  }),
  aggressive: Object.freeze({
    label: '激进',
    description: '风险最高；每天 150 家，单次最多 50 家，仍受 30 秒下限约束。',
    minDelaySec: 30,
    maxDelaySec: 60,
    longBreakEvery: 5,
    longBreakMinSec: 120,
    longBreakMaxSec: 300,
    dailyMax: 150,
    runMax: 50,
  }),
  turbo: Object.freeze({
    label: '极速',
    description: '保底仍是 30 秒；间隔 30–40 秒，每 10 家长休 1–2 分钟，适合确认链路稳定后加速。',
    minDelaySec: 30,
    maxDelaySec: 40,
    longBreakEvery: 10,
    longBreakMinSec: 60,
    longBreakMaxSec: 120,
    dailyMax: 150,
    runMax: 50,
  }),
});

const PRESET_ALIASES = {
  保守: 'conservative',
  日常: 'balanced',
  激进: 'aggressive',
  极速: 'turbo',
  slow: 'conservative',
  daily: 'balanced',
  fast: 'aggressive',
  sprint: 'turbo',
};

export function resolvePresetName(name = DEFAULT_PRESET) {
  const raw = String(name ?? '').trim();
  const lower = raw.toLowerCase();
  if (Object.hasOwn(APPLY_PRESETS, lower)) return lower;
  return PRESET_ALIASES[raw] ?? PRESET_ALIASES[lower] ?? null;
}

export function getApplyPreset(name = DEFAULT_PRESET) {
  const key = resolvePresetName(name);
  if (!key) {
    throw new Error(
      `未知投递节奏档位：${name}。可选：${Object.keys(APPLY_PRESETS).join('、')}（也可用 保守/日常/激进/极速）`
    );
  }
  return { key, ...APPLY_PRESETS[key] };
}

export function presetApplyFields(name = DEFAULT_PRESET) {
  const preset = getApplyPreset(name);
  return Object.fromEntries(APPLY_PRESET_FIELDS.map((field) => [field, preset[field]]));
}

export function detectLegacyProfileDir(root = PROJECT_ROOT) {
  const legacy = path.resolve(root, '..', '.chrome-boss-profile');
  if (fs.existsSync(legacy)) {
    return path.relative(root, legacy) || '.';
  }
  return '.chrome-profile';
}

export function createDefaultConfig({
  root = PROJECT_ROOT,
  profileDir = detectLegacyProfileDir(root),
  preset = DEFAULT_PRESET,
} = {}) {
  const applyPreset = presetApplyFields(preset);
  return {
    schemaVersion: 1,
    target: 100,
    timezone: 'Asia/Shanghai',
    profile: {
      name: '求职者',
      summary:
        'Java 后端开发；熟悉 Java/Spring/MySQL/Redis/Go，有 AI Agent 与开源项目实践。',
      city: '杭州',
      cityCode: '101210100',
      targetKeywords: [
        'java',
        '后端',
        '服务端',
        '全栈',
        'agent',
        '智能体',
        'ai应用',
        'ai全栈',
        'ai开发',
      ],
      excludeKeywords: [
        '高级',
        '资深',
        '专家',
        '架构',
        '经理',
        '总监',
        '主管',
        '组长',
        '实习',
        '校招',
        '应届',
        '兼职',
        '外包',
        '驻场',
        '运维',
        '测试',
        '前端',
        '算法',
        '产品',
        '销售',
        '实施',
        '技术支持',
        '解决方案工程师',
        '项目经理',
      ],
      otherLanguageKeywords: [
        'python',
        'c\\+\\+',
        'c#',
        'php',
        'javascript',
        '\\bjs\\b',
        'node',
        'node\\.js',
        'golang',
        'go语言',
      ],
      allowedExperiences: ['经验不限', '1年以内', '1-3年'],
      excludedDegrees: ['博士'],
      skills: [
        'java',
        'spring',
        'spring boot',
        'mybatis',
        'mysql',
        'redis',
        'go',
        'golang',
        'elasticsearch',
        'trino',
        'mcp',
        'agent',
      ],
      minSalaryK: 13,
      maxCompanySize: 1000,
    },
    apply: {
      ...applyPreset,
      workStartHour: 9,
      workEndHour: 21,
      riskCooldownHours: 24,
      phrase: '您好，我对这个岗位很感兴趣，期待与您进一步沟通。',
    },
    browser: {
      cdpPort: 9222,
      chromePath: '',
      profileDir,
      startUrl: 'https://www.zhipin.com/web/geek/jobs',
    },
    scan: {
      queries: ['Java', 'Java 后端', '后端开发', 'Go 后端', '全栈开发', 'AI 应用开发', 'Agent 开发'],
    },
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergeDefaults(base, override) {
  if (!isPlainObject(base) || !isPlainObject(override)) {
    return override === undefined ? base : override;
  }
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    result[key] =
      isPlainObject(base[key]) && isPlainObject(value) ? mergeDefaults(base[key], value) : value;
  }
  return result;
}

function isInteger(value) {
  return Number.isInteger(value);
}

export function validateConfig(config) {
  const errors = [];
  const p = config?.profile ?? {};
  const a = config?.apply ?? {};
  const b = config?.browser ?? {};

  if (!isInteger(config?.target) || config.target < 1) errors.push('target 必须是正整数');
  if (!isValidTimeZone(config?.timezone)) errors.push('timezone 必须是有效的 IANA 时区');
  if (!Array.isArray(p.targetKeywords) || p.targetKeywords.length === 0) {
    errors.push('profile.targetKeywords 不能为空');
  }
  if (!isInteger(p.minSalaryK) || p.minSalaryK < 0) errors.push('profile.minSalaryK 必须是非负整数');
  if (!isInteger(p.maxCompanySize) || p.maxCompanySize < 1) {
    errors.push('profile.maxCompanySize 必须是正整数');
  }
  if (!Array.isArray(p.allowedExperiences) || p.allowedExperiences.length === 0) {
    errors.push('profile.allowedExperiences 不能为空');
  }
  if (
    !Array.isArray(config?.scan?.queries) ||
    config.scan.queries.length === 0 ||
    config.scan.queries.some((query) => typeof query !== 'string' || !query.trim())
  ) {
    errors.push('scan.queries 必须是非空字符串数组');
  }

  if (!isInteger(a.minDelaySec) || a.minDelaySec < MIN_SAFE_DELAY_SEC) {
    errors.push(`apply.minDelaySec 不得低于 ${MIN_SAFE_DELAY_SEC} 秒`);
  }
  if (!isInteger(a.maxDelaySec) || a.maxDelaySec < a.minDelaySec) {
    errors.push('apply.maxDelaySec 必须是不小于 minDelaySec 的整数');
  }
  if (!isInteger(a.longBreakEvery) || a.longBreakEvery < 1) {
    errors.push('apply.longBreakEvery 必须是正整数');
  }
  if (!isInteger(a.longBreakMinSec) || a.longBreakMinSec < 0) {
    errors.push('apply.longBreakMinSec 必须是非负整数');
  }
  if (!isInteger(a.longBreakMaxSec) || a.longBreakMaxSec < a.longBreakMinSec) {
    errors.push('apply.longBreakMaxSec 必须是不小于 longBreakMinSec 的整数');
  }
  if (!isInteger(a.dailyMax) || a.dailyMax < 1 || a.dailyMax > MAX_SAFE_DAILY) {
    errors.push(`apply.dailyMax 必须在 1–${MAX_SAFE_DAILY} 之间`);
  }
  if (!isInteger(a.runMax) || a.runMax < 1 || a.runMax > MAX_SAFE_RUN) {
    errors.push(`apply.runMax 必须在 1–${MAX_SAFE_RUN} 之间`);
  }
  if (!isInteger(a.workStartHour) || !isInteger(a.workEndHour)) {
    errors.push('apply.workStartHour/workEndHour 必须是整数');
  } else if (a.workStartHour < 0 || a.workEndHour > 24 || a.workStartHour >= a.workEndHour) {
    errors.push('apply 作息窗口必须满足 0 <= workStartHour < workEndHour <= 24');
  }
  if (!isInteger(a.riskCooldownHours) || a.riskCooldownHours < 1) {
    errors.push('apply.riskCooldownHours 必须是正整数');
  }
  if (typeof a.phrase !== 'string' || !a.phrase.trim()) {
    errors.push('apply.phrase 不能为空');
  }
  if (!b.profileDir || typeof b.profileDir !== 'string') {
    errors.push('browser.profileDir 不能为空');
  }
  if (!isInteger(b.cdpPort) || b.cdpPort < 1 || b.cdpPort > 65535) {
    errors.push('browser.cdpPort 必须在 1–65535 之间');
  }
  if (errors.length > 0) {
    throw new Error(`配置校验失败：\n- ${errors.join('\n- ')}`);
  }
}

export function loadConfig(root = PROJECT_ROOT) {
  const paths = getPaths(root);
  if (!fs.existsSync(paths.config)) {
    throw new Error(`找不到 ${paths.config}。请先运行：node bin/mizhi.mjs init`);
  }
  const raw = JSON.parse(fs.readFileSync(paths.config, 'utf8'));
  const merged = mergeDefaults(createDefaultConfig({ root }), raw);
  validateConfig(merged);
  return merged;
}

export function writeDefaultConfig(root = PROJECT_ROOT, { profileDir, preset = DEFAULT_PRESET } = {}) {
  const paths = getPaths(root);
  if (fs.existsSync(paths.config)) {
    return { created: false, configFile: paths.config };
  }
  const config = createDefaultConfig({ root, profileDir, preset });
  validateConfig(config);
  fs.mkdirSync(path.dirname(paths.config), { recursive: true });
  fs.writeFileSync(paths.config, `${JSON.stringify(config, null, 2)}\n`);
  return { created: true, configFile: paths.config };
}

export function saveConfig(root, config) {
  validateConfig(config);
  const paths = getPaths(root);
  fs.mkdirSync(path.dirname(paths.config), { recursive: true });
  fs.writeFileSync(paths.config, `${JSON.stringify(config, null, 2)}\n`);
  try {
    fs.chmodSync(paths.config, 0o600);
  } catch {
    // Best effort on platforms without POSIX permission bits.
  }
  return paths.config;
}

export function resolveProfileDir(config, root = PROJECT_ROOT) {
  return path.resolve(root, config.browser.profileDir);
}

export { mergeDefaults };
