import fs from 'node:fs';
import { getPaths } from './paths.mjs';
import { dateKey } from './time.mjs';
import {
  appendJsonLine,
  atomicWriteJson,
  isProcessAlive,
  normalizeCompany,
  readJsonFile,
} from './util.mjs';

export function createInitialState(config, now = new Date()) {
  return {
    schemaVersion: 1,
    createdAt: now.toISOString(),
    applications: [],
    candidates: [],
    blocklist: [],
    daily: {
      date: dateKey(now, config.timezone),
      applied: 0,
    },
    cooldown: {
      until: null,
      reason: null,
      setAt: null,
    },
    platformLimit: {
      date: null,
      hitAt: null,
      message: null,
    },
    meta: {
      lastScanAt: null,
      lastApplyAt: null,
      legacyImport: null,
      scannedQueries: [],
    },
  };
}

export function loadState(root, config) {
  const paths = getPaths(root);
  if (!fs.existsSync(paths.state)) {
    throw new Error(`找不到 ${paths.state}。请先运行：node bin/mizhi.mjs init`);
  }
  const state = readJsonFile(paths.state);
  state.applications = Array.isArray(state.applications) ? state.applications : [];
  state.candidates = Array.isArray(state.candidates) ? state.candidates : [];
  state.blocklist = Array.isArray(state.blocklist) ? state.blocklist : [];
  state.daily = state.daily ?? { date: dateKey(new Date(), config.timezone), applied: 0 };
  state.cooldown = state.cooldown ?? { until: null, reason: null, setAt: null };
  state.platformLimit = state.platformLimit ?? {
    date: null,
    hitAt: null,
    message: null,
  };
  state.meta = state.meta ?? {
    lastScanAt: null,
    lastApplyAt: null,
    legacyImport: null,
    scannedQueries: [],
  };
  state.meta.scannedQueries = Array.isArray(state.meta.scannedQueries)
    ? state.meta.scannedQueries
    : [];
  return state;
}

export function saveState(root, state) {
  atomicWriteJson(getPaths(root).state, state);
}

export function ensureDaily(state, timezone, now = new Date()) {
  const today = dateKey(now, timezone);
  if (!state.daily || state.daily.date !== today) {
    state.daily = { date: today, applied: 0 };
    return true;
  }
  if (!Number.isInteger(state.daily.applied)) state.daily.applied = 0;
  return false;
}

export function appendEvent(root, type, data = {}, now = new Date()) {
  const event = {
    at: now.toISOString(),
    type,
    ...data,
  };
  appendJsonLine(getPaths(root).events, event);
}

