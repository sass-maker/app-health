#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  collectorFamilies, collectorFeedLimit, collectorObservationFormat, qualifiedCollectorFeed, validateCollectorManifest,
} from '../apps/backend/cloudflare/staging-collector-feed.mjs';
import { collectDomainRatings, readDomainRatingHistory } from '../apps/backend/lib/domain-rating-collector.mjs';
import { collectSearchConsoleOutcomes } from '../apps/backend/lib/search-console.mjs';
import { PERFORMANCE_TARGET } from '../apps/backend/lib/dashboard-backend/performance-policy.mjs';

const fetchWithoutRedirect = (url, options) => fetch(url, { ...options, redirect: 'error' });

async function domains(targets, env) {
  if (!env.AHREFS_PUBLIC_API_KEY) throw new Error('Ahrefs authentication unavailable');
  const temporary = await mkdtemp(join(tmpdir(), 'fleet-domain-rating-'));
  const historyPath = join(temporary, 'history.json');
  try {
    try {
      await collectDomainRatings({
        targets: targets.map(row => row.domain), historyPath, apiKey: env.AHREFS_PUBLIC_API_KEY,
        fetchImpl: fetchWithoutRedirect,
      });
    } catch (error) {
      if (error.code !== 'AHREFS_PARTIAL_RESPONSE') throw error;
    }
    const { domains: results } = await readDomainRatingHistory(historyPath);
    return Object.entries(results).map(([domain, record]) => {
      const sample = record.history.at(-1);
      return { domain, rating: sample.dr, observedAt: new Date(sample.ts).toISOString() };
    });
  } finally {
    await unlink(historyPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(temporary);
  }
}

async function search(targets, env) {
  if (!env.SEARCH_CONSOLE_ACCESS_TOKEN || !env.SEARCH_CONSOLE_QUOTA_PROJECT) throw new Error('Search Console authentication unavailable');
  const projects = targets.map(target => target.explicit
    ? { id: target.projectId, systems: { searchConsole: { surfaceUrl: target.surfaceUrl } } }
    : { id: target.projectId, domains: [new URL(target.surfaceUrl).hostname] });
  const { bundle } = await collectSearchConsoleOutcomes({
    projects, accessToken: env.SEARCH_CONSOLE_ACCESS_TOKEN, quotaProject: env.SEARCH_CONSOLE_QUOTA_PROJECT,
    fetchImpl: fetchWithoutRedirect, retainPartial: true,
  });
  return bundle.observations.map(row => {
    const metrics = new Map(row.metrics.map(metric => [metric.label, metric.value]));
    return {
      projectId: row.projectId, surfaceUrl: row.indexInspection.inspectedUrl, observedAt: row.observedAt, period: row.period,
      impressions: metrics.get('Search impressions'), clicks: metrics.get('Search clicks'),
      ctr: metrics.get('Search CTR'), position: metrics.get('Search average position') ?? null,
      dailySeries: row.dailySeries, searchTerms: row.searchTerms.map(term => ({ ...term, query: term.query.slice(0, 256) })),
      indexInspection: row.indexInspection, searchTermSample: row.searchTermSample, previousPeriod: row.previousPeriod,
      property: row.scope.split(' · page:')[0],
    };
  });
}

function median(values) {
  const sorted = values.toSorted((left, right) => left - right);
  return sorted[Math.floor(sorted.length / 2)];
}

export function boundedStagingBatch(feed, records) {
  const overhead = Buffer.byteLength(JSON.stringify({ ...feed, rows: [] }));
  if(feed.family==='search'){
    // Every target's comparable core window comes before variable-size details.
    const accepted=records.map(row=>({...row,dailySeries:[],searchTerms:[],indexInspection:null,
      searchTermSample:row.searchTermSample?{...row.searchTermSample,retainedRows:0}:null}));
    let bytes=Buffer.byteLength(JSON.stringify({...feed,rows:accepted}));
    if(bytes>collectorFeedLimit)throw new Error('Core Search Console observations exceed the feed bound');
    for(const fields of [['indexInspection'],['dailySeries'],['searchTerms','searchTermSample']]){
      for(let index=0;index<accepted.length;index++){
        const previous=accepted[index];
        const next={...previous,...Object.fromEntries(fields.map(field=>[field,records[index][field]]))};
        const delta=Buffer.byteLength(JSON.stringify(next))-Buffer.byteLength(JSON.stringify(previous));
        if(bytes+delta<=collectorFeedLimit){accepted[index]=next;bytes+=delta;}
      }
    }
    return {count:accepted.length,encoded:JSON.stringify({...feed,rows:accepted})};
  }
  const accepted = [];
  let bytes = overhead;
  for (const row of records) {
    const rowBytes = Buffer.byteLength(JSON.stringify(row)) + (accepted.length ? 1 : 0);
    if (bytes + rowBytes > collectorFeedLimit) continue;
    accepted.push(row);
    bytes += rowBytes;
  }
  return { count: accepted.length, encoded: JSON.stringify({ ...feed, rows: accepted }) };
}

export function summarizePerformanceRuns(runs) {
  const result = {};
  for (const [property, preset] of [['desktop', 'desktop'], ['mobile', 'mobile-mid']]) {
    const cohort = runs.filter(run => run.preset === preset);
    if (cohort.length !== PERFORMANCE_TARGET.samplesPerPreset
      || cohort.some(run => !Number.isFinite(run.performance_score) || run.performance_score < 0 || run.performance_score > 100
        || !Number.isFinite(run.lcp) || run.lcp <= 0 || !run.lighthouse_version
        || run.lighthouse_version !== cohort[0].lighthouse_version)) return null;
    result[property] = {
      score: median(cohort.map(run => run.performance_score)),
      lcp: median(cohort.map(run => run.lcp)),
      samples: cohort.length,
      lighthouseVersion: cohort[0].lighthouse_version,
    };
  }
  return result;
}

export function measurePerformance(targets, env, { stdio = 'ignore' } = {}) {
  if (!env.PSI_SWARM_ROOT || !env.CHROME_PATH) throw new Error('Lighthouse runtime unavailable');
  const browserVersion = spawnSync(env.CHROME_PATH, ['--version'], { encoding: 'utf8', timeout: 5000 });
  const chromeVersion = browserVersion.stdout?.match(/\b\d+\.\d+\.\d+\.\d+\b/)?.[0];
  if (browserVersion.status !== 0 || !chromeVersion) throw new Error('Chrome version unavailable');
  const runnerImage = [env.ImageOS, env.ImageVersion].filter(Boolean).join('-') || 'local';
  const root = resolve(env.PSI_SWARM_ROOT);
  const deadline = Date.now() + PERFORMANCE_TARGET.portfolioTimeoutMs;
  const readings = [];
  for (const target of targets) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const tag = `fleet-staging-${randomUUID()}`;
    const command = spawnSync(process.execPath, [
      join(root, 'cli/dist/cli.js'), 'run', target.url, '--runs', String(PERFORMANCE_TARGET.samplesPerPreset),
      '--parallel', '1', '--presets', PERFORMANCE_TARGET.presets.join(','), '--tag', tag,
      '--no-suggest', '--no-crux', '--no-ahrefs', '--no-insight', '--no-diagnose',
    ], {
      cwd: root, timeout: Math.min(PERFORMANCE_TARGET.targetTimeoutMs, remaining), stdio, killSignal: 'SIGINT',
      env: { PATH: env.PATH, HOME: homedir(), CHROME_PATH: env.CHROME_PATH, TERM: 'dumb', TZ: 'UTC' },
    });
    if (command.error?.code === 'ETIMEDOUT') continue;
    if (command.error) break;
    if (command.status !== 0) continue;
    const db = new DatabaseSync(join(homedir(), '.psi-swarm', 'history.db'), { readOnly: true });
    try {
      const runs = db.prepare('SELECT preset, performance_score, lcp, lighthouse_version FROM runs WHERE tag = ? AND error IS NULL').all(tag);
      const summary = summarizePerformanceRuns(runs);
      if (summary) readings.push({ ...target, ...summary, chromeVersion, runnerImage, observedAt: new Date().toISOString() });
    } finally {
      db.close();
    }
  }
  return readings;
}

