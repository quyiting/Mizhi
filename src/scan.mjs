import { evaluateCandidate } from './matcher.mjs';
import {
  assertVisibleBrowser,
  connectToPage,
  ensureJobsPage,
} from './browser.mjs';
import {
  buildSearchUrl,
  extractJobCards,
  waitForSearchPage,
} from './pages.mjs';
import {
  appendEvent,
  hasApplication,
  isBlocked,
  loadState,
  saveState,
} from './store.mjs';
import { normalizeCompany, interruptibleSleep, shortText } from './util.mjs';
import { applyRiskToState, checkApplyGate, RiskError } from './safety.mjs';

function activeCompanyStatus(status) {
  return ['new', 'greeting_sent', 'greeting_uncertain', 'applied'].includes(status);
}

export async function scanJobs({
  root,
  config,
  queries = config.scan.queries,
  force = false,
  shouldStop,
  log = (line) => console.log(line),
  now = new Date(),
}) {
  const state = loadState(root, config);
  const stats = {
    queries: 0,
    cards: 0,
    added: 0,
    duplicates: 0,
    rejected: 0,
    blocked: 0,
    empty: 0,
    skippedQueries: 0,
    perQuery: [],
  };
  const gate = checkApplyGate({ config, state, now });
  if (gate.kind === 'cooldown') {
    return { ...stats, gate, skippedByGate: true };
  }
  const port = config.browser.cdpPort;

  await assertVisibleBrowser(port);
  const target = await ensureJobsPage(port, config);
  const client = await connectToPage(target);
  try {
    for (const query of queries) {
      if (shouldStop?.()) break;
      const cleanQuery = String(query ?? '').trim();
      if (!cleanQuery) continue;
      if (!force && state.meta.scannedQueries.includes(cleanQuery)) {
        stats.skippedQueries += 1;
        log(`跳过已扫描关键词「${cleanQuery}」（--force 可重扫）`);
        continue;
      }

      const pageUrl = buildSearchUrl(config, cleanQuery);
      await client.send('Page.navigate', { url: pageUrl });
      const page = await waitForSearchPage(client, { shouldStop });
      if (!page || page.cardCount === 0) {
        stats.empty += 1;
        stats.queries += 1;
        state.meta.scannedQueries = [...new Set([...state.meta.scannedQueries, cleanQuery])];
        state.meta.lastScanAt = now.toISOString();
        saveState(root, state);
        log(`关键词「${cleanQuery}」：没有职位卡片`);
        await interruptibleSleep(2500, shouldStop);
        continue;
      }

      const cards = await extractJobCards(client);
      stats.cards += cards.length;
      const queryStats = {
        query: cleanQuery,
        cards: cards.length,
        added: 0,
        duplicates: 0,
        rejected: 0,
        blocked: 0,
      };

      for (const card of cards) {
        if (shouldStop?.()) break;
        if (!card.jobId || !card.company || !card.title) {
          queryStats.rejected += 1;
          continue;
        }
        const companyKey = normalizeCompany(card.company);
        const sameJob = state.candidates.some(
          (item) => card.jobId && item.jobId === card.jobId
        );
        const sameCompany = state.candidates.some(
          (item) =>
            normalizeCompany(item.company) === companyKey &&
            activeCompanyStatus(item.status)
        );
        if (sameJob) {
          queryStats.duplicates += 1;
          continue;
        }
        if (isBlocked(state, card.company) || hasApplication(state, card)) {
          queryStats.blocked += 1;
          continue;
        }
        if (sameCompany) {
          queryStats.duplicates += 1;
          continue;
        }

        const candidate = {
          ...card,
          city: card.city || config.profile.city,
          source: 'scan',
          sourceQuery: cleanQuery,
          discoveredAt: now.toISOString(),
        };
        const evaluation = evaluateCandidate(candidate, config);
        if (!evaluation.eligible) {
          queryStats.rejected += 1;
          continue;
        }
        state.candidates.push({
          ...candidate,
          score: evaluation.score,
          scoreReasons: evaluation.scoreReasons,
          salaryMaxK: evaluation.salary?.maxK ?? null,
          status: 'new',
        });
        queryStats.added += 1;
      }

      stats.added += queryStats.added;
      stats.duplicates += queryStats.duplicates;
      stats.rejected += queryStats.rejected;
      stats.blocked += queryStats.blocked;
      stats.perQuery.push(queryStats);
      stats.queries += 1;
      state.meta.scannedQueries = [...new Set([...state.meta.scannedQueries, cleanQuery])];
      state.meta.lastScanAt = now.toISOString();
      saveState(root, state);
      appendEvent(
        root,
        'scan',
        {
          query: cleanQuery,
          cards: cards.length,
          added: queryStats.added,
          duplicates: queryStats.duplicates,
          rejected: queryStats.rejected,
          blocked: queryStats.blocked,
        },
        now
      );
      log(
        `关键词「${cleanQuery}」：卡片 ${cards.length}，新增 ${queryStats.added}，重复 ${queryStats.duplicates}，不合规 ${queryStats.rejected}，已屏蔽 ${queryStats.blocked}`
      );
      if (shouldStop?.()) break;
      await interruptibleSleep(2200, shouldStop);
    }
  } catch (error) {
    const risk = error instanceof RiskError
      ? { kind: error.kind, message: error.message, until: error.until }
      : error?.kind
        ? { kind: error.kind, message: error.message, until: error.until }
        : null;
    if (risk) {
      applyRiskToState(state, config, risk, now);
      appendEvent(
        root,
        'risk',
        {
          command: 'scan',
          kind: risk.kind,
          message: shortText(risk.message, 200),
          cooldownUntil: state.cooldown?.until ?? null,
        },
        now
      );
      saveState(root, state);
    }
    throw error;
  } finally {
    client.close();
  }

  saveState(root, state);
  return stats;
}
