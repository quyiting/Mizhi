import fs from 'node:fs';
import path from 'node:path';
import { getPaths } from './paths.mjs';
import { evaluateCandidate } from './matcher.mjs';
import {
  addApplication,
  addToBlocklist,
  countStatuses,
  createInitialState,
  hasApplication,
  loadState,
  saveState,
} from './store.mjs';
import { atomicWriteJson, readJsonFile } from './util.mjs';

function readOptionalJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return readJsonFile(file);
}

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

function isoOrFallback(value, fallback) {
  if (!value) return fallback;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

function mapLegacyCandidate(job, config, generatedAt) {
  const candidate = {
    company: String(firstDefined(job.company, job.brandName, '')).trim(),
    title: String(firstDefined(job.title, job.job, job.jobName, '')).trim(),
    salary: firstDefined(job.salary, job.salaryDesc, ''),
    experience: firstDefined(job.experience, ''),
    degree: firstDefined(job.degree, ''),
    area: firstDefined(job.area, job.businessZone, ''),
    city: firstDefined(job.city, ''),
    jobId: firstDefined(job.jobId, job.encryptJobId, ''),
    url: firstDefined(job.url, ''),
    bossName: firstDefined(job.bossName, ''),
    bossTitle: firstDefined(job.bossTitle, ''),
    companySize: firstDefined(job.companySize, job.scale, job.brandScaleName, ''),
    industry: firstDefined(job.industry, ''),
    stage: firstDefined(job.stage, ''),
    skills: Array.isArray(job.skills) ? job.skills : [],
    labels: Array.isArray(job.labels) ? job.labels : [],
    encryptBrandId: firstDefined(job.encryptBrandId, ''),
    source: firstDefined(job.source, 'legacy_import'),
    sourceQuery: firstDefined(job.sourceQuery, ''),
    discoveredAt: firstDefined(job.discoveredAt, generatedAt, new Date().toISOString()),
    legacyStatus: firstDefined(job.status, ''),
  };
  const evaluation = evaluateCandidate(candidate, config);
  return {
    candidate: {
      ...candidate,
      score: evaluation.score,
      salaryMaxK: evaluation.salary?.maxK ?? null,
    },
    evaluation,
  };
}

export function migrateLegacy({
  root,
  config,
  legacyDir = path.resolve(root, '..'),
  now = new Date(),
}) {
  const paths = getPaths(root);
  const candidatePath = path.join(legacyDir, 'boss-candidates.json');
  const appliedPath = path.join(legacyDir, 'boss-applied.json');
  const blocklistPath = path.join(legacyDir, 'boss-blocklist.json');
  const candidatesFile = readOptionalJson(candidatePath, null);
  const appliedFile = readOptionalJson(appliedPath, null);
  const blocklistFile = readOptionalJson(blocklistPath, null);

  const stateExists = fs.existsSync(paths.state);
  const state = stateExists ? loadState(root, config) : createInitialState(config, now);
  const result = {
    stateExisted: stateExists,
    legacyDir,
    candidatesAdded: 0,
    candidatesAlreadyExisted: 0,
    candidatesSkippedByRules: 0,
    applicationsAdded: 0,
    applicationsAlreadyExisted: 0,
    blocklistAdded: 0,
    warnings: [],
    statusesBefore: countStatuses(state),
  };

  const legacyJobs = asArray(candidatesFile?.jobs ?? candidatesFile?.candidates);
  const generatedAt = candidatesFile?.generatedAt ?? now.toISOString();
  const migrated = [];
  const candidateByIdentity = new Map();
  for (const job of legacyJobs) {
    if (!job || !job.company) continue;
    const mapped = mapLegacyCandidate(job, config, generatedAt);
    const legacyStatus = mapped.candidate.legacyStatus;
    let status;
    let reason;
    if (legacyStatus === 'applied') {
      status = 'applied';
    } else if (legacyStatus === 'skip') {
      status = 'skipped';
      reason = job.reason ?? '旧流程跳过';
    } else if (mapped.evaluation.eligible) {
      status = 'new';
    } else {
      status = 'skipped';
      reason = mapped.evaluation.rejectReasons.join('；');
      result.candidatesSkippedByRules += 1;
    }

    const existing = state.candidates.find(
      (item) =>
        (item.jobId && mapped.candidate.jobId && item.jobId === mapped.candidate.jobId) ||
        (item.company === mapped.candidate.company && item.title === mapped.candidate.title)
    );
    if (existing) {
      result.candidatesAlreadyExisted += 1;
      migrated.push({ candidate: existing, legacyStatus });
      const identity = existing.jobId || `${existing.company}|${existing.title}`;
      candidateByIdentity.set(identity, existing);
      continue;
    }

    const next = {
      ...mapped.candidate,
      status,
      ...(reason ? { reason } : {}),
      ...(legacyStatus === 'applied' && job.appliedAt ? { appliedAt: isoOrFallback(job.appliedAt, now.toISOString()) } : {}),
      ...(legacyStatus === 'applied' && job.phraseAt ? { phraseAt: job.phraseAt } : {}),
    };
    state.candidates.push(next);
    result.candidatesAdded += 1;
    migrated.push({ candidate: next, legacyStatus });
    const identity = next.jobId || `${next.company}|${next.title}`;
    candidateByIdentity.set(identity, next);
  }

  const legacyApplications = asArray(appliedFile?.applications);
  for (const app of legacyApplications) {
    if (!app || !app.company) continue;
    const matchingCandidate =
      (app.jobId && candidateByIdentity.get(app.jobId)) ||
      state.candidates.find(
        (item) => item.company === app.company && (!app.jobId || item.jobId === app.jobId)
      ) ||
      state.candidates.find((item) => item.company === app.company);
    const candidate = {
      ...(matchingCandidate ?? {}),
      company: app.company,
      title: firstDefined(app.title, app.job, matchingCandidate?.title, ''),
      jobId: firstDefined(app.jobId, matchingCandidate?.jobId, null),
      url: firstDefined(app.url, matchingCandidate?.url, null),
      salary: firstDefined(app.salary, matchingCandidate?.salary, null),
      source: firstDefined(matchingCandidate?.source, 'legacy_import'),
    };
    if (hasApplication(state, candidate)) {
      result.applicationsAlreadyExisted += 1;
      continue;
    }
    if (!matchingCandidate) {
      result.warnings.push(`旧投递记录找不到候选岗位：${app.company}`);
    }
    const appliedAt = isoOrFallback(
      firstDefined(app.greetingAt, app.appliedAt, app.date, now.toISOString()),
      now.toISOString()
    );
    const added = addApplication(state, candidate, new Date(appliedAt), { countDaily: false });
    if (added.added) {
      result.applicationsAdded += 1;
      state.applications.at(-1).status = firstDefined(app.status, 'sent');
      state.applications.at(-1).source = 'legacy_import';
    } else {
      result.applicationsAlreadyExisted += 1;
    }
  }

  // Backfill applications for legacy candidates marked applied but absent from boss-applied.json.
  for (const candidate of state.candidates) {
    if (candidate.legacyStatus !== 'applied') continue;
    if (hasApplication(state, candidate)) continue;
    const appliedAt = isoOrFallback(candidate.appliedAt, now.toISOString());
    const added = addApplication(state, candidate, new Date(appliedAt), { countDaily: false });
    if (added.added) {
      result.applicationsAdded += 1;
      state.applications.at(-1).source = 'legacy_import';
      state.applications.at(-1).status = 'sent';
    }
  }

  const legacyBlocklist = Array.isArray(blocklistFile)
    ? blocklistFile
    : asArray(blocklistFile?.companies ?? blocklistFile?.blocklist);
  for (const company of legacyBlocklist) {
    if (addToBlocklist(state, company)) result.blocklistAdded += 1;
  }

  state.meta = state.meta ?? {};
  state.meta.lastScanAt = firstDefined(candidatesFile?.lastScanAt, state.meta.lastScanAt, null);
  state.meta.legacyImport = {
    at: now.toISOString(),
    legacyDir,
    counts: {
      legacyCandidates: legacyJobs.length,
      legacyApplications: legacyApplications.length,
      legacyBlocklist: legacyBlocklist.length,
    },
    added: {
      candidates: result.candidatesAdded,
      applications: result.applicationsAdded,
      blocklist: result.blocklistAdded,
    },
  };
  result.statusesAfter = countStatuses(state);
  result.legacyCompleted = appliedFile?.completed ?? null;
  state.migratedFrom = legacyDir;
  atomicWriteJson(paths.state, state);
  return result;
}
