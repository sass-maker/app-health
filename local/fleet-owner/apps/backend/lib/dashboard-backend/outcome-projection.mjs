import { PERFORMANCE_TARGET } from './performance-policy.mjs';
import { buildEvidenceEnvelope } from './evidence-freshness.mjs';
import { geoProviderQueryCount, knownGeoProvider, invalidGeoProvider } from '../../cloudflare/geo-provider-contract.mjs';

function boundedSignal(signal, { includeSeries = false } = {}) {
  if (!signal) return null;
  const { series, ...bounded } = signal;
  return includeSeries
    ? { ...bounded, series: (series ?? []).slice(-60) }
    : bounded;
}

export const OUTCOME_SOURCES = Object.freeze({
  domains: 'drank',
  performance: 'psi',
  search: 'search',
  'seo-audit': 'seo',
  'geo-awareness': 'geo',
  'ai-awareness': 'ai',
});

function geoPanelCoverageAt(rows,now = new Date().toISOString()) {
  const configured = rows.filter(row => row.coverage?.expected > 0 || row.coverage?.legacy?.expected > 0);
  if (!configured.length || configured.some(row=>row.status==='retained'))return null;
  const dates=[];
  for(const row of configured){
    const panels=[row.coverage,row.coverage?.legacy].filter(panel=>panel?.expected>0);
    for(const panel of panels){
      const observed=Date.parse(panel.observedAt);
      if(panel.complete!==true||!Number.isSafeInteger(panel.expected)||panel.observed!==panel.expected||!Number.isFinite(observed)||observed>Date.parse(now)+300_000||panel===row.coverage&&observed!==Date.parse(row.observedAt))return null;
      dates.push(observed);
    }
  }
  return dates.length?new Date(Math.min(...dates)).toISOString():null;
}

// The selected provider is one exact root-policy publication. Retained legacy
// panels remain in the returned rows and rootBatch history, outside its cadence.
function currentGeoProviderEvidence(batch, rows, receipt, now = new Date().toISOString()) {
  if (batch?.scope !== 'current-root-policy' ||
      (!knownGeoProvider(batch.source) && batch.source !== invalidGeoProvider)) return null;
  const absent = {
    ...buildEvidenceEnvelope({ family: 'geo', rows: [], now, coverageObservedAt: null }),
    state: 'unavailable', refreshState: 'unavailable',
    geoCoverage: { expected: geoProviderQueryCount, observed: 0, complete: false },
  };
  if (!batch.digest || receipt?.runId !== 'geo-provider:' + batch.digest ||
      receipt.resultCount !== batch.observations ||
      batch.coverage?.expected !== geoProviderQueryCount || batch.coverage.observed !== batch.observations ||
      batch.coverage.complete !== (batch.observations === geoProviderQueryCount) ||
      receipt.state !== (batch.coverage.complete ? 'succeeded' : 'failed')) return absent;
  const roots = rows.filter(row => row.coverage?.scope === 'root-search' &&
    row.hostedImport?.scope === batch.scope && row.hostedImport.source === batch.source &&
    row.hostedImport.policyDigest === batch.policyDigest && row.hostedImport.seedDigest === batch.seedDigest &&
    row.hostedImport.date === batch.date && row.hostedImport.acceptedAt === batch.acceptedAt);
  const queries = roots.flatMap(row => row.observations ?? []);
  const observations = queries.filter(row => ['A', 'B', 'C'].includes(row.class));
  if (roots.length !== batch.roots || new Set(roots.map(row => row.projectId)).size !== roots.length ||
      queries.length !== geoProviderQueryCount || new Set(queries.map(row => row.qid)).size !== queries.length ||
      queries.some(row => row.source !== batch.source || ![null,'A','B','C'].includes(row.class)) ||
      observations.length !== batch.observations) return absent;
  const dates = observations.map(row => row.observedAt).sort();
  const oldest = dates[0] ?? null;
  if ((dates.at(-1) ?? null) !== batch.observedAt) return absent;
  const source = buildEvidenceEnvelope({ family: 'geo', rows: observations, receipt, now, coverageObservedAt: oldest });
  if (source.resultCount !== observations.length) return absent;
  const partial = observations.length > 0 && !batch.coverage.complete;
  return {
    ...source,
    provenance: batch.provenance,
    state: partial ? Date.parse(now) > Date.parse(source.freshUntil) ? 'stale' : 'fresh' : source.state,
    refreshState: partial ? 'partial' : receipt.state === 'succeeded' ? 'idle' : receipt.state,
    lastSuccessAt: receipt.lastSuccessAt,
    failure: partial ? null : source.failure,
    geoCoverage: batch.coverage,
  };
}

