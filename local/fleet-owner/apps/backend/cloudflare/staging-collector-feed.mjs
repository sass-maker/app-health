import { overlayHostedGeo } from './geo-import.mjs';
import { overlayGeoProvider } from './geo-provider-feed.mjs';
import { syncUiSourceFeed } from './ui-source-feed.mjs';
import { inventorySummary,qualifyStoredInventorySummary,verifyInventoryReference } from './sitemap-inventory.mjs';
import { readEvidence } from './evidence.mjs';
import { domainStrengthRoots, externalPerformanceTargets, isCurrentPortfolioProject, isPublicMetricProject, normalizedDomain } from '../lib/dashboard-backend/domain-scope.mjs';
import { searchConsoleTarget } from '../lib/visibility-projects.mjs';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { hostedCollectorSeed, ownerEnvironment } from '../lib/hosted-owner-identity.mjs';
import { EVIDENCE_POLICIES } from '../lib/dashboard-backend/evidence-freshness.mjs';
import { canonicalTimestamp, observationFreshness } from '../lib/dashboard-backend/measurement-contract.mjs';
import { PERFORMANCE_TARGET } from '../lib/dashboard-backend/performance-policy.mjs';
import { searchConsoleProviderUrl, selectSearchConsoleProperty } from '../lib/search-console.mjs';

export const collectorFamilies = ['domains', 'search', 'performance', 'seo-audit','sitemap-inventory'];
export const collectorFeedLimit = 512 * 1024;
export const collectorManifestLimit = 256 * 1024;
const feedBytes=value=>new TextEncoder().encode(JSON.stringify(value)).length;
export function boundedCollectorBatch(feed,records){
  if(feed.family==='search'){
    const accepted=records.map(row=>({...row,dailySeries:[],searchTerms:[],indexInspection:null,
      searchTermSample:row.searchTermSample?{...row.searchTermSample,retainedRows:0}:null}));
    let bytes=feedBytes({...feed,rows:accepted});
    if(bytes>collectorFeedLimit)throw new Error('Core Search Console observations exceed the feed bound');
    for(const fields of [['indexInspection'],['dailySeries'],['searchTerms','searchTermSample']]){
      for(let index=0;index<accepted.length;index++){
        const previous=accepted[index];
        const next={...previous,...Object.fromEntries(fields.map(field=>[field,records[index][field]]))};
        const delta=feedBytes(next)-feedBytes(previous);
        if(bytes+delta<=collectorFeedLimit){accepted[index]=next;bytes+=delta;}
      }
    }
    return {count:accepted.length,encoded:JSON.stringify({...feed,rows:accepted})};
  }
  const accepted=[];
  let bytes=feedBytes({...feed,rows:[]});
  for(const row of records){
    const rowBytes=feedBytes(row)+(accepted.length?1:0);
    if(bytes+rowBytes>collectorFeedLimit)continue;
    accepted.push(row);bytes+=rowBytes;
  }
  return {count:accepted.length,encoded:JSON.stringify({...feed,rows:accepted})};
}

const digestPattern = /^[a-f0-9]{64}$/;
const numeric = (value, min, max) => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
const readingTime = value => Date.parse(canonicalTimestamp(value) ?? '');
const dayMs=86_400_000;
function reportingPeriod(observedAt,previous=false){
  const day=Date.parse(`${new Date(observedAt).toISOString().slice(0,10)}T00:00:00.000Z`);
  const end=day-(3+(previous?28:0))*dayMs+dayMs-1;
  return {start:new Date(end-28*dayMs+1).toISOString(),end:new Date(end).toISOString()};
}
function samePeriod(left,right){return readingTime(left?.start)===readingTime(right.start)&&readingTime(left?.end)===readingTime(right.end);}

const validHost = value => typeof value === 'string' && /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(value)
  && !/\.(?:localhost|local|internal|test|invalid)$/.test(value);

function publicUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && validHost(url.hostname) && !url.username && !url.password
      && !url.port && !url.search && !url.hash && url.href.length <= 512 ? url.href : null;
  } catch {
    return null;
  }
}

function targetKey(family, row) {
  if (family === 'domains') return row.domain;
  return family==='search'||family==='sitemap-inventory'?`${row.projectId}:${publicUrl(row.surfaceUrl??row.domain)??row.surfaceUrl??row.domain}`:row.projectId;
}

