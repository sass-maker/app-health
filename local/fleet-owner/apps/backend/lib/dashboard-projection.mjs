import { resolveFleetWorkspace } from '../../../scripts/fleet-root.mjs';
import { PERFORMANCE_TARGET } from './dashboard-backend/performance-policy.mjs';
import { psiArtifactContexts } from './dashboard-backend/psi-artifact-context.mjs';
import { observationFreshness, CLOCK_TOLERANCE_MS, selectDomainRatingSamples } from './dashboard-backend/measurement-contract.mjs';
import { EVIDENCE_POLICIES } from './dashboard-backend/evidence-freshness.mjs';
import { coverageTargets, readIndexCoverage, summarizeIndexCoverage } from './search-index-coverage.mjs';
import { indexFollowupSummary } from './search-index-followups.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { validateRootBrandContract } from './root-brand-contract.mjs';
import { activeObservatoryQueries, mergeRootSearchQueriesIntoObservatory, validateRootSearchQueryContract } from './root-search-query-contract.mjs';
import { defaultVisibilityOutcomePath, readVisibilityOutcomes } from './visibility-outcome-store.mjs';
import { searchConsoleProjects, searchConsoleTarget, searchObservationDomain, searchObservationSurface, visibilityProjects } from './visibility-projects.mjs';
import { domainStrengthRoots, registrableDomain, externalPerformanceTargets, performanceTargetUrl } from './dashboard-backend/domain-scope.mjs';
import { resolveCollectorRoot } from './dashboard-backend/collector-paths.mjs';
import { defaultDomainRatingHistoryPath, parseDomainRatingHistory } from './domain-rating-collector.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
// Tags separate before/after captures. The bounded window also separates older
// untagged captures and repeated uses of a legacy tag.
const PERFORMANCE_BATCH_WINDOW_MS = 10 * 60 * 1000;
// Fleet history exceeds Node’s 1 MiB subprocess default; keep complete tags intact.
const PSI_HISTORY_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

function readJson(path, fallback = null) {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function readJsonLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .flatMap((line) => {
      const trimmed = line.trim();
      if (!trimmed) return [];
      try {
        return [JSON.parse(trimmed)];
      } catch {
        return [];
      }
    });
}

function normalizedDomain(value) {
  return String(value ?? '').trim().toLowerCase().replace(/^www\./, '');
}

// The ledger records a calendar date, not an instant. Noon UTC keeps a run date inside its own
// day under every timezone a reader might format it in, matching the daily-series convention
// the Search Console projection already uses.
function runTimestamp(date) {
  return Number.isFinite(Date.parse(`${date}T12:00:00.000Z`)) ? `${date}T12:00:00.000Z` : null;
}

function observedState(observedAt, now, maximumAge) {
  const state = observationFreshness(observedAt, now, maximumAge);
  return state === 'current' ? 'fresh' : state === 'invalid' ? 'unknown' : state;
}