async function main([family, input, output], env) {
  if (!collectorFamilies.includes(family) || !input || !output) throw new Error('Invalid collector invocation');
  const manifest = validateCollectorManifest(JSON.parse(await readFile(input, 'utf8')));
  if (manifest.stageId !== env.FLEET_STAGE_ID) throw new Error('Staging identity mismatch');
  const targets = manifest.targets[family];
  const feed = { format: collectorObservationFormat(manifest.stageId), stageId: manifest.stageId, seedDigest: manifest.seedDigest, family };
  let qualified;
  try {
    const rows = targets.length ? await { domains, search, performance: measurePerformance }[family](targets, env) : [];
    feed.finishedAt = new Date().toISOString();
    qualified = qualifiedCollectorFeed({ ...feed, rows }, manifest, feed.finishedAt);
  } catch {
    feed.finishedAt = new Date().toISOString();
    qualified = qualifiedCollectorFeed({ ...feed, rows: [] }, manifest, feed.finishedAt);
  }
  const { count: resultCount, encoded } = boundedStagingBatch(feed, Object.values(qualified.records));
  await writeFile(output, encoded, { flag: 'wx', mode: 0o600 });
  console.log(`Collected ${resultCount} of ${targets.length} staging targets`);
  if (resultCount < targets.length) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main(process.argv.slice(2), process.env);
  } catch {
    // GitHub logs are public. Provider errors and private target identifiers stay off the log.
    console.error('The staging collector failed before publishing a qualified batch.');
    process.exitCode = 1;
  }
}