export function outcomeProjection(projection, family, { receipt = null, now, latestPeriod = false, coverageObservedAt } = {}) {
  const outcomes = projection.outcomes ?? {};
  let rows = [];
  if (family === 'domains') {
    rows = (outcomes.domains ?? []).map((row) => ({
      ...row,
      signal: boundedSignal(row.signal, { includeSeries: true }),
    }));
  } else if (family === 'ai-awareness') {
    rows = (outcomes.aiAwareness ?? []).map((row) => ({
      ...row,
      mention: boundedSignal(row.mention),
      recommendation: boundedSignal(row.recommendation),
      citation: boundedSignal(row.citation),
      averageRank: boundedSignal(row.averageRank),
      questions: (row.questions ?? []).slice(0, 12).map((question) => ({
        id: question.id,
        setId: question.setId,
        text: question.text,
      })),
      coverage: row.coverage
        ? {
            configured: Number(row.coverage.configured ?? 0),
            completed: Number(row.coverage.completed ?? 0),
            unavailable: Number(row.coverage.unavailable ?? 0),
            timedOut: Number(row.coverage.timedOut ?? 0),
            failed: Number(row.coverage.failed ?? 0),
          }
        : null,
      attempts: (row.attempts ?? []).slice(0, 24).map((attempt) => ({
        promptId: attempt.promptId,
        persona: attempt.persona,
        providerId: attempt.providerId,
        model: attempt.model,
        status: attempt.status,
      })),
      citationSources: {
        total: Number(row.citationSources?.total ?? 0),
        owned: Number(row.citationSources?.owned ?? 0),
        external: Number(row.citationSources?.external ?? 0),
        unclassified: Number(row.citationSources?.unclassified ?? 0),
        sources: (row.citationSources?.sources ?? []).slice(0, 50).map((source) => ({
          url: source.url,
          host: source.host,
          ownership: source.ownership,
        })),
      },
    }));
  } else if (family === 'performance') {
    rows = (outcomes.performance ?? []).map((row) => ({
      ...row,
      psi: boundedSignal(row.psi),
      lcp: boundedSignal(row.lcp),
    }));
  } else if (family === 'search') {
    rows = (outcomes.search ?? []).map((row) => ({
      ...row,
      impressions: boundedSignal(row.impressions, { includeSeries: true }),
      clicks: boundedSignal(row.clicks, { includeSeries: true }),
      ctr: boundedSignal(row.ctr, { includeSeries: true }),
      averagePosition: boundedSignal(row.averagePosition, { includeSeries: true }),
    }));
  } else if (family === 'seo-audit') {
    rows = (outcomes.seoAudit ?? []).map((row) => ({
      ...row,
      pass: boundedSignal(row.pass),
      fail: boundedSignal(row.fail),
      warn: boundedSignal(row.warn),
      failedChecks: (row.failedChecks ?? []).slice(0, 20),
      warningChecks: (row.warningChecks ?? []).slice(0, 20),
    }));
  } else if (family === 'geo-awareness') {
    rows = (outcomes.geoAwareness ?? []).map((row) => ({
      ...row,
      topThree: boundedSignal(row.topThree, { includeSeries: true }),
      pageOne: boundedSignal(row.pageOne, { includeSeries: true }),
      observations: (row.observations ?? []).slice(0, 12),
    }));
  } else {
    return null;
  }
  const selectedGeo = family === 'geo-awareness' ? currentGeoProviderEvidence(projection.hostedGeo, rows, receipt, now) : null;
  if (family === 'geo-awareness' && projection.hostedGeo && !selectedGeo) coverageObservedAt = geoPanelCoverageAt(rows,now);
  return {
    schemaVersion: 'dashboard.owner-outcome.v1',
    generatedAt: projection.generatedAt,
    family,
    source: { ...(selectedGeo ?? buildEvidenceEnvelope({ family: OUTCOME_SOURCES[family], rows, receipt, now, latestPeriod,coverageObservedAt })),
      ...(family === 'geo-awareness' && projection.hostedGeo ? {rootBatch:projection.hostedGeo} : {}) },
    rows,
    ...(family === 'search' ? { indexCoverage: outcomes.indexCoverage ?? [] } : {}),
    ...(family === 'performance'
      ? { thresholds: { psiScore: PERFORMANCE_TARGET.psiScore, lcpMilliseconds: PERFORMANCE_TARGET.lcpMilliseconds } }
      : {}),
  };
}