// `Number(null)` and `Number('')` are both 0, so coercing first would turn "the provider
// returned nothing" into a measured zero — the one conflation every reader of this dashboard
// has to be able to rule out. Absent inputs are rejected before any coercion happens.
export function numeric(value) {
  if (!['number', 'string'].includes(typeof value)
    || (typeof value === 'string' && value.trim() === '')) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function signal(label, value, observedAt, series = []) {
  const parsed = numeric(value);
  const engines = new Set(series.map(point => point.lighthouseVersion ?? null));
  return parsed === null
    ? null
    : { label, value: parsed, observedAt, series,
      history: engines.size > 1 ? 'incompatible-engines' : series.length > 1 ? 'comparable' : 'baseline-only' };
}

function drankProjection(fleetRoot, catalog, home, now) {
  const projects = catalog.projects ?? [];
  const legacyPayload = readJson(resolve(resolveCollectorRoot(fleetRoot, 'drank', projects), 'data/fleet-dr.json'), { domains: {} });
  const legacyDomains = legacyPayload?.domains && typeof legacyPayload.domains === 'object' && !Array.isArray(legacyPayload.domains)
    ? legacyPayload.domains : {};
  const legacyRecords = new Map(Object.entries(legacyDomains).map(([domain, record]) => [
    registrableDomain(normalizedDomain(domain)),
    record,
  ]));
  const nativePayloadRaw = home ? readJson(defaultDomainRatingHistoryPath({ home })) : null;
  let nativePayload = null;
  if (nativePayloadRaw) {
    try { nativePayload = parseDomainRatingHistory(nativePayloadRaw, { strict: false }); } catch {}
  }
  return domainStrengthRoots(projects).map((domain) => {
    const candidateNative = nativePayload?.domains[domain] ?? null;
    const legacyRecord = legacyRecords.get(domain) ?? null;
    const qualifiedHistory = (record) => selectDomainRatingSamples((Array.isArray(record?.history) ? record.history : [])
      .filter((item) => item && typeof item === 'object' && !Array.isArray(item)
        && numeric(item.ts) !== null
        && Number.isFinite(new Date(Number(item.ts)).getTime())
        && numeric(item.dr) !== null)
      .map((item) => ({ observedAt: new Date(Number(item.ts)).toISOString(), value: numeric(item.dr) })), now);
    const nativeHistory = qualifiedHistory(candidateNative);
    const nativeRecord = nativeHistory.length ? candidateNative : null;
    const legacyHistory = nativeRecord ? [] : qualifiedHistory(legacyRecord);
    const archiveRecord = legacyHistory.length ? legacyRecord : null;
    const record = nativeRecord ?? archiveRecord ?? (candidateNative?.history?.length ? candidateNative : legacyRecord) ?? {};
    const history = nativeRecord ? nativeHistory : archiveRecord ? legacyHistory : [];
    const rawHistory = (Array.isArray(record.history) ? record.history : [])
      .filter((item) => item && typeof item === 'object' && !Array.isArray(item)
        && numeric(item.ts) !== null && Number.isFinite(new Date(Number(item.ts)).getTime()) && numeric(item.dr) !== null);
    const latest = history.at(-1);
    // Archive-level metadata dates describe the file, not a domain observation.
    // Only a qualified sample may contribute freshness or a measurement date.
    const observedAt = latest?.observedAt ?? null;
    return {
      domain,
      provider: nativeRecord ? 'Ahrefs' : legacyRecord ? 'Drank archive' : null,
      provenance: nativeRecord ? 'provider' : legacyRecord ? 'legacy' : null,
      projects: projects
        .filter((project) => (project.domains ?? []).some((item) =>
          registrableDomain(normalizedDomain(item)) === domain))
        .map((project) => ({ projectId: project.id, name: project.name ?? project.id })),
      status: latest ? observedState(observedAt, now, EVIDENCE_POLICIES.drank.maximumAgeMs) : rawHistory.length ? 'invalid' : 'not-measured',
      observedAt,
      signal: signal(
        'Domain rating',
        latest?.value,
        observedAt,
        history.slice(-60).map(({ observedAt: sampleAt, value }) => ({ observedAt: sampleAt, value })),
      ),
    };
  }).sort((left, right) => left.domain.localeCompare(right.domain));
}

function psiHistory(home) {
  const database = resolve(home, '.psi-swarm/history.db');
  if (!existsSync(database)) return new Map();
  try {
    const columns = JSON.parse(execFileSync('sqlite3', ['-json', database, 'PRAGMA table_info(runs)'], { encoding: 'utf8', timeout: 4000 }));
    const hasTags = columns.some(column => column.name === 'tag');
    const rows = JSON.parse(execFileSync('sqlite3', [
      '-json',
      database,
      `SELECT ${columns.some(column => column.name === 'id') ? 'id' : 'NULL AS id'}, url, preset, started_at, ${columns.some(column => column.name === 'finished_at') ? 'finished_at' : 'NULL AS finished_at'}, performance_score, lcp, ${hasTags ? 'tag' : 'NULL AS tag'}, ${columns.some(column => column.name === 'lighthouse_version') ? 'lighthouse_version' : 'NULL AS lighthouse_version'}
       FROM runs
       WHERE error IS NULL
       ORDER BY started_at DESC`,
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000, maxBuffer: PSI_HISTORY_MAX_BUFFER_BYTES }) || '[]');
    const byDomain = new Map();
    for (const row of rows) {
      const startedAt = numeric(row.started_at);
      const score = numeric(row.performance_score);
      const lcp = numeric(row.lcp);
      if (startedAt === null || !Number.isFinite(new Date(startedAt).getTime())
        || score === null || lcp === null) continue;
      let domain;
      try {
        domain = performanceHistoryKey(row.url);
      } catch {
        continue;
      }
      const history = byDomain.get(domain) ?? [];
      if (history.filter(item => item.preset === (row.preset ?? null)).length >= 30) continue;
      history.push({
        id: row.id, url: row.url, startedAt, finishedAt: row.finished_at,
        observedAt: new Date(startedAt).toISOString(),
        preset: row.preset ?? null,
        tag: row.tag ?? null,
        lighthouseVersion: row.lighthouse_version ?? null,
        score,
        lcp,
      });
      byDomain.set(domain, history);
    }
    return new Map([...byDomain].map(([domain, history]) => [domain, history.reverse()]));
  } catch {
    return new Map();
  }
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function engineVersion(run) {
  return typeof run?.lighthouseVersion === 'string' && run.lighthouseVersion.trim()
    ? run.lighthouseVersion.trim() : null;
}

// A partial retry must not replace a complete cohort. Keep its attempt visible
// separately while retaining the previous complete measurement.
function selectedPerformanceBatch(history = [], now = new Date().toISOString()) {
  const runs = (history ?? [])
    .filter((run) => numeric(run?.score) !== null
      && numeric(run?.lcp) !== null
      && Number.isFinite(Date.parse(run?.observedAt))
      && Date.parse(run.observedAt) <= Date.parse(now) + CLOCK_TOLERANCE_MS
      && numeric(run.score) >= 0 && numeric(run.score) <= 100 && numeric(run.lcp) >= 0)
    .sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt));
  const newest = runs.at(-1);
  if (!newest) return null;
  const cohort = anchor => runs.filter(run => {
    const age = Date.parse(anchor.observedAt) - Date.parse(run.observedAt);
    const uniqueTag = /^console-(?:portfolio|manual)-[0-9a-f-]{36}$/.test(anchor.tag ?? '');
    return (run.preset ?? null) === (anchor.preset ?? null) && (run.tag ?? null) === (anchor.tag ?? null)
      && engineVersion(run) === engineVersion(anchor)
      && age >= 0 && (uniqueTag || age <= PERFORMANCE_BATCH_WINDOW_MS);
  });
  const summarize = batch => ({ observedAt: batch.at(-1).observedAt,
    ...(engineVersion(batch.at(-1)) ? { lighthouseVersion: engineVersion(batch.at(-1)) } : {}),
    score: median(batch.map(run => Number(run.score))), lcp: median(batch.map(run => Number(run.lcp))), sampleCount: batch.length });
  const latestRuns = cohort(newest);
  const latest = summarize(latestRuns);
  if (latest.sampleCount >= PERFORMANCE_TARGET.samplesPerPreset) return { summary: latest, runs: latestRuns };
  const complete = runs.filter(run => (run.preset ?? null) === (newest.preset ?? null)).reverse().map(cohort).find(batch => batch.length >= PERFORMANCE_TARGET.samplesPerPreset);
  return { summary: { ...(complete ? summarize(complete) : latest), pendingBatch: latest }, runs: complete ?? latestRuns };
}