function searchDetails(record, period) {
  const daily = (record.dailySeries ?? []).map(point => {
    const time = readingTime(`${point?.date}T12:00:00Z`);
    if (!(time >= readingTime(period.start) && time <= readingTime(period.end))
      || !Number.isSafeInteger(point.impressions) || !Number.isSafeInteger(point.clicks)
      || !numeric(point.clicks, 0, point.impressions) || !numeric(point.ctr, 0, 100)
      || !numeric(point.position, 0, 1_000_000)) throw new Error('Invalid Search Console daily series');
    return { date: point.date, impressions: point.impressions, clicks: point.clicks, ctr: point.ctr, position: point.position };
  });
  if (daily.length > 31 || new Set(daily.map(point => point.date)).size !== daily.length) throw new Error('Invalid Search Console daily series');
  const terms = (record.searchTerms ?? []).map(term => {
    if (typeof term?.query !== 'string' || term.query.length === 0 || term.query.length > 256
      || !Number.isSafeInteger(term.impressions) || !Number.isSafeInteger(term.clicks)
      || !numeric(term.clicks, 0, term.impressions) || !numeric(term.ctr, 0, 100)
      || !numeric(term.position, 1, 1_000_000)) throw new Error('Invalid Search Console term');
    const landingPage = publicUrl(term.landingPage);
    const target = new URL(record.surfaceUrl);
    const landing = landingPage ? new URL(landingPage) : null;
    const prefix = target.pathname.replace(/\/+$/, '');
    const attributed = landing?.origin === target.origin && (landing.pathname === prefix || landing.pathname.startsWith(`${prefix}/`));
    return { query: term.query, landingPage: attributed ? landingPage : null, impressions: term.impressions, clicks: term.clicks,
      ctr: term.ctr, position: term.position };
  });
  if (terms.length > 25) throw new Error('Too many Search Console terms');
  const inspection = record.indexInspection;
  const text = value => typeof value === 'string' ? value.slice(0, 120) : null;
  const indexInspection = ['indexed', 'not-indexed', 'unknown', 'unavailable'].includes(inspection?.state) ? {
    inspectedUrl: record.surfaceUrl, state: inspection.state, lastCrawlTime: canonicalTimestamp(inspection.lastCrawlTime),
    coverageState: text(inspection.coverageState), verdict: text(inspection.verdict),
    robotsTxtState: text(inspection.robotsTxtState), indexingState: text(inspection.indexingState),
    pageFetchState: text(inspection.pageFetchState), googleCanonical: publicUrl(inspection.googleCanonical),
    userCanonical: publicUrl(inspection.userCanonical),
    sitemapUrls: (Array.isArray(inspection.sitemapUrls) ? inspection.sitemapUrls : []).slice(0, 10).map(publicUrl).filter(Boolean),
  } : null;
  const sample = record.searchTermSample;
  let searchTermSample = null;
  if (sample != null) {
    const { requestedRowLimit, returnedRows, retainedRows, rowLimitReached } = sample;
    if (![requestedRowLimit, returnedRows, retainedRows].every(Number.isSafeInteger)
      || !numeric(requestedRowLimit, 1, 5000) || !numeric(returnedRows, 0, requestedRowLimit)
      || !numeric(retainedRows, 0, Math.min(25, returnedRows)) || typeof rowLimitReached !== 'boolean') {
      throw new Error('Invalid Search Console term sample');
    }
    searchTermSample = { requestedRowLimit, returnedRows, retainedRows, rowLimitReached, strategy: 'clicks-and-impressions' };
    for (const key of ['excludedDiagnosticRows', 'diagnosticImpressions', 'returnedQueryImpressions']) {
      if (Number.isSafeInteger(sample[key]) && sample[key] >= 0) searchTermSample[key] = sample[key];
    }
  }
  const previous = record.previousPeriod;
  let previousPeriod = null;
  if (previous != null) {
    const fields = new Map([['Search impressions', [0, Number.MAX_SAFE_INTEGER]], ['Search clicks', [0, Number.MAX_SAFE_INTEGER]],
      ['Search CTR', [0, 100]], ['Search average position', [1, 1_000_000]]]);
    if (!samePeriod(previous,reportingPeriod(record.observedAt,true))
      || !Array.isArray(previous.metrics) || previous.metrics.length > fields.size
      || new Set(previous.metrics.map(metric => metric?.label)).size !== previous.metrics.length
      || previous.metrics.some(metric => !fields.has(metric?.label) || !numeric(metric.value, ...fields.get(metric.label)))) {
      throw new Error('Invalid Search Console comparison period');
    }
    previousPeriod = { start: previous.start, end: previous.end, metrics: previous.metrics.map(({ label, value }) => ({ label, value })) };
  }
  return { dailySeries: daily, searchTerms: terms, indexInspection, searchTermSample, previousPeriod };
}

export const collectorObservationFormat = identity => `app-health.${ownerEnvironment(identity)}-observations.v1`;

