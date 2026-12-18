import { normalizeCompany } from './util.mjs';

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function containsKeyword(text, keyword) {
  const source = String(text ?? '').toLowerCase();
  const word = String(keyword ?? '').toLowerCase().trim();
  if (!word) return false;
  if (/^[a-z0-9+#. -]+$/i.test(word)) {
    const pattern = new RegExp(
      `(?:^|[^a-z0-9])${escapeRegExp(word)}(?![a-z0-9])`,
      'i'
    );
    return pattern.test(source);
  }
  return source.includes(word);
}

function matchesConfiguredPattern(text, pattern) {
  try {
    return new RegExp(pattern, 'i').test(text);
  } catch {
    return String(text).toLowerCase().includes(String(pattern).toLowerCase());
  }
}

export function parseSalary(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  if (/元\s*\/\s*(?:天|时|小时)|日结|小时工/.test(raw)) return null;

  const annualHint = /年薪|年包|年/.test(raw);
  const monthlyHint = /月薪|月/.test(raw);
  const match = raw.match(
    /(\d+(?:\.\d+)?)\s*(?:-|~|至|—)\s*(\d+(?:\.\d+)?)\s*([kKwW万千元])/i
  );
  const single = raw.match(/(\d+(?:\.\d+)?)\s*([kKwW万千元])/i);
  if (!match && !single) return null;

  let min = Number(match?.[1] ?? single?.[1]);
  let max = Number(match?.[2] ?? single?.[1]);
  const unit = (match?.[3] ?? single?.[2]).toLowerCase();
  if (!Number.isFinite(min) || !Number.isFinite(max)) return null;
  if (min > max) [min, max] = [max, min];

  let monthlyMin = min;
  let monthlyMax = max;
  let kind = 'monthly';
  if (unit === 'w' || unit === '万') {
    kind = 'annual';
    monthlyMin = min / 12;
    monthlyMax = max / 12;
  } else if (unit === 'k' || unit === '千') {
    kind = annualHint && !monthlyHint ? 'annual' : 'monthly';
    if (kind === 'annual') {
      monthlyMin = min / 12;
      monthlyMax = max / 12;
    }
  } else if (unit === '元') {
    kind = annualHint ? 'annual' : 'monthly';
    if (kind === 'annual') {
      monthlyMin = min / 12000;
      monthlyMax = max / 12000;
    } else {
      monthlyMin = min / 1000;
      monthlyMax = max / 1000;
    }
  }

  return { minK: monthlyMin, maxK: monthlyMax, kind, raw };
}

export function parseCompanySize(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const range = raw.match(/(\d+)\s*[-~至]\s*(\d+)\s*人/);
  if (range) {
    return { min: Number(range[1]), max: Number(range[2]), raw };
  }
  const above = raw.match(/(\d+)\s*人以上/);
  if (above) return { min: Number(above[1]), max: Infinity, raw };
  const below = raw.match(/(\d+)\s*人以下/);
  if (below) return { min: 0, max: Number(below[1]), raw };
  return null;
}

function candidateSalaryText(candidate) {
  return String(candidate.salary ?? candidate.salaryDesc ?? '').trim();
}

function candidateSkills(candidate) {
  if (Array.isArray(candidate.skills)) return candidate.skills.map(String);
  if (typeof candidate.skills === 'string') {
    return candidate.skills
      .split(/[|,，、\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

export function evaluateCandidate(candidate, config) {
  const profile = config.profile;
  const title = String(candidate.title ?? candidate.jobName ?? candidate.job ?? '').trim();
  const skills = candidateSkills(candidate);
  const salaryText = candidateSalaryText(candidate);
  const labels = Array.isArray(candidate.labels) ? candidate.labels.join(' ') : '';
  const experience = String(candidate.experience ?? '').trim();
  const degree = String(candidate.degree ?? '').trim();
  const city = String(candidate.city ?? '').trim();
  const company = String(candidate.company ?? '').trim();
  const rejectReasons = [];
  const scoreReasons = [];

  if (!title) rejectReasons.push('缺少职位名称');
  if (!company) rejectReasons.push('缺少公司名称');

  const titleLower = title.toLowerCase();
  const allText = `${title} ${skills.join(' ')} ${labels}`.toLowerCase();

  for (const word of profile.excludeKeywords ?? []) {
    if (containsKeyword(`${title} ${labels}`, word)) {
      rejectReasons.push(`标题/标签命中排除词「${word}」`);
      break;
    }
  }
  if (/\d{2,4}\s*届/.test(title) || /\d{2,4}\s*届/.test(labelTextOf(candidate))) {
    rejectReasons.push('看起来是校招/届别岗位');
  }

  const targetHit = (profile.targetKeywords ?? []).filter((keyword) =>
    containsKeyword(allText, keyword)
  );
  if (targetHit.length === 0) {
    rejectReasons.push('职位/技能未命中目标关键词');
  }

  const otherLanguages = (profile.otherLanguageKeywords ?? []).filter((pattern) =>
    matchesConfiguredPattern(allText, pattern)
  );
  const hasJava = containsKeyword(allText, 'java');
  if (otherLanguages.length > 0 && !hasJava) {
    rejectReasons.push(`命中其他语言（${otherLanguages.join('、')}）且未看到 Java`);
  }

  if (experience) {
    const allowed = profile.allowedExperiences ?? [];
    if (!allowed.some((item) => experience.includes(item))) {
      rejectReasons.push(`经验要求不符：${experience}`);
    }
  }

  for (const degreeWord of profile.excludedDegrees ?? []) {
    if (degree.includes(degreeWord)) {
      rejectReasons.push(`学历要求排除：${degree}`);
      break;
    }
  }

  let salary = null;
  if (salaryText) {
    salary = parseSalary(salaryText);
    if (salary) {
      if (salary.maxK < profile.minSalaryK) {
        rejectReasons.push(`薪资上限低于 ${profile.minSalaryK}K：${salaryText}`);
      }
    } else if (/元\s*\/\s*(?:天|时|小时)|日结|小时工/.test(salaryText)) {
      rejectReasons.push(`不是月薪岗位：${salaryText}`);
    }
  }

  const companySize = parseCompanySize(
    candidate.companySize ?? candidate.scale ?? candidate.brandScaleName ?? ''
  );
  if (companySize && companySize.max > profile.maxCompanySize) {
    rejectReasons.push(`公司规模超过 ${profile.maxCompanySize} 人`);
  }

  if (city && profile.city) {
    const normalizedCity = city.replace(/市$/u, '');
    const targetCity = String(profile.city).replace(/市$/u, '');
    if (!normalizedCity.includes(targetCity)) {
      rejectReasons.push(`城市不符：${city}`);
    }
  }

  let score = 30;
  const addScore = (points, reason) => {
    score += points;
    scoreReasons.push(`${reason} +${points}`);
  };
  if (containsKeyword(titleLower, 'java')) addScore(20, '标题含 Java');
  if (containsKeyword(titleLower, '后端') || containsKeyword(titleLower, '服务端')) {
    addScore(10, '后端岗位');
  }
  if (
    containsKeyword(titleLower, 'agent') ||
    containsKeyword(titleLower, '智能体') ||
    containsKeyword(titleLower, 'ai')
  ) {
    addScore(6, 'AI/Agent 方向');
  }
  if (containsKeyword(titleLower, '全栈')) addScore(5, '全栈岗位');
  if (targetHit.length > 0) {
    addScore(Math.min(12, targetHit.length * 4), `命中关键词（${targetHit.slice(0, 3).join('、')}）`);
  }
  const skillHits = (profile.skills ?? []).filter((skill) =>
    containsKeyword(allText, skill)
  );
  if (skillHits.length > 0) {
    addScore(Math.min(12, skillHits.length * 2), `技能命中（${skillHits.slice(0, 3).join('、')}）`);
  }
  if (salary) {
    if (salary.maxK >= 15) addScore(8, '薪资上限 ≥15K');
    else if (salary.maxK >= 12) addScore(5, '薪资上限 ≥12K');
    else addScore(2, '有薪资信息');
  }
  if (experience.includes('1-3年')) addScore(3, '1-3 年经验');
  else if (experience.includes('1年以内') || experience.includes('经验不限')) {
    addScore(1, experience);
  }

  score = Math.max(0, Math.min(100, Math.round(score)));

  return {
    eligible: rejectReasons.length === 0,
    rejectReasons,
    score,
    scoreReasons,
    salary,
    salaryText,
    companySize,
    title,
    company,
    normalizedCompany: normalizeCompany(company),
  };
}

function labelTextOf(candidate) {
  return Array.isArray(candidate.labels) ? candidate.labels.join(' ') : String(candidate.labels ?? '');
}