export function latestPerformanceBatch(history = [], now = new Date().toISOString()) {
  return selectedPerformanceBatch(history, now)?.summary ?? null;
}

export function performanceStatus(score, lcp) {
  if (!Number.isFinite(score) || !Number.isFinite(lcp)) return 'not-measured';
  return score >= PERFORMANCE_TARGET.psiScore && lcp <= PERFORMANCE_TARGET.lcpMilliseconds
    ? 'fast-enough' : 'needs-work';
}

function performanceHistoryKey(value) {
  const url = new URL(value);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}${url.search}`;
}

function performanceProjection(projects, home, now, directory) {
  const historyByDomain = psiHistory(home);
  const selected = [];
  const rows = projects.map((project) => {
    const url = performanceTargetUrl(project, directory);
    const domain = url ? new URL(url).host + new URL(url).pathname.replace(/\/+$/, '') : normalizedDomain(project.domains?.[0]);
    const history = (url ? historyByDomain.get(performanceHistoryKey(url)) ?? [] : []).filter(run => observationFreshness(run.observedAt, now, Infinity) !== 'invalid');
    const desktopSelection = selectedPerformanceBatch(history.filter(run => run.preset === 'desktop'), now);
    const mobileSelection = selectedPerformanceBatch(history.filter(run => run.preset === 'mobile-mid'), now);
    const batch = desktopSelection?.summary;
    const mobileBatch = mobileSelection?.summary;
    const observedAt = batch?.observedAt ?? null;
    // The sparkline keeps every stored run; only the headline value collapses to the batch median.
    const psi = signal('PSI performance', batch?.score, observedAt, history.filter(item => item.preset === 'desktop').map((item) => ({
      observedAt: item.observedAt,
      value: item.score,
      ...(engineVersion(item) ? { lighthouseVersion: engineVersion(item) } : {}),
    })));
    const lcp = signal('PSI LCP', batch?.lcp, observedAt, history.filter(item => item.preset === 'desktop').map((item) => ({
      observedAt: item.observedAt,
      value: item.lcp,
      ...(engineVersion(item) ? { lighthouseVersion: engineVersion(item) } : {}),
    })));
    const row = {
      projectId: project.id,
      name: project.name ?? project.id,
      domain,
      url,
      audience: project.audience ?? 'unknown',
      status: batch?.pendingBatch ? 'retained' : psi && lcp ? performanceStatus(psi.value, lcp.value) : 'not-measured',
      pendingBatch: batch?.pendingBatch ?? null,
      observedAt,
      samples: batch?.sampleCount ?? 0,
      ...(batch?.lighthouseVersion ? { lighthouseVersion: batch.lighthouseVersion } : {}),
      preset: 'desktop',
      mobile: {
        observedAt: mobileBatch?.observedAt ?? null,
        samples: mobileBatch?.sampleCount ?? 0,
        ...(mobileBatch?.lighthouseVersion ? { lighthouseVersion: mobileBatch.lighthouseVersion } : {}),
        status: mobileBatch?.pendingBatch ? 'retained' : mobileBatch ? performanceStatus(mobileBatch.score, mobileBatch.lcp) : 'not-measured',
        pendingBatch: mobileBatch?.pendingBatch ?? null,
        psi: signal('Mobile PSI performance', mobileBatch?.score, mobileBatch?.observedAt ?? null),
        lcp: signal('Mobile PSI LCP', mobileBatch?.lcp, mobileBatch?.observedAt ?? null),
      },
      psi,
      lcp,
    };
    for (const [selection, target] of [[desktopSelection, row], [mobileSelection, row.mobile]]) {
      if (selection?.summary.sampleCount >= PERFORMANCE_TARGET.samplesPerPreset) selected.push({ runs: selection.runs, target });
    }
    return row;
  }).sort((left, right) => left.name.localeCompare(right.name));
  const contexts = psiArtifactContexts(home, selected.map(item => item.runs));
  selected.forEach((item, index) => { item.target.provenanceDetail = contexts[index]; });
  return rows;
}

function rootSearchQueriesFor(catalog, configRoot) {
  const brands = readJson(resolve(configRoot, 'root-brands.json'));
  const queries = readJson(resolve(configRoot, 'root-search-queries.json'));
  if (!brands || !queries) return null;
  const brandMap = validateRootBrandContract(brands, catalog.projects ?? []);
  // Retired, domainless projects may keep historical query policy. Do not revive
  // them as current targets or let that history prevent unrelated views loading.
  const projects = catalog.projects ?? [];
  const excluded = new Set((Array.isArray(queries.roots) ? queries.roots : []).filter((root) => {
    const owner = projects.find((project) => project.id === root.projectId);
    return owner?.status === 'retired' && owner.lifecycle?.status === 'inactive' &&
      !(owner.domains ?? []).length && !projects.some((project) => (project.domains ?? []).includes(root.rootDomain));
  }).map((root) => root.rootDomain));
  const currentBrands = new Map([...brandMap].filter(([domain]) => !excluded.has(domain)));
  const currentQueries = excluded.size ? { ...queries, roots: queries.roots.filter((root) => !excluded.has(root.rootDomain)) } : queries;
  return validateRootSearchQueryContract(currentQueries, currentBrands, projects);
}

function searchProjectsFor(catalog, configRoot) {
  const roots = rootSearchQueriesFor(catalog, configRoot);
  return searchConsoleProjects(catalog, roots ?? new Map());
}

function searchProjection(catalog, configRoot, home, now) {
  const observations = readVisibilityOutcomes({ path: defaultVisibilityOutcomePath({ home }) })
    .filter((item) => item.family === 'search');
  const byProject = new Map();
  for (const observation of observations) {
    const rows = byProject.get(observation.projectId) ?? [];
    rows.push(observation);
    byProject.set(observation.projectId, rows);
  }
  const targets = searchProjectsFor(catalog, configRoot);
  return targets.map((project) => {
    const target = searchConsoleTarget(project);
    const multipleTargets = targets.filter((target) => target.id === project.id).length > 1;
    const rows = byProject.get(project.id) ?? [];
    const matches = (row) => searchObservationSurface(row) === target.surfaceUrl ||
      (!target.explicit && !multipleTargets && !searchObservationSurface(row));
    const history = rows.filter(matches)
      .sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt));
    const retained = new Map();
    for (const row of rows.filter(row => !matches(row)).sort((left, right) => Date.parse(left.observedAt) - Date.parse(right.observedAt))) {
      const surfaceUrl = searchObservationSurface(row);
      const key = surfaceUrl ?? row.scope;
      retained.set(key, {
        surfaceUrl,
        scope: row.scope,
        observedAt: row.observedAt,
        impressions: row.metrics.find(metric => metric.label === 'Search impressions')?.value ?? null,
        clicks: row.metrics.find(metric => metric.label === 'Search clicks')?.value ?? null,
        observations: (retained.get(key)?.observations ?? 0) + 1,
      });
    }
    const latest = history.at(-1) ?? null;
    const metric = (label, dailyKey) => {
      const aggregate = latest?.metrics.find((candidate) => candidate.label === label);
      const daily = (latest?.dailySeries ?? []).flatMap((point) =>
        Number.isFinite(Number(point[dailyKey]))
          ? [{ observedAt: `${point.date}T12:00:00.000Z`, value: Number(point[dailyKey]) }]
          : []);
      return signal(label, aggregate?.value, latest?.observedAt, daily);
    };
    const impressions = metric('Search impressions', 'impressions');
    return {
      projectId: project.id,
      name: project.name ?? project.id,
      futureForm: project.portfolio?.futureForm ?? null,
      domain: target.domain,
      surfaceUrl: target.surfaceUrl,
      explicitSurface: target.explicit,
      pathScoped: target.explicit && new URL(target.surfaceUrl).pathname !== '/',
      retainedScopes: [...retained.values()],
      status: latest ? (Number(impressions?.value) > 0 ? 'observed' : 'zero-impressions') : 'not-measured',
      observedAt: latest?.observedAt ?? null,
      scope: latest?.scope ?? null,
      provider: latest?.provider ?? null,
      provenance: latest?.provenance ?? 'provider',
      providerUrl: latest?.providerUrl ?? null,
      period: latest?.period ?? null,
      previousPeriod: latest?.previousPeriod ?? null,
      indexInspection: latest?.indexInspection ?? null,
      searchTerms: latest?.searchTerms ?? [],
      searchTermSample: latest?.searchTermSample ?? null,
      impressions,
      clicks: metric('Search clicks', 'clicks'),
      ctr: metric('Search CTR', 'ctr'),
      averagePosition: metric('Search average position', 'position'),
    };
  }).sort((left, right) => left.name.localeCompare(right.name));
}

function searchIndexCoverageProjection(catalog, home, now) {
  const artifact = readIndexCoverage({ path: home ? resolve(home, '.fleet/search-index-coverage/latest.json') : undefined });
  return coverageTargets(catalog).map(target => {
    const record = artifact?.records.find(record => record.projectId === target.projectId && record.surfaceUrl === target.surfaceUrl);
    const indexCoverage = summarizeIndexCoverage(record || (target.exemption ? target : null), { now });
    indexCoverage.followups = (artifact?.followups ?? []).filter(row => row.projectId === target.projectId).map(row => ({...indexFollowupSummary(row),currentSurface:row.surfaceUrl===target.surfaceUrl}));
    return { projectId: target.projectId, name: target.name, domain: target.surfaceUrl,
      status: indexCoverage.state, observedAt: indexCoverage.googleReport?.observedAt ?? indexCoverage.observedAt,
      indexCoverage };
  }).sort((left, right) => left.name.localeCompare(right.name));
}

function aiProjection(catalog, aiVisibilityProjects) {
  const projects = new Map((catalog.projects ?? []).map((project) => [project.id, project]));
  const rows = aiVisibilityProjects
    .filter((item) => projects.get(item.projectId)?.portfolio?.priority === 'P1')
    .map((item) => {
      const latest = item.latest;
      const metrics = latest?.metrics ?? {};
      const observedAt = latest?.observedAt ?? null;
      return {
        projectId: item.projectId,
        name: item.name,
        domain: normalizedDomain(projects.get(item.projectId)?.domains?.[0]),
        status: latest ? (Number(metrics.mentionRate) > 0 ? 'known' : 'not-known') : 'not-measured',
        observedAt,
        mention: signal('AI mention rate', numeric(metrics.mentionRate) === null ? null : numeric(metrics.mentionRate) * 100, observedAt),
        recommendation: signal('AI recommendation rate', numeric(metrics.recommendationRate) === null ? null : numeric(metrics.recommendationRate) * 100, observedAt),
        citation: signal('AI citation rate', numeric(metrics.citationRate) === null ? null : numeric(metrics.citationRate) * 100, observedAt),
        averageRank: signal('AI average rank', metrics.averagePosition, observedAt),
        questions: item.questions ?? [],
        coverage: latest?.coverage ?? null,
        attempts: latest?.attempts ?? [],
        citationSources: latest?.citationSources ?? { total: 0, owned: 0, external: 0, unclassified: 0, sources: [] },
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));
  const observed = aiVisibilityProjects.filter((item) => item.latest).map((item) => item.projectId);
  return {
    rows,
    coverage: {
      total: aiVisibilityProjects.length,
      observedCount: observed.length,
      unobservedCount: aiVisibilityProjects.length - observed.length,
      observed,
      unobserved: aiVisibilityProjects.filter((item) => !item.latest).map((item) => item.projectId),
    },
  };
}

// GEO Observatory rubric, fixed by config/geo-observatory.json: A = the product's own domain in
// the top three organic results, B = partial page-one visibility, C = absent from page one.
const GEO_CLASSES = Object.freeze(['A', 'B', 'C']);

function geoStatus(counts) {
  if (counts.A > 0) return 'top-three';
  if (counts.B > 0) return 'page-one';
  return 'absent';
}

// A product is enumerated when either side of the system knows it should be measured: it has a
// GEO panel, or it is a public-metric surface the rest of the dashboard already covers. That is
// what makes an unmeasured product render as an explicit state instead of dropping out silently.
function geoProjection(catalog, configRoot, dataRoot) {
  const legacyConfig = readJson(resolve(configRoot, 'geo-observatory.json'), { products: [] });
  const roots = rootSearchQueriesFor(catalog, configRoot);
  const config = roots ? mergeRootSearchQueriesIntoObservatory(legacyConfig, roots) : legacyConfig;
  const configured = new Map((config.products ?? []).map((product) => [product.id, product]));
  const projects = new Map((catalog.projects ?? []).map((project) => [project.id, project]));
  const byProduct = new Map();
  for (const row of readJsonLines(resolve(dataRoot, 'geo-observatory/ledger.jsonl'))) {
    if (!row?.product || !GEO_CLASSES.includes(row.class) || !runTimestamp(row.date)) continue;
    const rows = byProduct.get(row.product) ?? [];
    rows.push(row);
    byProduct.set(row.product, rows);
  }
  const enumerated = [...new Set([
    ...configured.keys(),
    ...visibilityProjects(catalog).map((project) => project.id),
  ])];
  return enumerated.map((projectId) => {
    const project = projects.get(projectId);
    const name = project?.name ?? projectId;
    const productConfig = configured.get(projectId);
    const domain = productConfig?.origin
      ? searchObservationDomain({ scope: productConfig.origin })
      : normalizedDomain(project?.domains?.[0]);
    const activeQueries = activeObservatoryQueries(productConfig);
    const root = roots?.get(domain);
    const selectedQueries = root ? root.activeQueries.map(query => ({ qid: query.id })) : activeQueries;
    const queryIds = new Set(selectedQueries.map(query => query.qid));
    const allObservations = byProduct.get(projectId) ?? [];
    const observations = allObservations.filter(row => !productConfig || queryIds.has(row.qid));
    const runDates = [...new Set(observations.map((row) => row.date))].sort();
    const latestDate = runDates.at(-1) ?? null;
    const coverageFor = queries => {
      const ids = new Set(queries.map(query => query.qid));
      const rows = allObservations.filter(row => ids.has(row.qid));
      const date = rows.map(row => row.date).sort().at(-1) ?? null;
      const observed = new Set(rows.filter(row => row.date === date).map(row => row.qid));
      return { observedAt: date ? runTimestamp(date) : null, expected: ids.size, observed: observed.size,
        complete: ids.size > 0 && observed.size === ids.size, missing: [...ids].filter(id => !observed.has(id)) };
    };
    const coverage = {
      scope: root ? 'root-search' : 'legacy-panel',
      ...coverageFor(selectedQueries),
      legacy: root ? coverageFor(activeQueries.filter(query => !query.rootDomain)) : null,
    };
    if (!latestDate) {
      return {
        projectId,
        name,
        domain,
        // Configured but never observed is a different failure from never configured at all,
        // and both are different from a measured zero. All three stay distinguishable.
        status: configured.has(projectId) ? 'not-measured' : 'not-configured',
        observedAt: null,
        queries: selectedQueries.length,
        coverage,
        runCount: 0,
        classes: null,
        topThree: null,
        pageOne: null,
        observations: [],
      };
    }
    const latest = observations.filter((row) => row.date === latestDate);
    const counts = Object.fromEntries(GEO_CLASSES.map((letter) => [
      letter,
      latest.filter((row) => row.class === letter).length,
    ]));
    const observedAt = runTimestamp(latestDate);
    const rateSeries = (predicate) => runDates.map((date) => {
      const runRows = observations.filter((row) => row.date === date);
      return {
        observedAt: runTimestamp(date),
        value: (runRows.filter(predicate).length / runRows.length) * 100,
      };
    });
    return {
      projectId,
      name,
      domain,
      status: geoStatus(counts),
      observedAt,
      queries: latest.length,
      coverage,
      runCount: runDates.length,
      classes: counts,
      topThree: signal(
        'GEO top-three rate',
        (counts.A / latest.length) * 100,
        observedAt,
        rateSeries((row) => row.class === 'A'),
      ),
      pageOne: signal(
        'GEO page-one rate',
        ((counts.A + counts.B) / latest.length) * 100,
        observedAt,
        rateSeries((row) => row.class !== 'C'),
      ),
      observations: latest
        .map((row) => ({
          qid: row.qid,
          query: row.query,
          kind: configured.get(projectId)?.queries?.find((item) => item.qid === row.qid)?.kind ?? null,
          class: row.class,
          source: row.source ?? null,
          // The previous run for this exact query is what makes a class change readable as a
          // move rather than a fresh reading.
          previousClass: observations
            .filter((item) => item.qid === row.qid && item.date < latestDate)
            .sort((left, right) => left.date.localeCompare(right.date))
            .at(-1)?.class ?? null,
        }))
        .sort((left, right) => String(left.qid).localeCompare(String(right.qid))),
    };
  }).sort((left, right) => left.name.localeCompare(right.name));
}

function seoAuditStatus(entry) {
  if (['pass', 'fail', 'warn'].some(key => !Number.isSafeInteger(numeric(entry[key])) || numeric(entry[key]) < 0)) return 'invalid';
  if (entry.reachable === false) return 'unreachable';
  if (Number(entry.fail) > 0) return 'failing';
  if (Number(entry.warn) > 0) return 'warnings';
  return 'clean';
}

function seoAuditProjection(catalog, dataRoot) {
  const audit = readJson(resolve(dataRoot, 'seo-audit/latest.json'), {}) ?? {};
  const projects = new Map((catalog.projects ?? []).map((project) => [project.id, project]));
  const enumerated = [...new Set([
    ...Object.keys(audit),
    ...visibilityProjects(catalog).map((project) => project.id),
  ])];
  return enumerated.map((projectId) => {
    const project = projects.get(projectId);
    const entry = audit[projectId] ?? null;
    const observedAt = entry?.auditedAt ?? (entry?.date ? runTimestamp(entry.date) : null);
    const base = {
      projectId,
      name: project?.name ?? projectId,
      domain: normalizedDomain(project?.domains?.[0]),
      url: entry?.url ?? null,
    };
    if (!entry) {
      return {
        ...base,
        status: 'not-audited',
        observedAt: null,
        reachable: null,
        checks: null,
        pass: null,
        fail: null,
        warn: null,
        failedChecks: [],
        warningChecks: [],
      };
    }
    const checkCount = value => Number.isSafeInteger(numeric(value)) && numeric(value) >= 0 ? numeric(value) : null;
    const pass = checkCount(entry.pass);
    const fail = checkCount(entry.fail);
    const warn = checkCount(entry.warn);
    const checks = [pass, fail, warn].every(value => value !== null) ? pass + fail + warn : null;
    return {
      ...base,
      status: seoAuditStatus(entry),
      observedAt,
      reachable: entry.reachable ?? null,
      checks,
      // A surface that passes every check reports 0 failures as a measured zero; a surface that
      // was never audited reports null, and the renderer prints "Not audited" for it.
      pass: signal('SEO checks passed', pass, observedAt),
      fail: signal('SEO checks failed', fail, observedAt),
      warn: signal('SEO checks warned', warn, observedAt),
      failedChecks: (entry.failedChecks ?? []).map(String),
      warningChecks: (entry.warningChecks ?? []).map(String),
    };
  }).sort((left, right) => left.name.localeCompare(right.name));
}

export function buildDashboardProjection({
  repositoryRoot = process.env.SITE_HEALTH_OWNER_REPOSITORY ?? resolve(import.meta.dirname, '../../..'),
  workspaceRoot = resolveFleetWorkspace(repositoryRoot),
  home = process.env.HOME ?? '',
  now = new Date().toISOString(),
  aiVisibilityProjects = [],
  registryPath,
} = {}) {
  const configRoot = resolve(repositoryRoot, 'apps/backend/config');
  const dataRoot = resolve(repositoryRoot, 'apps/backend/data');
  const catalog = readJson(registryPath ?? resolve(configRoot, 'projects.json'), { projects: [] });
  const publicProjects = visibilityProjects(catalog);
  const ai = aiProjection(catalog, aiVisibilityProjects);
  const externalPerformanceIds = new Set(externalPerformanceTargets(catalog.projects ?? [], catalog.publicDirectory?.projects).map(target => target.projectId));
  const performanceProjects = [...new Map([...publicProjects, ...(catalog.projects ?? []).filter(project => externalPerformanceIds.has(project.id))].map(project => [project.id, project])).values()];
  return {
    schemaVersion: 'dashboard.projection.v1',
    ...(registryPath && /^[a-f0-9]{64}$/.test(catalog.catalogSourceSha256 ?? '')
      ? { fleetCatalogRevision: catalog.catalogSourceSha256 } : {}),
    generatedAt: now,
    outcomes: {
      domains: drankProjection(workspaceRoot, catalog, home, now),
      performance: performanceProjection(performanceProjects, home, now, catalog.publicDirectory?.projects),
      search: searchProjection(catalog, configRoot, home, now),
      indexCoverage: searchIndexCoverageProjection(catalog, home, now),
      seoAudit: seoAuditProjection(catalog, dataRoot),
      geoAwareness: geoProjection(catalog, configRoot, dataRoot),
      aiAwareness: ai.rows,
      aiCoverage: ai.coverage,
    },
  };
}