export function buildCollectorManifest(stageId, runtime, projection, catalog) {
  const environment = ownerEnvironment(stageId);
  if (!environment) throw new Error('Invalid collector identity');
  const manifest = { format: `app-health.${environment}-targets.v1`, stageId,
    seedDigest: environment === 'staging' ? runtime.stagingSeedDigest : runtime.productionSeedDigest };
  const outcomes = projection.outcomes ?? {};
  const performanceRows=outcomes.performance??[];
  if(performanceRows.some(row=>typeof row?.projectId!=='string')||new Set(performanceRows.map(row=>row.projectId)).size!==performanceRows.length)throw new Error('Duplicate or invalid performance projection identity');
  const inventoryBaseline=new Map((outcomes.indexCoverage??[]).map(row=>[row.projectId,row]));
  const inventoryTargets=catalog.collectorTargets?.['sitemap-inventory']??[];
  if(inventoryBaseline.size!==(outcomes.indexCoverage??[]).length)throw new Error('Duplicate indexing projection identity');
  const seoBaseline=new Map((outcomes.seoAudit??[]).map(row=>[row.projectId,row]));
  const seoTargets=catalog.collectorTargets?.['seo-audit']??[];
  if(seoBaseline.size!==(outcomes.seoAudit??[]).length)throw new Error('Duplicate SEO audit projection identity');
  manifest.targets = {
    'sitemap-inventory':inventoryTargets.map(row=>({projectId:row.projectId,surfaceUrl:row.surfaceUrl})),
    'seo-audit':seoTargets.map(row=>({projectId:row.projectId,url:row.url})),
    domains: (outcomes.domains ?? []).filter(row => validHost(row.domain)).map(row => ({ domain: row.domain })),
    search: (outcomes.search ?? []).filter(row => publicUrl(row.surfaceUrl)).map(row => ({
      projectId: row.projectId, surfaceUrl: publicUrl(row.surfaceUrl), explicit: row.explicitSurface ?? row.pathScoped === true,
    })),
    performance: (outcomes.performance ?? []).filter(row => row.audience === 'public' && publicUrl(row.url)).map(row => ({
      projectId: row.projectId, url: publicUrl(row.url),
    })),
  };
  validateCollectorManifest(manifest);
  const domainRoots = new Set(domainStrengthRoots(catalog.projects));
  const performance = new Map(externalPerformanceTargets(catalog.projects, catalog.publicDirectory?.projects).map(row=>[row.projectId,publicUrl(row.url)]));
  const projects = new Map(catalog.projects.map(project=>[project.id,project]));
  const eligible = (family,row) => {
    if(family==='domains')return domainRoots.has(row.domain);
    if(family==='performance')return performance.get(row.projectId)===row.url;
    if(family==='sitemap-inventory'){const project=projects.get(row.projectId),basis=inventoryBaseline.get(row.projectId),host=normalizedDomain(row.surfaceUrl);
      return !!project&&isCurrentPortfolioProject(project)&&!!basis&&publicUrl(basis.domain)===row.surfaceUrl&&((project.domains??[]).map(normalizedDomain).includes(host)||normalizedDomain(project.websiteUrl)===host);}
    if(family==='seo-audit'){const project=projects.get(row.projectId),basis=seoBaseline.get(row.projectId);return !!project&&isPublicMetricProject(project)&&!!basis&&validHost(project.domains?.[0])
      &&publicUrl(`https://${project.domains[0]}/`)===row.url;}
    const project=projects.get(row.projectId);
    if(!project)return false;
    const host=normalizedDomain(row.surfaceUrl);
    const ownsHost=(project.domains??[]).map(normalizedDomain).includes(host)||normalizedDomain(project.websiteUrl)===host;
    if(!ownsHost)return false;
    if(catalog.collectorTargets)return true; // Explicit, independently captured search/root policy.
    if(!isCurrentPortfolioProject(project)||(!isPublicMetricProject(project)&&!project.systems?.searchConsole))return false;
    return searchConsoleTarget(project)?.surfaceUrl===row.surfaceUrl;
  };
  if(catalog.collectorTargets){
    if(!digestPattern.test(catalog.catalogRevision??'')||catalog.catalogRevision!==projection.catalogRevision)throw new Error('Collector catalog revision mismatch');
    const declared={domains:catalog.collectorTargets.domains.map(domain=>({domain})),search:catalog.collectorTargets.search,performance:catalog.collectorTargets.performance,'seo-audit':seoTargets,'sitemap-inventory':inventoryTargets};
    validateCollectorManifest({...manifest,targets:declared});
    for(const family of collectorFamilies){
      const actual=new Map(manifest.targets[family].map(row=>[targetKey(family,row),row]));
      const expected=new Map(declared[family].map(row=>[targetKey(family,row),row]));
      if(actual.size!==expected.size||declared[family].some(row=>!eligible(family,row)
        ||snapshotDigest(actual.get(targetKey(family,row))??null)!==snapshotDigest(row)))throw new Error('Collector targets contradict catalog policy');
      manifest.targets[family]=declared[family];
    }
  }else{
    if(environment==='production')throw new Error('Production collector target policy is required');
    for(const family of collectorFamilies)manifest.targets[family]=manifest.targets[family].filter(row=>eligible(family,row));
  }
  return validateCollectorManifest(manifest);
}

export function validateCollectorManifest(manifest) {
  const environment = ownerEnvironment(manifest?.stageId);
  if (!environment || manifest?.format !== `app-health.${environment}-targets.v1`
    || !digestPattern.test(manifest.seedDigest ?? '')) throw new Error('Invalid staging collector manifest');
  for (const family of collectorFamilies) {
    const rows = manifest.targets?.[family]??(['seo-audit','sitemap-inventory'].includes(family)?[]:null);
    if (!Array.isArray(rows) || rows.length > 100 || rows.some(row => {
      if (family === 'domains') return !validHost(row?.domain);
      const url=family==='search'||family==='sitemap-inventory'?row?.surfaceUrl:row?.url;
      if(!/^[a-z0-9][a-z0-9-]{0,99}$/.test(row?.projectId??'')||!url||publicUrl(url)!==url)return true;
      if(family==='performance'&&row.projectId==='portfolio')return true;
      if(family==='seo-audit')return new URL(url).pathname!=='/';
      if(family!=='search')return false;
      if(typeof row.explicit!=='boolean')return true;
      const parsed=new URL(url);
      try{return searchConsoleTarget({id:row.projectId,domains:[parsed.hostname],systems:row.explicit?{searchConsole:{surfaceUrl:url}}:{}})?.surfaceUrl!==url;}catch{return true;}
    }) || new Set(rows.map(row => targetKey(family, row))).size !== rows.length) throw new Error('Invalid staging collector targets');
  }
  if (new TextEncoder().encode(JSON.stringify(manifest)).length > collectorManifestLimit) {
    throw new Error('Staging collector manifest exceeds the download limit');
  }
  return manifest;
}

