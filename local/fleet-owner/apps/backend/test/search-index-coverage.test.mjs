import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { acquireIndexCoverageLock, collectIndexCoverage, coverageTargets, inventorySitemap, importGoogleIndexingReports, summarizeIndexCoverage, urlInCoverageScope } from '../lib/search-index-coverage.mjs';
const now = '2026-10-29T12:00:00Z';
const target = { projectId: 'app', domain: 'example.com', surfaceUrl: 'https://example.com/app/' };
const catalog = { projects: [{ id: 'app', name: 'App', portfolio: { status: 'active' }, domains: ['old.example.com'] }], publicDirectory: { projects: { app: { publicDestinationUrl: target.surfaceUrl } } } };
const xml = urls => `<urlset>${urls.map(url => `<url><loc>${url}</loc></url>`).join('')}</urlset>`;
const fixtureFetch = documents => async (url, options) => { assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error'); return new Response(documents[url] ?? '', { status: Object.hasOwn(documents, url) ? 200 : 404 }); };
const sitemapUrl = 'https://example.com/sitemap.xml';
const docs = { [sitemapUrl]: xml(['https://example.com/app/', 'https://example.com/app/page?x=1', 'https://example.com/other/']) };
const fetchImpl = fixtureFetch(docs);
const chunkedDocuments = count => {
  const documents = {};
  const children = [];
  for (let start = 0; start < count; start += 5000) {
    const child = `https://example.com/sitemap-${start}.xml`;
    children.push(child);
    documents[child] = xml(Array.from({ length: Math.min(5000, count - start) }, (_, i) => `https://example.com/app/page/${start + i}`));
  }
  documents[sitemapUrl] = `<sitemapindex>${children.map(url => `<sitemap><loc>${url}</loc></sitemap>`).join('')}</sitemapindex>`;
  return documents;
};
const googleReport = { ...target, source: 'google-search-console-page-indexing', property: 'sc-domain:example.com', sitemapUrl: 'https://example.com/app/sitemap.xml', reportDate: '2026-10-23', observedAt: now, indexedCount: 3, notIndexedCount: 1, totalKnownCount: 4, sourceUrl: 'https://search.google.com/search-console/index?resource_id=sc-domain%3Aexample.com&pages=SITEMAP&sitemap=https%3A%2F%2Fexample.com%2Fapp%2Fsitemap.xml', reasons: { 'Discovered - currently not indexed': 1 } };
test('current roster uses explicit marketing destination, private surfaces exempt, legacy aliases not duplicated', () => {
  const targets = coverageTargets({ ...catalog, projects: [...catalog.projects, { id: 'private', portfolio: { status: 'active' }, authModel: 'private-authenticated', domains: ['mail.example.com'] }, { id: 'retired', portfolio: { status: 'archived' } }] });
  assert.equal(targets.length, 2); assert.equal(targets[0].surfaceUrl, target.surfaceUrl); assert.equal(targets[1].exemption, 'no-public-surface');
});
test('path and query scope are exact, hostname cannot escape', () => {
  assert.equal(urlInCoverageScope('https://example.com/app?x=1', target.surfaceUrl), true);
  for (const url of ['https://example.com/application/', 'https://evil.example/app/', 'https://example.com.evil.test/app/', 'https://localhost/app/', 'http://example.com/app/']) assert.equal(urlInCoverageScope(url, target.surfaceUrl), false);
});
test('nested sitemap inventory deduplicates, retains failures and truncation', async () => {
  const result = await inventorySitemap(target, { now, fetchImpl: fixtureFetch({ [sitemapUrl]: '<sitemapindex><sitemap><loc>https://example.com/child.xml</loc></sitemap><sitemap><loc>https://evil.test/map.xml</loc></sitemap></sitemapindex>', 'https://example.com/child.xml': xml(['https://example.com/app/', 'https://example.com/app/', 'https://example.com/app/a', 'https://example.com/other']) }), maxUrls: 1 });
  assert.deepEqual(result.urls, ['https://example.com/app/']); assert.equal(result.complete, false); assert.equal(result.truncated, true); assert.equal(result.failures.length, 1);
});
test('default collection inventories 71245 URLs and later weekly refreshes preserve that full denominator', async () => {
  const documents = chunkedDocuments(71245);
  const previous = importGoogleIndexingReports({ catalog, reports: [googleReport] });
  previous.records[0].inspections['https://example.com/app/page/0'] = { state: 'indexed', observedAt: now };
  const first = await collectIndexCoverage({ catalog, previous, now, inventoryOnly: true, fetchImpl: fixtureFetch(documents) });
  const nextDate = '2026-10-30T12:00:00Z';
  const result = await collectIndexCoverage({ catalog, previous: first, now: nextDate, inventoryOnly: true, fetchImpl: fixtureFetch(documents) });
  const record = result.records[0];
  assert.equal(first.records[0].inventory.urls.length, 71245);
  assert.equal(record.inventory.urls.length, 71245);
  assert.equal(record.inventory.complete, true);
  assert.equal(record.inventory.truncated, false);
  assert.equal(record.inventory.observedAt, nextDate);
  assert.equal(record.inventory.sitemaps.length, 16);
  assert.deepEqual(record.googleReports, previous.records[0].googleReports);
  assert.deepEqual(record.inspections, previous.records[0].inspections);
  assert.deepEqual(result.dailyBudget, previous.dailyBudget);
  const summary = summarizeIndexCoverage(record, { now: nextDate });
  assert.equal(summary.total, 71245);
  assert.equal(summary.indexed, 1);
  assert.equal(summary.checked, 1);
  assert.equal(summary.indexedPercentage, null);
  assert.equal(summary.googleReport.totalKnownCount, 4);
  assert.equal(summary.googleReport.reportDate, googleReport.reportDate);
  assert.equal(summary.googleReport.observedAt, new Date(googleReport.observedAt).toISOString());
});
test('default URL ceiling remains bounded and an explicit larger limit can finish the same inventory', async () => {
  const fetchImpl = fixtureFetch(chunkedDocuments(100001));
  const limited = await inventorySitemap(target, { now, fetchImpl });
  assert.equal(limited.urls.length, 100000);
  assert.equal(limited.complete, false);
  assert.equal(limited.truncated, true);
  const full = await inventorySitemap(target, { now, fetchImpl, maxUrls: 100001 });
  assert.equal(full.urls.length, 100001);
  assert.equal(full.complete, true);
  assert.equal(full.truncated, false);
});
test('explicit URL limits reach collection, duplicates at the limit are complete, overflow cannot erase a full cohort', async () => {
  const documents = { [sitemapUrl]: xml(['https://example.com/app/a', 'https://example.com/app/a']) };
  const complete = await collectIndexCoverage({ catalog, now, inventoryOnly: true, maxSitemapUrls: 1, fetchImpl: fixtureFetch(documents) });
  assert.equal(complete.records[0].inventory.complete, true);
  assert.equal(complete.records[0].inventory.urls.length, 1);
  complete.records[0].inspections['https://example.com/app/a'] = { state: 'indexed', observedAt: now };
  const nextDate = '2026-10-30T12:00:00Z';
  const result = await collectIndexCoverage({ catalog, previous: complete, now: nextDate, inventoryOnly: true, maxSitemapUrls: 1,
    fetchImpl: fixtureFetch({ [sitemapUrl]: xml(['https://example.com/app/a', 'https://example.com/app/b']) }) });
  const record = result.records[0];
  assert.deepEqual(record.inventory, complete.records[0].inventory);
  assert.deepEqual(record.inspections, complete.records[0].inspections);
  assert.equal(record.inventoryAttempt.observedAt, nextDate);
  assert.equal(record.inventoryAttempt.complete, false);
  assert.equal(record.inventoryAttempt.truncated, true);
  const summary = summarizeIndexCoverage(record, { now: nextDate });
  assert.equal(summary.truncated, true);
  assert.equal(summary.indexedPercentage, null);
  assert.equal(summary.state, 'unavailable');
});
test('invalid or unbounded inventory limits reject before fetching or changing prior evidence', async () => {
  let requests = 0;
  const fetchImpl = async () => { requests++; throw new Error('Unexpected request'); };
  const previous = importGoogleIndexingReports({ catalog, reports: [googleReport] });
  const retained = structuredClone(previous);
  for (const limit of [0, -1, 1.5, NaN, Infinity, 250001, '10000', null]) {
    await assert.rejects(inventorySitemap(target, { maxUrls: limit, fetchImpl }), /max-sitemap-urls must be an integer from 1 to 250000/);
    await assert.rejects(collectIndexCoverage({ catalog, previous, maxSitemapUrls: limit, fetchImpl, inventoryOnly: true }), /max-sitemap-urls must be an integer from 1 to 250000/);
  }
  assert.equal(requests, 0);
  assert.deepEqual(previous, retained);
});
test('request, depth and byte limits still produce incomplete inventories', async () => {
  const documents = chunkedDocuments(10001);
  for (const limits of [{ maxRequests: 1 }, { maxDepth: 0 }, { maxBytes: 100 }]) {
    const inventory = await inventorySitemap(target, { now, fetchImpl: fixtureFetch(documents), ...limits });
    assert.equal(inventory.complete, false);
    assert.ok(inventory.truncated || inventory.failures.length > 0);
  }
});
test('large inventories retain partial HTTP failures and never imply complete indexing', async () => {
  const documents = chunkedDocuments(12001);
  delete documents['https://example.com/sitemap-10000.xml'];
  const result = await collectIndexCoverage({ catalog, now, inventoryOnly: true, fetchImpl: fixtureFetch(documents) });
  const record = result.records[0];
  assert.equal(record.inventory.urls.length, 10000);
  assert.equal(record.inventory.complete, false);
  assert.equal(record.inventory.truncated, false);
  assert.equal(record.inventory.failures[0].reason, 'HTTP 404');
  assert.equal(summarizeIndexCoverage(record, { now }).indexedPercentage, null);
});
test('inventory CLI forwards explicit limits and its default counts more than 10000 without credentials', () => {
  const directory = mkdtempSync(join(tmpdir(), 'index-coverage-url-limit-'));
  const catalogPath = join(directory, 'catalog.json');
  writeFileSync(catalogPath, JSON.stringify(catalog));
  const script = fileURLToPath(new URL('../scripts/search-index-coverage.mjs', import.meta.url));
  const preload = `globalThis.fetch = async url => new Response(url.endsWith('/robots.txt') ? '' : '<urlset>' + Array.from({length:12001}, (_, i) => '<url><loc>https://example.com/app/page/' + i + '</loc></url>').join('') + '</urlset>');`;
  for (const limit of [null, 2]) {
    const output = join(directory, `inventory-${limit}.json`);
    const command = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(preload)}`, script, '--catalog', catalogPath, '--output', output, '--project', 'app', '--inventory-only', ...(limit === null ? [] : ['--max-sitemap-urls', String(limit)])], { encoding: 'utf8' });
    assert.equal(command.status, 0, command.stderr);
    const record = JSON.parse(readFileSync(output, 'utf8')).records[0];
    assert.equal(record.inventory.urls.length, limit ?? 12001);
    assert.equal(record.inventory.complete, limit === null);
    assert.equal(record.inventory.truncated, limit !== null);
    assert.equal(JSON.parse(command.stdout).records[0].indexedPercentage, null);
  }
  const invalid = spawnSync(process.execPath, [script, '--catalog', join(directory, 'missing.json'), '--inventory-only', '--max-sitemap-urls', '250001'], { encoding: 'utf8' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /max-sitemap-urls must be an integer from 1 to 250000/);
  assert.doesNotMatch(invalid.stderr, /ENOENT/);
});
test('complete percentage requires fresh known outcomes for entire complete inventory', () => {
  const record = { ...target, inventory: { urls: ['a', 'b'], complete: true, observedAt: now }, inspections: { a: { state: 'indexed', observedAt: now }, b: { state: 'not-indexed', observedAt: now } } };
  assert.equal(summarizeIndexCoverage(record, { now }).indexedPercentage, 50);
  record.inspections.b.state = 'unknown'; assert.equal(summarizeIndexCoverage(record, { now }).indexedPercentage, null);
  assert.equal(summarizeIndexCoverage(record, { now }).sampleIndexedPercentage, 100);
  record.inspections = {}; assert.equal(summarizeIndexCoverage(record, { now }).checkedPercentage, 0);
  assert.equal(summarizeIndexCoverage(null).indexed, null);
  record.inventory.urls = []; assert.equal(summarizeIndexCoverage(record, { now }).indexedPercentage, null);
});
test('daily quota reservations, resumable fresh inspection and exact URL provider calls', async () => {
  const calls = []; let checkpoints = 0;
  const inspect = async args => { calls.push(args); return { state: 'indexed', inspectedUrl: args.inspectionUrl }; };
  let result = await collectIndexCoverage({ catalog, now, fetchImpl, maxInspections: 1, properties: [{ siteUrl: 'sc-domain:example.com' }], inspect, onProgress: () => { checkpoints++; } });
  assert.equal(result.dailyBudget['2026-10-29'].total, 1); assert.ok(checkpoints >= 2); assert.equal(calls.length, 1);
  result = await collectIndexCoverage({ catalog, now, fetchImpl, maxInspections: 2, properties: [{ siteUrl: 'sc-domain:example.com' }], inspect, previous: result });
  assert.equal(calls.length, 2); assert.equal(new Set(calls.map(call => call.inspectionUrl)).size, 2);
  assert.equal(summarizeIndexCoverage(result.records[0], { now }).indexedPercentage, 100);
  result.dailyBudget['2026-10-29'].properties['sc-domain:example.com'] = 1800;
  await collectIndexCoverage({ catalog, now: '2026-10-29T23:00:00Z', fetchImpl, maxInspections: 5, maxAgeDays: 0, properties: [{ siteUrl: 'sc-domain:example.com' }], inspect, previous: result });
  assert.equal(calls.length, 2);
});
test('failed refresh preserves old exact cohort and inspections; auth quota stops calls', async () => {
  const previous = await collectIndexCoverage({ catalog, now, fetchImpl, maxInspections: 0, inventoryOnly: true });
  const first = previous.records[0].inventory.urls[0]; previous.records[0].inspections[first] = { state: 'indexed', observedAt: '2026-09-01T00:00:00Z' };
  let calls = 0;
  const result = await collectIndexCoverage({ catalog, previous, now, fetchImpl: fixtureFetch({}), maxInspections: 10, properties: [{ siteUrl: 'sc-domain:example.com' }], inspect: async () => { calls++; return { state: 'unavailable', failureReason: 'Google 429 quota exceeded' }; } });
  assert.equal(calls, 1); assert.equal(result.records[0].inspections[first].state, 'indexed'); assert.equal(result.records[0].inspections[first].lastFailure.state, 'unavailable');
  assert.equal(result.records[0].inventory.urls.length, 2); assert.ok(result.records[0].inventoryAttempt.failures.length); assert.equal(summarizeIndexCoverage(result.records[0], { now }).state, 'stale');
});

test('fresh retained outcomes cannot claim complete after an inventory refresh failure', () => {
  const summary = summarizeIndexCoverage({ inventory: { urls: ['a'], complete: true, observedAt: now }, failure: 'Refresh failed', inspections: { a: { state: 'indexed', observedAt: now } } }, { now });
  assert.equal(summary.indexed, 1); assert.equal(summary.indexedPercentage, null); assert.equal(summary.state, 'unavailable');
  assert.equal(summarizeIndexCoverage({ inventory: { urls: [], complete: false }, inspections: {} }, { now }).total, null);
});

test('one reserved quota unit is one actual provider HTTP request even for transient failure', async () => {
  let requests = 0;
  const result = await collectIndexCoverage({ catalog, now, maxInspections: 1, properties: [{ siteUrl: 'sc-domain:example.com' }], accessToken: 'fixture-token', quotaProject: 'fixture-project', fetchImpl: async (url, options) => {
    if (url.startsWith('https://searchconsole.googleapis.com/')) {
      requests++; assert.equal(options.method, 'POST'); assert.equal(JSON.parse(options.body).inspectionUrl, target.surfaceUrl);
      return new Response(JSON.stringify({ error: { message: 'Temporary failure' } }), { status: 500 });
    }
    return fetchImpl(url, options);
  } });
  assert.equal(requests, 1); assert.equal(result.dailyBudget['2026-10-29'].total, 1);
});

test('fair budget observes every product before large cohorts and respects four concurrent requests', async () => {
  const projects = ['alpha', 'beta', 'gamma', 'delta', 'epsilon'].map(id => ({ id, portfolio: { status: 'active' }, domains: [`${id}.example.com`] }));
  const calls = []; let active = 0; let maximum = 0;
  const result = await collectIndexCoverage({ catalog: { projects }, now, maxInspections: 6, properties: [{ siteUrl: 'sc-domain:example.com' }],
    fetchImpl: async (url, options) => { assert.equal(options.method, 'GET'); return new Response(url.endsWith('/robots.txt') ? '' : xml(Array.from({ length: 50 }, (_, i) => `${new URL(url).origin}/page/${i}`))); },
    inspect: async args => { calls.push(new URL(args.inspectionUrl).hostname); active++; maximum = Math.max(maximum, active); await new Promise(resolve => setTimeout(resolve, 1)); active--; return { state: 'indexed' }; },
  });
  assert.equal(new Set(calls.slice(0, 5)).size, 5); assert.equal(calls.length, 6); assert.ok(maximum <= 4);
  assert.equal(result.dailyBudget['2026-10-29'].properties['sc-domain:example.com'], 6);
});

test('exact sitemap report has its own denominator, dates, zero values and retained history', () => {
  let artifact = importGoogleIndexingReports({ catalog, reports: [googleReport] });
  let summary = summarizeIndexCoverage(artifact.records[0], { now });
  assert.equal(summary.googleReport.indexedCount, 3); assert.equal(summary.googleReport.totalKnownCount, 4); assert.equal(summary.total, null);
  assert.equal(summary.googleReportStale, false);
  artifact = importGoogleIndexingReports({ catalog, previous: artifact, reports: [{ ...googleReport, reportDate: '2026-10-24', indexedCount: 0, notIndexedCount: 4 }] });
  summary = summarizeIndexCoverage(artifact.records[0], { now });
  assert.equal(summary.googleReport.indexedCount, 0); assert.equal(artifact.records[0].googleReports.length, 2);
  assert.equal(summarizeIndexCoverage(artifact.records[0], { now: '2026-11-10T12:00:00Z' }).googleReportStale, true);
});
test('report imports reject mixed projects, shared root path totals and wrong denominator before mutation', () => {
  for (const report of [{ ...googleReport, sourceUrl: 'https://search.google.com/search-console/index?resource_id=sc-domain%3Aexample.com&pages=ALL' }, { ...googleReport, projectId: 'wrong' }, { ...googleReport, surfaceUrl: 'https://other.example.com/' }, { ...googleReport, sitemapUrl: 'https://example.com/sitemap.xml' }, { ...googleReport, totalKnownCount: 5 }, { ...googleReport, property: 'sc-domain:evil.test' }, { ...googleReport, reportDate: '2026-02-31' }]) {
    assert.throws(() => importGoogleIndexingReports({ catalog, reports: [googleReport, report] }));
  }
});
test('inventory refresh retains Google report evidence independently', async () => {
  const previous = importGoogleIndexingReports({ catalog, reports: [googleReport] });
  const artifact = await collectIndexCoverage({ catalog, previous, now, fetchImpl, inventoryOnly: true });
  const summary = summarizeIndexCoverage(artifact.records[0], { now });
  assert.equal(summary.total, 2); assert.equal(summary.googleReport.totalKnownCount, 4); assert.equal(summary.googleReport.indexedCount, 3);
});
test('inventory-only refresh preserves every historical and current inspection budget without initializing a new day', async () => {
  const previous = importGoogleIndexingReports({ catalog, reports: [googleReport] });
  previous.dailyBudget = {
    '2026-10-01': { total: 425, properties: { 'sc-domain:example.com': 400, 'sc-domain:other.test': 25 } },
    '2026-10-29': { total: 1799, properties: { 'sc-domain:example.com': 1799 } },
  };
  const before = structuredClone(previous);
  let inspections = 0;
  const result = await collectIndexCoverage({ catalog, previous, now: '2026-11-08T12:00:00Z', inventoryOnly: true, maxInspections: 10,
    properties: [{ siteUrl: 'sc-domain:example.com' }], fetchImpl, inspect: async () => { inspections++; throw new Error('Unexpected inspection'); } });
  assert.equal(inspections, 0);
  assert.deepEqual(result.dailyBudget, before.dailyBudget);
  assert.deepEqual(result.records[0].googleReports, before.records[0].googleReports);
  assert.deepEqual(previous, before);
  const fresh = await collectIndexCoverage({ catalog, now, inventoryOnly: true, fetchImpl });
  assert.deepEqual(fresh.dailyBudget, {});
  const inspection = await collectIndexCoverage({ catalog, previous, now: '2026-11-08T12:00:00Z', maxInspections: 1,
    properties: [{ siteUrl: 'sc-domain:example.com' }], fetchImpl, inspect: async () => { inspections++; return { state: 'indexed' }; } });
  assert.equal(inspections, 1);
  assert.deepEqual(inspection.dailyBudget, { '2026-11-08': { total: 1, properties: { 'sc-domain:example.com': 1 } } });
});

test('project-scoped report import cannot mutate another product', () => {
  const artifact = importGoogleIndexingReports({ catalog, projectId: 'app', reports: [googleReport, { ...googleReport, projectId: 'unselected' }] });
  assert.equal(artifact.records.length, 1); assert.equal(artifact.records[0].projectId, 'app');
  assert.throws(() => importGoogleIndexingReports({ catalog, projectId: 'missing', reports: [googleReport] }));
});

test('later incomplete inventory replaces an earlier incomplete attempt with its own date and URLs', async () => {
  const documents = urls => ({ [sitemapUrl]: '<sitemapindex><sitemap><loc>https://example.com/child.xml</loc></sitemap><sitemap><loc>https://example.com/missing.xml</loc></sitemap></sitemapindex>', 'https://example.com/child.xml': xml(urls) });
  const previous = await collectIndexCoverage({ catalog, now, inventoryOnly: true, fetchImpl: fixtureFetch(documents(['https://example.com/app/'])) });
  const nextDate = '2026-10-30T12:00:00Z';
  const result = await collectIndexCoverage({ catalog, previous, now: nextDate, inventoryOnly: true, fetchImpl: fixtureFetch(documents(['https://example.com/app/', 'https://example.com/app/later'])) });
  assert.equal(result.records[0].inventory.complete, false); assert.equal(result.records[0].inventory.urls.length, 2);
  assert.equal(result.records[0].inventory.observedAt, nextDate); assert.equal(result.records[0].inventory.failures[0].reason, 'HTTP 404');
});
test('local property budget leaves Google quota headroom for existing collectors', async () => {
  const previous = await collectIndexCoverage({ catalog, now, inventoryOnly: true, fetchImpl });
  previous.dailyBudget['2026-10-29'] = { total: 1799, properties: { 'sc-domain:example.com': 1799 } };
  let requests = 0;
  const result = await collectIndexCoverage({ catalog, previous, now, fetchImpl, maxInspections: 20, properties: [{ siteUrl: 'sc-domain:example.com' }], inspect: async () => { requests++; return { state: 'indexed' }; } });
  assert.equal(requests, 1); assert.equal(result.dailyBudget['2026-10-29'].properties['sc-domain:example.com'], 1800);
  assert.equal(result.budgetPolicy.localPropertyDailyLimit, 1800);
});
test('abort stops queued provider requests, preserves progress, and failures are attempted rather than checked', async () => {
  const controller = new AbortController(); let requests = 0; let progress;
  const result = await collectIndexCoverage({ catalog, now, signal: controller.signal, maxInspections: 10, accessToken: 'fixture', quotaProject: 'fixture', properties: [{ siteUrl: 'sc-domain:example.com' }], onProgress: artifact => { progress = structuredClone(artifact); },
    fetchImpl: async (url, options) => {
      if (!url.startsWith('https://searchconsole.googleapis.com/')) return fetchImpl(url, options);
      requests++;
      return new Promise((resolve, reject) => { options.signal.addEventListener('abort', () => reject(new Error('Interrupted provider request')), { once: true }); setImmediate(() => controller.abort()); });
    } });
  assert.ok(requests > 0 && requests <= 4); assert.equal(progress.records.length, 1);
  const summary = summarizeIndexCoverage(result.records[0], { now });
  assert.equal(summary.checked, 0); assert.equal(summary.attempted, requests); assert.equal(summary.counts.unavailable, requests);
});
test('cooperative lock records its PID, reports active ownership, handles signals and releases only its own lock', () => {
  const output = join(mkdtempSync(join(tmpdir(), 'index-coverage-lock-')), 'latest.json');
  const signals = []; const release = acquireIndexCoverageLock(output, { onInterrupt: signal => signals.push(signal) });
  try {
    assert.equal(JSON.parse(readFileSync(`${output}.lock`, 'utf8')).pid, process.pid);
    assert.throws(() => acquireIndexCoverageLock(output), /still running/);
    process.emit('SIGTERM'); assert.deepEqual(signals, ['SIGTERM']);
  } finally { release(); }
  assert.equal(existsSync(`${output}.lock`), false);
  const resume = acquireIndexCoverageLock(output); resume();
});

test('aborting inventory discovery preserves the entire previous partial record', async () => {
  const previous = await collectIndexCoverage({ catalog, now, inventoryOnly: true, fetchImpl: fixtureFetch({ [sitemapUrl]: '<sitemapindex><sitemap><loc>https://example.com/child.xml</loc></sitemap><sitemap><loc>https://example.com/missing.xml</loc></sitemap></sitemapindex>', 'https://example.com/child.xml': xml(['https://example.com/app/a', 'https://example.com/app/b']) }) });
  const retained = structuredClone(previous.records[0]);
  const controller = new AbortController();
  const result = await collectIndexCoverage({ catalog, previous, now: '2026-10-30T12:00:00Z', inventoryOnly: true, signal: controller.signal,
    fetchImpl: async url => {
      if (url.endsWith('/robots.txt')) return new Response('', { status: 404 });
      controller.abort();
      return new Response(xml(['https://example.com/app/a']));
    } });
  assert.deepEqual(result.records[0], retained);
});

test('reservations use their current Pacific day and observations use the provider response clock', async () => {
  let time = '2026-10-30T06:59:59Z';
  const afterMidnight = '2026-10-30T07:00:01Z';
  const documents = count => fixtureFetch({ [sitemapUrl]: xml(Array.from({ length: count }, (_, i) => `https://example.com/app/${i}`)) });
  let requests = 0;
  let result = await collectIndexCoverage({ catalog, clock: () => time, fetchImpl: documents(6), maxInspections: 6, properties: [{ siteUrl: 'sc-domain:example.com' }], inspect: async () => { requests++; time = afterMidnight; return { state: 'indexed' }; } });
  assert.equal(requests, 6);
  assert.equal(result.dailyBudget['2026-10-29'].properties['sc-domain:example.com'], 4);
  assert.equal(result.dailyBudget['2026-10-30'].properties['sc-domain:example.com'], 2);
  assert.ok(Object.values(result.records[0].inspections).every(row => row.observedAt === afterMidnight));
  time = '2026-10-30T07:10:00Z';
  result = await collectIndexCoverage({ catalog, previous: result, clock: () => time, fetchImpl: documents(7), maxInspections: 1, properties: [{ siteUrl: 'sc-domain:example.com' }], inspect: async () => ({ state: 'indexed' }) });
  assert.equal(result.dailyBudget['2026-10-30'].properties['sc-domain:example.com'], 3);
  assert.equal(result.records[0].inspections['https://example.com/app/6'].observedAt, time);
});

test('a different named sitemap is rejected atomically for an existing project or the same batch', () => {
  const previous = importGoogleIndexingReports({ catalog, reports: [googleReport] });
  const snapshot = JSON.stringify(previous);
  const second = { ...googleReport, sitemapUrl: 'https://example.com/app/blog-sitemap.xml' };
  const source = new URL(second.sourceUrl); source.searchParams.set('sitemap', second.sitemapUrl); second.sourceUrl = source.href;
  assert.throws(() => importGoogleIndexingReports({ catalog, previous, reports: [second] }), /Different named sitemap.*--replace-cohort/);
  assert.equal(JSON.stringify(previous), snapshot);
  assert.throws(() => importGoogleIndexingReports({ catalog, reports: [googleReport, second] }), /Only one named sitemap per product/);
});

function withSitemap(report, sitemapUrl) {
  const sourceUrl = new URL(report.sourceUrl); sourceUrl.searchParams.set('sitemap', sitemapUrl);
  return { ...report, sitemapUrl, sourceUrl: sourceUrl.href };
}
test('a moved canonical surface imports independently while retaining the old surface record', () => {
  const previous = importGoogleIndexingReports({ catalog, reports: [googleReport] });
  const priorRecord = structuredClone(previous.records[0]);
  const movedCatalog = structuredClone(catalog);
  movedCatalog.publicDirectory.projects.app.publicDestinationUrl = 'https://new.example.com/app/';
  const report = { ...withSitemap(googleReport, 'https://new.example.com/app/sitemap.xml'), surfaceUrl: 'https://new.example.com/app/' };
  const result = importGoogleIndexingReports({ catalog: movedCatalog, previous, reports: [report] });
  assert.equal(result.records.length, 2); assert.deepEqual(result.records[0], priorRecord);
  assert.equal(result.records[1].googleReport.sitemapUrl, report.sitemapUrl);
  const unsupported = { ...previous, schema: 'unsupported' };
  const fresh = importGoogleIndexingReports({ catalog, previous: unsupported, reports: [withSitemap(googleReport, 'https://example.com/app/new.xml')] });
  assert.equal(fresh.records.length, 1); assert.equal(fresh.records[0].googleReports.length, 1);
});
test('explicit same-surface replacement retains history and selects only the replacement cohort', () => {
  const previous = importGoogleIndexingReports({ catalog, reports: [googleReport] });
  const replacement = { ...withSitemap(googleReport, 'https://example.com/app/blog.xml'), reportDate: '2026-10-22' };
  const result = importGoogleIndexingReports({ catalog, previous, reports: [replacement], replaceCohortProjectId: 'app' });
  assert.equal(result.records[0].googleReport.sitemapUrl, replacement.sitemapUrl);
  assert.equal(result.records[0].googleReport.reportDate, '2026-10-22'); assert.equal(result.records[0].googleReports.length, 2);
  const snapshot = JSON.stringify(previous);
  assert.throws(() => importGoogleIndexingReports({ catalog, previous, reports: [replacement, withSitemap(googleReport, 'https://example.com/app/third.xml')], replaceCohortProjectId: 'app' }), /Only one named sitemap per product/);
  assert.equal(JSON.stringify(previous), snapshot);
});
test('CLI replacement is import-only and changes no other project or historical report', () => {
  const directory = mkdtempSync(join(tmpdir(), 'index-coverage-replace-'));
  const registry = join(directory, 'registry.json'); const reports = join(directory, 'reports.json'); const output = join(directory, 'latest.json');
  writeFileSync(registry, JSON.stringify(catalog));
  writeFileSync(output, JSON.stringify(importGoogleIndexingReports({ catalog, reports: [googleReport] })));
  const replacement = { ...withSitemap(googleReport, 'https://example.com/app/replacement.xml'), reportDate: '2026-10-22' };
  writeFileSync(reports, JSON.stringify({ records: [replacement] }));
  const script = fileURLToPath(new URL('../scripts/search-index-coverage.mjs', import.meta.url));
  const args = [script, '--registry', registry, '--output', output, '--reports', reports, '--replace-cohort', 'app'];
  const rejected = spawnSync(process.execPath, args, { encoding: 'utf8' });
  assert.notEqual(rejected.status, 0); assert.match(rejected.stderr, /--replace-cohort requires --import-only/);
  const accepted = spawnSync(process.execPath, [...args, '--import-only'], { encoding: 'utf8' });
  assert.equal(accepted.status, 0, accepted.stderr);
  const artifact = JSON.parse(readFileSync(output, 'utf8'));
  assert.equal(artifact.records[0].googleReport.sitemapUrl, replacement.sitemapUrl); assert.equal(artifact.records[0].googleReports.length, 2);
});


test('invalid protocol ancestry, declarations, UTF-8 and page locations cannot replace a complete sitemap',async()=>{
  const previous=await collectIndexCoverage({catalog,now,inventoryOnly:true,fetchImpl:fixtureFetch(docs)});
  const badBytes=Buffer.concat([Buffer.from('<urlset><url><loc>https://example.com/app/'),Buffer.from([255]),Buffer.from('</loc></url></urlset>')]);
  const malformed=[
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url xmlns=""><loc>https://example.com/app/a</loc></url></urlset>',
    '<s:urlset xmlns:s="http://www.sitemaps.org/schemas/sitemap/0.9"><s:url xmlns:s="urn:wrong"><s:loc>https://example.com/app/a</s:loc></s:url></s:urlset>',
    '<s:sitemapindex xmlns:s="http://www.sitemaps.org/schemas/sitemap/0.9"><s:sitemap xmlns:s="urn:wrong"><s:loc>https://example.com/sitemap.xml</s:loc></s:sitemap></s:sitemapindex>',
    '<urlset xmlns:x="http://www.w3.org/2000/xmlns/"/>','<urlset xmlns:x="http://www.w3.org/XML/1998/namespace"/>','<urlset xmlns="http://www.w3.org/XML/1998/namespace"/>',
    '<urlset><url><loc>https://example.com/app/a</loc><url><loc>https://example.com/app/b</loc></url></url></urlset>',
    '<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><sitemap xmlns=""><loc>https://example.com/sitemap.xml</loc></sitemap></sitemapindex>',
    '<sitemapindex><sitemap><loc>https://example.com/sitemap.xml</loc><sitemap><loc>https://example.com/other.xml</loc></sitemap></sitemap></sitemapindex>',
    '<?xml broken?><urlset/>','<?xml version="1.0" encoding="UTF-16"?><urlset/>',badBytes,
    xml(['https://example.com/app/a','not-a-url']),xml(['https://example.com/app/%zz']),xml(['https:example.com/app/a']),
  ];
  for(const document of malformed){
    const refreshed=await collectIndexCoverage({catalog,previous,now:'2026-10-30T12:00:00Z',inventoryOnly:true,fetchImpl:fixtureFetch({[sitemapUrl]:document})});
    assert.equal(refreshed.records[0].inventoryAttempt.complete,false);assert.deepEqual(refreshed.records[0].inventory,previous.records[0].inventory);
  }
  const scoped=await inventorySitemap(target,{now,fetchImpl:fixtureFetch({[sitemapUrl]:'<?xml version="1.0" encoding="utf-8" standalone="yes"?>'+xml(['https://example.com/app/a','https://example.com/elsewhere','https://unrelated.example/app/a','http://example.com/app/a'])})});
  assert.equal(scoped.complete,true);assert.deepEqual(scoped.urls,['https://example.com/app/a']);
});


test('robots discovery preserves readable custom directives and rejected locations cannot expose embedded values',async()=>{
  const custom='https://example.com/custom.xml',robots='https://example.com/robots.txt';
  const encodedRobots=newline=>Buffer.concat([Buffer.from('# comment '),Buffer.from([255]),Buffer.from(`${newline}Sitemap: ${custom}${newline}`)]);
  for(const newline of ['\n','\r\n','\r']){
    const good=await inventorySitemap(target,{now,fetchImpl:fixtureFetch({[robots]:encodedRobots(newline),[custom]:xml(['https://example.com/app/a']),[sitemapUrl]:xml([])})});
    assert.equal(good.complete,true);assert.deepEqual(good.urls,['https://example.com/app/a']);assert.deepEqual(good.sitemaps,[custom]);
  }
  const robotsBytes=encodedRobots('\n');
  const ambiguous=Buffer.concat([Buffer.from('Sitem'),Buffer.from([255]),Buffer.from(`p: ${custom}`)]);
  const previous=await collectIndexCoverage({catalog,now,inventoryOnly:true,fetchImpl:fixtureFetch({[robots]:robotsBytes,[custom]:xml(['https://example.com/app/a'])})});
  const nextDate='2026-10-30T12:00:00Z';
  const failed=await collectIndexCoverage({catalog,previous,now:nextDate,inventoryOnly:true,fetchImpl:fixtureFetch({[robots]:ambiguous,[sitemapUrl]:xml([])})});
  assert.equal(failed.records[0].inventoryAttempt.complete,false);assert.deepEqual(failed.records[0].inventory,previous.records[0].inventory);
  const rejected=await inventorySitemap(target,{now,fetchImpl:fixtureFetch({[sitemapUrl]:xml(['https://credential-user:credential-password@example.com/app/?private-marker=123'])})});
  assert.equal(rejected.complete,false);assert.equal(rejected.failures[0].url,sitemapUrl);assert.doesNotMatch(JSON.stringify(rejected.failures),/credential-user|credential-password|private-marker/);
});