export function countStatuses(state) {
  const counts = {};
  for (const candidate of state.candidates) {
    const key = candidate.status || 'new';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

export function blocklistSet(state) {
  return new Set(state.blocklist.map((item) => normalizeCompany(item)));
}

export function isBlocked(state, company) {
  const target = normalizeCompany(company);
  if (!target) return false;
  return blocklistSet(state).has(target);
}

export function addToBlocklist(state, company) {
  const clean = String(company ?? '').trim();
  if (!clean) return false;
  const existing = blocklistSet(state);
  if (existing.has(normalizeCompany(clean))) return false;
  state.blocklist.push(clean);
  return true;
}

function candidateIdentity(candidate) {
  if (candidate.jobId) return `job:${candidate.jobId}`;
  return `company:${normalizeCompany(candidate.company)}|title:${String(candidate.title ?? '').trim()}`;
}

export function findCandidate(state, candidate) {
  const identity = candidateIdentity(candidate);
  return (
    state.candidates.find((item) => candidateIdentity(item) === identity) ??
    state.candidates.find(
      (item) =>
        normalizeCompany(item.company) === normalizeCompany(candidate.company) &&
        item.title === candidate.title
    )
  );
}

export function hasApplication(state, candidate) {
  if (candidate.jobId && state.applications.some((item) => item.jobId === candidate.jobId)) {
    return true;
  }
  const company = normalizeCompany(candidate.company);
  return Boolean(company) && state.applications.some((item) => normalizeCompany(item.company) === company);
}

export function addApplication(state, candidate, now = new Date(), { countDaily = false, timezone } = {}) {
  if (hasApplication(state, candidate)) return { added: false, application: null };
  if (isBlocked(state, candidate.company)) {
    return { added: false, application: null, blocked: true };
  }
  if (countDaily && timezone) ensureDaily(state, timezone, now);
  const application = {
    company: candidate.company,
    title: candidate.title,
    jobId: candidate.jobId ?? null,
    url: candidate.url ?? null,
    salary: candidate.salary ?? null,
    appliedAt: now.toISOString(),
    source: candidate.source ?? 'manual',
    status: 'sent',
  };
  state.applications.push(application);
  const existing = findCandidate(state, candidate);
  if (existing) {
    existing.status = 'applied';
    existing.appliedAt = application.appliedAt;
  } else {
    state.candidates.push({
      ...candidate,
      status: 'applied',
      appliedAt: application.appliedAt,
    });
  }
  addToBlocklist(state, candidate.company);
  if (countDaily) {
    state.daily.applied = Number(state.daily.applied ?? 0) + 1;
  }
  state.meta = state.meta ?? {};
  state.meta.lastApplyAt = application.appliedAt;
  return { added: true, application };
}

export function markCandidateStatus(state, candidate, status, patch = {}) {
  const existing = findCandidate(state, candidate);
  if (existing) {
    existing.status = status;
    Object.assign(existing, patch);
    return existing;
  }
  const next = { ...candidate, status, ...patch };
  state.candidates.push(next);
  return next;
}

export function queueCandidates(state) {
  const blocked = blocklistSet(state);
  const appliedCompanies = new Set(state.applications.map((item) => normalizeCompany(item.company)));
  return state.candidates
    .filter(
      (candidate) =>
        (candidate.status === 'new' || candidate.status === 'greeting_sent') &&
        !blocked.has(normalizeCompany(candidate.company)) &&
        !appliedCompanies.has(normalizeCompany(candidate.company))
    )
    .sort((a, b) => {
      if (a.status === 'greeting_sent' && b.status !== 'greeting_sent') return -1;
      if (b.status === 'greeting_sent' && a.status !== 'greeting_sent') return 1;
      if ((b.score ?? 0) !== (a.score ?? 0)) return (b.score ?? 0) - (a.score ?? 0);
      const salaryA = a.salaryMaxK ?? a.salary?.maxK ?? 0;
      const salaryB = b.salaryMaxK ?? b.salary?.maxK ?? 0;
      if (salaryB !== salaryA) return salaryB - salaryA;
      return String(a.discoveredAt ?? '').localeCompare(String(b.discoveredAt ?? ''));
    });
}

export function acquireLock(root, owner = 'mizhi') {
  const paths = getPaths(root);
  fs.mkdirSync(paths.dataDir, { recursive: true });
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(paths.lock, 'wx');
      fs.writeFileSync(
        fd,
        `${JSON.stringify({ pid: process.pid, owner, token, startedAt: new Date().toISOString() })}\n`
      );
      fs.closeSync(fd);
      let released = false;
      return {
        path: paths.lock,
        release() {
          if (released) return;
          released = true;
          try {
            const current = readJsonFile(paths.lock);
            if (current.token === token) fs.unlinkSync(paths.lock);
          } catch {
            // Lock was already removed or replaced.
          }
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let lock = null;
      try {
        lock = readJsonFile(paths.lock);
      } catch {
        // A partially written lock is stale.
      }
      if (lock?.pid && isProcessAlive(lock.pid)) {
        throw new Error(
          `已有 mizhi 进程在运行（pid ${lock.pid}，${lock.owner ?? 'unknown'}）。如确认不是，请手动删除 ${paths.lock}`
        );
      }
      try {
        fs.unlinkSync(paths.lock);
      } catch {
        // Another process may have removed it.
      }
    }
  }
  throw new Error('无法获取运行锁，请稍后重试');
}