export function qualifiedCollectorFeed(feed, manifest, now) {
  const finishedAt = canonicalTimestamp(feed?.finishedAt);
  if (!ownerEnvironment(manifest?.stageId) || feed?.format !== collectorObservationFormat(manifest.stageId) || feed.stageId !== manifest.stageId
    || feed.seedDigest !== manifest.seedDigest || !collectorFamilies.includes(feed.family)
    || !Array.isArray(feed.rows) || feed.rows.length > 100 || !finishedAt
    || readingTime(finishedAt) > Date.parse(now) + 5 * 60_000) throw new Error('Invalid staging collector feed');
  const { family } = feed;
  const targets = new Map((manifest.targets[family]??[]).map(row => [targetKey(family, row), row]));
  const attemptProjectId=feed.attemptProjectId;
  const selective=attemptProjectId!==undefined;
  const productionPerformance=family==='performance'&&ownerEnvironment(manifest.stageId)==='production';
  if(selective&&(!productionPerformance||typeof attemptProjectId!=='string'||attemptProjectId==='portfolio'||!targets.has(attemptProjectId)))throw new Error('Invalid selective Lighthouse target');
  if((feed.fullAttempt!==undefined||feed.selectiveAttempts!==undefined||feed.completedCoverage!==undefined)&&(!productionPerformance||feed.attemptCount===undefined))throw new Error('Invalid full-attempt history');
  const seen = new Set();
  const results = {};
  for (const record of feed.rows) {
    const id = targetKey(family, record ?? {});
    const target = targets.get(id);
    const { observedAt } = record ?? {};
    const observed = readingTime(observedAt);
    if (!target || seen.has(id) || !Number.isFinite(observed) || observed > readingTime(finishedAt)
      || selective&&feed.attemptCount===undefined&&id!==attemptProjectId) {
      throw new Error('Invalid staging observation attribution');
    }
    seen.add(id);
    const copy = { ...target, observedAt: canonicalTimestamp(observedAt) };
    if (family === 'domains') {
      if (!numeric(record.rating, 0, 100)) throw new Error('Invalid Domain Rating observation');
      copy.rating = record.rating;
    } else if (family === 'search') {
      const { clicks, impressions, ctr, position, period } = record;
      if (!Number.isSafeInteger(clicks) || !Number.isSafeInteger(impressions) || !numeric(clicks, 0, impressions)
        || !numeric(ctr, 0, 100) || !(position === null || numeric(position, 1, 1_000_000))
        || !samePeriod(period,reportingPeriod(observed))) {
        throw new Error('Invalid Search Console observation');
      }
      const surface = target.explicit ? target.surfaceUrl : new URL(target.surfaceUrl).hostname;
      const property = record.property;
      if (typeof property !== 'string' || property.length > 512
        || !(property.startsWith('sc-domain:') ? validHost(property.slice(10)) : publicUrl(property))) {
        throw new Error('Invalid Search Console property');
      }
      const selected = selectSearchConsoleProperty(surface, [{ siteUrl: property, permissionLevel: 'siteFullUser' }]);
      if (!selected || (record.indexInspection && record.indexInspection.inspectedUrl !== target.surfaceUrl)) {
        throw new Error('Invalid Search Console observation attribution');
      }
      const scope = selected.pageFilter ? `${property} · page:${selected.pageFilter}` : property;
      const providerUrl = searchConsoleProviderUrl(property);
      Object.assign(copy, { clicks, impressions, ctr, position, property, scope, providerUrl, period: { start: period.start, end: period.end } },
        searchDetails(record, period));
    } else if(family==='sitemap-inventory'){
      Object.assign(copy,inventorySummary(target,record));
    } else if(family==='seo-audit'){
      if(record.url!==target.url||typeof record.reachable!=='boolean'||!['pass','fail','warn'].every(key=>Number.isSafeInteger(record[key])&&numeric(record[key],0,15)))throw new Error('Invalid SEO audit observations');
      const failures=new Set(['title','meta-description','canonical','og:title','og:description','og:image','twitter:card','json-ld','h1','h2','img-alt','ssr-leak','broken-links']);
      const warnings=new Set(['title','meta-description','hreflang','json-ld','h1','h2','word-count']);
      const checks=(rows,count,allowed)=>Array.isArray(rows)&&rows.length===count&&new Set(rows).size===rows.length&&rows.every(id=>allowed.has(id));
      if(record.reachable){
        if(record.pass+record.fail+record.warn!==15||!checks(record.failedChecks,record.fail,failures)||!checks(record.warningChecks,record.warn,warnings)
          ||record.failedChecks.some(id=>record.warningChecks.includes(id)))throw new Error('Invalid SEO audit checks');
      }else if(record.pass!==0||record.fail!==1||record.warn!==0||!checks(record.failedChecks,1,new Set(['fetch']))||!checks(record.warningChecks,0,warnings))throw new Error('Invalid SEO audit checks');
      Object.assign(copy,{pass:record.pass,fail:record.fail,warn:record.warn,reachable:record.reachable,failedChecks:record.failedChecks,warningChecks:record.warningChecks});
    } else {
      if (record.url !== target.url) throw new Error('Invalid Lighthouse URL attribution');
      if (typeof record.chromeVersion!=='string'||record.chromeVersion.length>64||typeof record.runnerImage!=='string'
        || !/^\d+\.\d+\.\d+\.\d+$/.test(record.chromeVersion) || !/^[a-z0-9._-]{1,100}$/i.test(record.runnerImage)) {
        throw new Error('Invalid Lighthouse runner provenance');
      }
      Object.assign(copy, { chromeVersion: record.chromeVersion, runnerImage: record.runnerImage });
      for (const preset of ['desktop', 'mobile']) {
        const row = record[preset];
        if (!numeric(row?.score, 0, 100) || !numeric(row?.lcp, 1, 600_000)
          || row?.samples !== PERFORMANCE_TARGET.samplesPerPreset
          || typeof row?.lighthouseVersion!=='string'||row.lighthouseVersion.length>64
          || !/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(row.lighthouseVersion)) {
          throw new Error('Incomplete Lighthouse observation');
        }
        copy[preset] = { score: row.score, lcp: row.lcp, samples: row.samples, lighthouseVersion: row.lighthouseVersion };
      }
    }
    results[id] = copy;
  }
  const resultCount=feed.attemptCount??Object.keys(results).length;
  if(feed.attemptCount!==undefined&&(!Number.isSafeInteger(resultCount)||resultCount<0||resultCount>Object.keys(results).length||!digestPattern.test(feed.attemptDigest??'')))throw new Error('Invalid collector attempt count');
  if(selective&&(resultCount>1||resultCount===1&&!Object.hasOwn(results,attemptProjectId)))throw new Error('Invalid selective Lighthouse count');
  let fullAttempt,selectiveAttempts,completedCoverage;
  if(feed.fullAttempt!==undefined){
    const prior=feed.fullAttempt,priorAt=canonicalTimestamp(prior?.finishedAt);
    if(!priorAt||!Number.isSafeInteger(prior?.resultCount)||prior.resultCount<0||prior.resultCount>targets.size||typeof prior?.attemptDigest!=='string'||!digestPattern.test(prior.attemptDigest)
      ||(selective?readingTime(priorAt)>=readingTime(finishedAt):priorAt!==finishedAt||prior.resultCount!==resultCount||prior.attemptDigest!==feed.attemptDigest))throw new Error('Invalid full Lighthouse attempt history');
    const readings=prior.readings??{};
    if(!readings||typeof readings!=='object'||Array.isArray(readings)||Object.keys(readings).length>prior.resultCount)throw new Error('Invalid full Lighthouse target history');
    for(const [id,observedAt] of Object.entries(readings)){
      const observed=readingTime(observedAt);
      if(!targets.has(id)||!Number.isFinite(observed)||observed>readingTime(priorAt)||readingTime(results[id]?.observedAt)<observed||!Object.hasOwn(results,id))throw new Error('Invalid full Lighthouse target membership');
    }
    fullAttempt={finishedAt:priorAt,resultCount:prior.resultCount,attemptDigest:prior.attemptDigest,readings};
  }
  if(feed.selectiveAttempts!==undefined){
    const supplied=feed.selectiveAttempts;
    if(!supplied||typeof supplied!=='object'||Array.isArray(supplied)||Object.keys(supplied).length>targets.size)throw new Error('Invalid selective Lighthouse history');
    selectiveAttempts={};
    for(const [id,attempt] of Object.entries(supplied)){
      const at=canonicalTimestamp(attempt?.finishedAt);
      if(!targets.has(id)||!at||readingTime(at)>readingTime(finishedAt)||![0,1].includes(attempt?.resultCount)||typeof attempt?.attemptDigest!=='string'||!digestPattern.test(attempt.attemptDigest))throw new Error('Invalid selective Lighthouse receipt');
      const lastSuccessAt=attempt.lastSuccessAt===undefined&&attempt.resultCount===1?at:attempt.lastSuccessAt;
      if(lastSuccessAt!==undefined&&(!canonicalTimestamp(lastSuccessAt)||readingTime(lastSuccessAt)>readingTime(at)||attempt.resultCount===1&&readingTime(lastSuccessAt)!==readingTime(at)))throw new Error('Invalid selective Lighthouse success time');
      const success=attempt.qualifiedSuccess;
      if(success!==undefined){
        const fullAt=readingTime(fullAttempt?.finishedAt),successAt=readingTime(success?.finishedAt),observed=readingTime(success?.observedAt);
        if(!Number.isFinite(fullAt)||!(successAt>fullAt&&successAt-fullAt<=dayMs&&successAt<=readingTime(at))
          ||!(observed>fullAt&&observed<=successAt)||!Object.hasOwn(results,id)||readingTime(results[id].observedAt)<observed)throw new Error('Invalid selective Lighthouse success membership');
      }
      selectiveAttempts[id]={finishedAt:at,resultCount:attempt.resultCount,attemptDigest:attempt.attemptDigest,...(lastSuccessAt?{lastSuccessAt}:{}),...(success?{qualifiedSuccess:success}:{})};
    }
    if(selective&&(!selectiveAttempts[attemptProjectId]||selectiveAttempts[attemptProjectId].finishedAt!==finishedAt||selectiveAttempts[attemptProjectId].resultCount!==resultCount||selectiveAttempts[attemptProjectId].attemptDigest!==feed.attemptDigest))throw new Error('Selective Lighthouse receipt disagrees with its attempt');
  }
  if(feed.completedCoverage!==undefined){
    const supplied=feed.completedCoverage,completedAt=canonicalTimestamp(supplied?.completedAt),oldestObservedAt=canonicalTimestamp(supplied?.oldestObservedAt);
    if(!completedAt||!oldestObservedAt||supplied.targetCount!==targets.size||!targets.size||typeof supplied.recovered!=='boolean'
      ||readingTime(completedAt)>readingTime(finishedAt)||readingTime(oldestObservedAt)>readingTime(completedAt)
      ||readingTime(completedAt)-readingTime(oldestObservedAt)>dayMs+PERFORMANCE_TARGET.portfolioTimeoutMs)throw new Error('Invalid complete Lighthouse cohort history');
    completedCoverage={completedAt,oldestObservedAt,recovered:supplied.recovered,targetCount:targets.size};
  }
  return { family, records: results, targetCount: targets.size, finishedAt, resultCount,...(selective?{attemptProjectId}:{}),...(fullAttempt?{fullAttempt}:{}),...(selectiveAttempts?{selectiveAttempts}:{}),...(completedCoverage?{completedCoverage}:{}) };
}

// The full-run readings and eligible selective successes are server-owned
// attempt membership, independent of the retained observations shown in the UI.
export function completePerformanceCoverage({targetCount,fullAttempt,selectiveAttempts={}}){
  if(!fullAttempt||!targetCount)return null;
  const fullAt=readingTime(fullAttempt.finishedAt);
  const readings=Object.fromEntries(Object.entries(fullAttempt.readings??{}).filter(([,observedAt])=>readingTime(observedAt)>=fullAt-PERFORMANCE_TARGET.portfolioTimeoutMs&&readingTime(observedAt)<=fullAt));
  let completedAt=fullAttempt.finishedAt;
  const recovered=Object.keys(readings).length<targetCount;
  if(recovered){
    for(const [id,{qualifiedSuccess:success}] of Object.entries(selectiveAttempts)){
      if(!success)continue;
      if(!Object.hasOwn(readings,id)||readingTime(success.observedAt)>readingTime(readings[id]))readings[id]=success.observedAt;
      if(readingTime(success.finishedAt)>readingTime(completedAt))completedAt=success.finishedAt;
    }
  }
  if(Object.keys(readings).length!==targetCount)return null;
  const oldestObservedAt=Object.values(readings).sort()[0];
  if(!oldestObservedAt)return null;
  return {completedAt,oldestObservedAt,recovered,targetCount};
}

// Full feeds from the old exchange have no membership metadata. If the actual
// attempt count equals the number of distinct retained rows, every retained
// row necessarily belonged to that attempt. Otherwise membership is unknown.
export function previousPerformanceFullAttempt(previous,document){
  if(!previous||previous.attemptProjectId)return previous?.fullAttempt??null;
  if(previous.fullAttempt)return previous.fullAttempt;
  const readings=Object.keys(previous.records).length===previous.resultCount
    ?Object.fromEntries(Object.entries(previous.records).map(([id,row])=>[id,row.observedAt])):{};
  return {finishedAt:previous.finishedAt,resultCount:previous.resultCount,attemptDigest:document.attemptDigest??snapshotDigest(document),readings};
}

export function performanceAttemptHistory(qualified,previous,previousDocument,attemptDigest){
  const selective=qualified.attemptProjectId,at=qualified.finishedAt;
  const fullAttempt=selective?previousPerformanceFullAttempt(previous,previousDocument):
    {finishedAt:at,resultCount:qualified.resultCount,attemptDigest,readings:Object.fromEntries(Object.entries(qualified.records).map(([id,row])=>[id,row.observedAt]))};
  const selectiveAttempts=Object.fromEntries(Object.entries(previous?.selectiveAttempts??{}).map(([id,attempt])=>[id,selective?attempt:{finishedAt:attempt.finishedAt,resultCount:attempt.resultCount,attemptDigest:attempt.attemptDigest,...(attempt.lastSuccessAt?{lastSuccessAt:attempt.lastSuccessAt}:{})}]));
  if(selective){
    const observedAt=qualified.records[selective]?.observedAt,fullAt=readingTime(fullAttempt?.finishedAt);
    const old=Object.hasOwn(selectiveAttempts,selective)?selectiveAttempts[selective]:null;
    let qualifiedSuccess=old?.qualifiedSuccess;
    const lastSuccessAt=qualified.resultCount===1?at:old?.lastSuccessAt;
    if(qualified.resultCount===1&&Number.isFinite(fullAt)&&readingTime(observedAt)>fullAt&&readingTime(at)-fullAt<=dayMs){
      qualifiedSuccess={finishedAt:at,observedAt};
    }
    selectiveAttempts[selective]={finishedAt:at,resultCount:qualified.resultCount,attemptDigest,...(lastSuccessAt?{lastSuccessAt}:{}),...(qualifiedSuccess?{qualifiedSuccess}:{})};
  }
  const currentCoverage=completePerformanceCoverage({targetCount:qualified.targetCount,fullAttempt,selectiveAttempts});
  const priorCoverage=previous?.completedCoverage??completePerformanceCoverage({targetCount:qualified.targetCount,fullAttempt:previousPerformanceFullAttempt(previous,previousDocument),selectiveAttempts:previous?.selectiveAttempts});
  const completedCoverage=currentCoverage&&(!priorCoverage||readingTime(currentCoverage.completedAt)>=readingTime(priorCoverage.completedAt))?currentCoverage:priorCoverage;
  return {...(fullAttempt?{fullAttempt}:{}),selectiveAttempts,...(completedCoverage?{completedCoverage}:{})};
}

function ratingSeries(points, observedAt, value) {
  const day = observedAt.slice(0, 10);
  const time = readingTime(observedAt);
  if (points.some(point => point.observedAt.slice(0, 10) === day && readingTime(point.observedAt) >= time)) return points;
  return [...points.filter(point => point.observedAt.slice(0, 10) !== day), { observedAt, value }]
    .sort((left, right) => readingTime(left.observedAt) - readingTime(right.observedAt)).slice(-60);
}

export function newerCollectorRecords(current, incoming, family, now=new Date().toISOString()) {
  const changed = Object.entries(incoming).filter(([key,row])=>{
    if(!Object.hasOwn(current,key))return true;
    if(family==='sitemap-inventory'){
      try{qualifyStoredInventorySummary({projectId:row.projectId,surfaceUrl:row.surfaceUrl},current[key],now);}
      catch{return true;}
    }
    return readingTime(row.observedAt)>readingTime(current[key].observedAt)
      &&(family!=='search'||readingTime(row.period?.end)>=readingTime(current[key].period?.end));
  });
  if (family === 'domains') {
    for (const [key, row] of changed) row.series = ratingSeries(current[key]?.series ?? [], row.observedAt, row.rating);
  }
  return changed.length ? { ...current, ...Object.fromEntries(changed) } : null;
}

export function overlayStagingObservations(store, payload, now, geoPolicyDigest, geoProjects, geoSource) {
  const outcomes = { ...payload.outcomes };
  let generatedAt = payload.generatedAt;
  for (const family of collectorFamilies) {
    const records = store.getMetadata(`cloud:staging-observations:${family}`)?.value ?? {};
    if(family==='sitemap-inventory'){
      outcomes.indexCoverage=(outcomes.indexCoverage??[]).map(row=>{
        const target={projectId:row.projectId,surfaceUrl:publicUrl(row.domain)};
        let latest,previous;
        try{latest=qualifyStoredInventorySummary(target,records[targetKey(family,row)],now);}catch{/* Invalid stored exchange cannot supersede qualified evidence. */}
        try{previous=qualifyStoredInventorySummary(target,row.indexCoverage?.hostedInventory,now,{migration:true});}catch{/* Leave immutable source evidence unchanged. */}
        const selected=latest&&(!previous||readingTime(latest.observedAt)>readingTime(previous.observedAt))?latest:previous;
        if(!selected||row.indexCoverage?.state==='no-public-surface'){
          if(!row.indexCoverage?.hostedInventory)return row;
          const {hostedInventory,...indexCoverage}=row.indexCoverage;return {...row,indexCoverage};
        }
        if(readingTime(selected.observedAt)>(readingTime(generatedAt)||0))generatedAt=selected.observedAt;
        return {...row,indexCoverage:{...row.indexCoverage,hostedInventory:{...selected,state:observationFreshness(selected.observedAt,now,EVIDENCE_POLICIES['sitemap-inventory'].maximumAgeMs)==='current'?'fresh':'stale'}}};
      });
      continue;
    }
    if (family !== 'domains' && !Object.keys(records).length) continue;
    const outcomeKey=family==='seo-audit'?'seoAudit':family;
    outcomes[outcomeKey] = (outcomes[outcomeKey] ?? []).map(row => {
      const key = targetKey(family, row);
      const latest = Object.hasOwn(records, key) ? records[key] : null;
      const freshDomain = observedAt => observationFreshness(observedAt, now, EVIDENCE_POLICIES.drank.maximumAgeMs) === 'current' ? 'fresh' : 'stale';
      const base = family === 'domains' && ['fresh', 'stale'].includes(row.status)
        ? { ...row, status: freshDomain(row.observedAt) } : row;
      if (!latest || family==='performance'&&publicUrl(row.url)!==latest.url) return base;
      const { observedAt } = latest;
      const time = readingTime(observedAt);
      const newer = (time > (readingTime(row.observedAt) || 0)||family==='seo-audit'&&publicUrl(row.url)!==latest.url)
        && (family!=='search'||!row.period?.end||readingTime(latest.period?.end)>=readingTime(row.period.end));
      const newerMobile = family === 'performance' && time > (readingTime(row.mobile?.observedAt) || 0);
      if (!newer && !newerMobile) return base;
      if (time > (readingTime(generatedAt) || 0)) generatedAt = observedAt;
      const signal = (label, value) => value === null ? null : { label, value, observedAt };
      if (family === 'domains') {
        const series = (latest.series ?? [{ observedAt, value: latest.rating }]).reduce(
          (series, point) => ratingSeries(series, point.observedAt, point.value),
          row.provider === 'Ahrefs' ? (row.signal?.series ?? []).filter(point => Number.isFinite(readingTime(point.observedAt))) : [],
        );
        return {
          ...row, observedAt, status: freshDomain(observedAt), provider: 'Ahrefs', provenance: 'provider',
          signal: { ...signal('Domain rating', latest.rating), series, history: series.length > 1 ? 'comparable' : 'baseline-only' },
        };
      }
      if (family === 'search') {
        const series = key => latest.dailySeries.map(point => ({ observedAt: `${point.date}T12:00:00.000Z`, value: point[key] }));
        const searchSignal = (key, label) => latest[key] === null ? null : { ...signal(label, latest[key]), series: series(key) };
        return {
          ...row, observedAt, provider: 'google-search-console', provenance: 'provider', period: latest.period,
          scope: latest.scope, providerUrl: latest.providerUrl,
          status: latest.impressions ? 'observed' : 'zero-impressions',
          impressions: searchSignal('impressions', 'Search impressions'), clicks: searchSignal('clicks', 'Search clicks'),
          ctr: searchSignal('ctr', 'Search CTR'), averagePosition: searchSignal('position', 'Search average position'),
          previousPeriod: latest.previousPeriod, indexInspection: latest.indexInspection,
          searchTerms: latest.searchTerms, searchTermSample: latest.searchTermSample,
        };
      }
      if(family==='seo-audit')return {...row,url:latest.url,observedAt,reachable:latest.reachable,checks:latest.pass+latest.fail+latest.warn,
        status:!latest.reachable?'unreachable':latest.fail?'failing':latest.warn?'warnings':'clean',
        provenance:'public-probe',pass:signal('SEO checks passed',latest.pass),fail:signal('SEO checks failed',latest.fail),warn:signal('SEO checks warned',latest.warn),
        failedChecks:latest.failedChecks,warningChecks:latest.warningChecks};
      const lab = (preset, label, prior) => {
        const pendingBatch = readingTime(prior?.pendingBatch?.observedAt) > time ? prior.pendingBatch : null;
        const passes = preset.score >= PERFORMANCE_TARGET.psiScore && preset.lcp <= PERFORMANCE_TARGET.lcpMilliseconds;
        return {
          observedAt, samples: preset.samples, lighthouseVersion: preset.lighthouseVersion, pendingBatch,
          provenanceDetail: `GitHub Actions · ${latest.runnerImage} · Chrome ${latest.chromeVersion}`,
          measurementSource: 'github-actions', chromeVersion: latest.chromeVersion, runnerImage: latest.runnerImage,
          status: pendingBatch ? 'retained' : passes ? 'fast-enough' : 'needs-work',
          psi: signal(`${label}PSI performance`, preset.score), lcp: signal(`${label}PSI LCP`, preset.lcp),
        };
      };
      return { ...row, ...(newer ? lab(latest.desktop, '', row) : {}), mobile: newerMobile ? lab(latest.mobile, 'Mobile ', row.mobile) : row.mobile };
    });
  }
  const ownerGeo=overlayHostedGeo(store,{ ...payload, generatedAt, outcomes },now,geoPolicyDigest,geoProjects);
  return overlayGeoProvider(store,ownerGeo,now,geoPolicyDigest,geoProjects,geoSource);
}

export async function syncStagingCollectorFeed(env) {
  const stageId = env.OWNER_STORE_ID;
  if (env.SITE_HEALTH_WRITER_ROLE === 'staging' && env.SITE_HEALTH_STAGING_COLLECTIONS === '1') {
    if (ownerEnvironment(stageId) !== 'staging') throw new Error('Invalid stage identity');
  } else if (env.SITE_HEALTH_WRITER_ROLE !== 'active' || ownerEnvironment(stageId) !== 'production') return;
  const dashboard = env.DASHBOARD.getByName(stageId);
  const runtime = await dashboard.runtime();
  const seedDigest = hostedCollectorSeed(env, runtime);
  if (!seedDigest) return;
  await dashboard.scheduleJobs();
  if (!env.COLLECTOR_TARGETS || !env.COLLECTOR_EXCHANGE) throw new Error('Staging collector buckets unavailable');
  const projection = (await readEvidence(env.EVIDENCE, runtime.dashboard, 'dashboard')).payload;
  const catalog=(await readEvidence(env.EVIDENCE,runtime.catalog,'catalog')).payload;
  const manifest = buildCollectorManifest(stageId, runtime, projection, catalog);
  const prefix = `collectors/${stageId}/${seedDigest}`;
  const exchange = env.COLLECTOR_EXCHANGE;
  const manifestKey = `collectors/${stageId}/targets.json`;
  const policyDigest=snapshotDigest(manifest);
  const existing=await env.COLLECTOR_TARGETS.head(manifestKey);
  if (existing?.customMetadata?.seed !== seedDigest || existing.customMetadata?.policy !== policyDigest) {
    await env.COLLECTOR_TARGETS.put(manifestKey, JSON.stringify(manifest), { customMetadata: { seed: seedDigest, policy:policyDigest } });
  }
  for (const family of collectorFamilies) {
    if(['seo-audit','sitemap-inventory'].includes(family)&&manifest.targets[family].length===0)continue;
    const object = await exchange.get(`${prefix}/${family}.json`);
    if (!object) continue;
    try {
      if (object.size > collectorFeedLimit) throw new Error('Observation bundle exceeds limit');
      const document = await object.json();
      if(document.family!==family)throw new Error('Observation family mismatch');
      if(family==='sitemap-inventory'&&object.customMetadata?.qualifiedDigest!==snapshotDigest(document))throw new Error('Unverified sitemap inventory summary');
      const feed = qualifiedCollectorFeed(document, manifest, new Date().toISOString());
      if(family==='sitemap-inventory'){const previous=await dashboard.collectorAttempt(seedDigest,family);
        if(previous&&Date.parse(previous)>=Date.parse(feed.finishedAt))continue;
        for(const row of Object.values(feed.records))await verifyInventoryReference(env.EVIDENCE,stageId,seedDigest,row);
      }
      await dashboard.applyStagingCollectorFeed(seedDigest, feed);
    } catch {
      console.warn(`Staging collector feed rejected for ${family}`);
    }
  }
  if(ownerEnvironment(stageId)==='production')await syncUiSourceFeed(env,dashboard,runtime,catalog);
  if(manifest.targets['sitemap-inventory'].length){
    try{await dashboard.pruneInventoryArtifacts(seedDigest);}catch{console.warn('Sitemap inventory retirement deferred');}
  }

}
