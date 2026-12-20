#!/usr/bin/env node
import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import {
  collectorFamilies, boundedCollectorBatch, collectorObservationFormat, qualifiedCollectorFeed, validateCollectorManifest,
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

export { boundedCollectorBatch as boundedStagingBatch };

export function summarizePerformanceRuns(runs) {
  const result = {};
  for (const [property, preset] of [['desktop', 'desktop'], ['mobile', 'mobile-mid']]) {
    const cohort = runs.filter(run => run.preset === preset);
    if (cohort.length !== PERFORMANCE_TARGET.samplesPerPreset
      || cohort.some(run => !Number.isFinite(run.performance_score) || run.performance_score < 0 || run.performance_score > 100
        || !Number.isFinite(run.lcp) || run.lcp < 1 || run.lcp>600_000 || typeof run.lighthouse_version!=='string'||run.lighthouse_version.length>64||!/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(run.lighthouse_version)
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

export function retryPerformanceTargets(targets,measure,deadline,now=Date.now) {
  const readings=[];
  let pending=targets;
  for(let pass=0;pass<2&&pending.length;pass++){
    const failed=[];
    for(const target of pending){
      const remaining=deadline-now();
      if(remaining<=0)return readings;
      const result=measure(target,remaining);
      if(result?.stop)return readings;
      if(result)readings.push(result);else failed.push(target);
    }
    pending=failed;
  }
  return readings;
}

export function selectedPerformanceTargets(manifest,projectId){
  const targets=manifest.targets.performance;
  if(!projectId)return targets;
  if(!manifest.stageId.startsWith('production-')||typeof projectId!=='string')throw new Error('Invalid Lighthouse retry identity');
  const selected=targets.filter(target=>target.projectId===projectId);
  if(selected.length!==1)throw new Error('Unknown canonical Lighthouse project');
  return selected;
}

export function measurePerformance(targets, env, { stdio = 'ignore' } = {}) {
  if (!env.PSI_SWARM_ROOT || !env.CHROME_PATH) throw new Error('Lighthouse runtime unavailable');
  const browserVersion = spawnSync(env.CHROME_PATH, ['--version'], { encoding: 'utf8', timeout: 5000 });
  const chromeVersion = browserVersion.stdout?.match(/\b\d+\.\d+\.\d+\.\d+\b/)?.[0];
  if (browserVersion.status !== 0 || !chromeVersion) throw new Error('Chrome version unavailable');
  const runnerImage = [env.ImageOS, env.ImageVersion].filter(Boolean).join('-') || 'local';
  if(!/^[a-z0-9._-]{1,100}$/i.test(runnerImage))throw new Error('Lighthouse runner image unavailable');
  const root = resolve(env.PSI_SWARM_ROOT);
  const deadline = Date.now() + PERFORMANCE_TARGET.portfolioTimeoutMs;
  return retryPerformanceTargets(targets,(target,remaining)=>{
    const tag = `fleet-staging-${randomUUID()}`;
    const command = spawnSync(process.execPath, [
      '--import', new URL('./mark-lighthouse-traffic.mjs', import.meta.url).href,
      join(root, 'cli/dist/cli.js'), 'run', target.url, '--runs', String(PERFORMANCE_TARGET.samplesPerPreset),
      '--parallel', '1', '--presets', PERFORMANCE_TARGET.presets.join(','), '--tag', tag,
      '--no-suggest', '--no-crux', '--no-ahrefs', '--no-insight', '--no-diagnose',
    ], {
      cwd: root, timeout: Math.min(PERFORMANCE_TARGET.targetTimeoutMs, remaining), stdio, killSignal: 'SIGINT',
      env: { PATH: env.PATH, HOME: homedir(), CHROME_PATH: env.CHROME_PATH, TERM: 'dumb', TZ: 'UTC' },
    });
    if (command.error?.code === 'ETIMEDOUT') return null;
    if (command.error) return {stop:true};
    if (command.status !== 0) return null;
    let db;
    try {
      db = new DatabaseSync(join(homedir(), '.psi-swarm', 'history.db'), { readOnly: true });
      const runs = db.prepare('SELECT preset, performance_score, lcp, lighthouse_version FROM runs WHERE tag = ? AND error IS NULL').all(tag);
      const summary = summarizePerformanceRuns(runs);
      return summary?{ ...target, ...summary, chromeVersion, runnerImage, observedAt: new Date().toISOString() }:null;
    } catch { return null; }
    finally { db?.close(); }
  },deadline);
}

export function seoAuditObservation(output,target,observedAt,parseAudit){
  const lines=output.split(/\r?\n/),summary=lines.lastIndexOf('===== SUMMARY =====');
  const totals=summary>=0&&lines[summary+1]==='  1 pages audited'?lines[summary+2]?.match(/^  (\d+) checks passed, (\d+) failed, (\d+) warnings$/):null;
  if(!totals)throw new Error('Unqualified SEO audit summary');
  const checkNames=new Set(['fetch','title','meta-description','canonical','og:title','og:description','og:image','twitter:card','hreflang','json-ld','h1','h2','img-alt','word-count','ssr-leak','broken-links','robots.txt','sitemap-ref','sitemap-coverage','crawler-contract']);
  const records=lines.slice(0,summary).flatMap(line=>{const match=line.match(/^  ([a-z][a-z0-9.:-]*)\s+(PASS|FAIL|WARN)(?:\s|$)/);return match&&checkNames.has(match[1])?[{id:match[1],state:match[2]}]:[];});
  const counts=['PASS','FAIL','WARN'].map(state=>records.filter(row=>row.state===state).length);
  if(counts.some((count,index)=>count!==Number(totals[index+1])))throw new Error('SEO audit transcript counts disagree');
  const clean=[...records.map(row=>`  ${row.id} ${row.state}`),lines[summary+2]].join('\n');
  const parsed=parseAudit(clean,{projectId:target.projectId,url:target.url,auditedAt:observedAt});
  const checks=state=>[...new Set(records.filter(row=>row.state===state).map(row=>row.id))];
  return {...target,observedAt,pass:parsed.pass,fail:parsed.fail,warn:parsed.warn,reachable:!checks('FAIL').includes('fetch'),failedChecks:checks('FAIL'),warningChecks:checks('WARN')};
}
export function qualifyCollectedSeoRows(feed,rows,manifest,now){
  const qualified=[];
  for(const row of rows){try{qualifiedCollectorFeed({...feed,rows:[row]},manifest,now);qualified.push(row);}catch{/* Keep distinct successful targets in a partial run. */}}
  return qualified;
}

async function seoAudit(targets,env){
  const root=env.FLEET_SEO_AUDIT_ROOT;
  if(!root)throw new Error('Pinned SEO audit source unavailable');
  const script=join(root,'tooling/skills/seo-audit/scripts/seo-audit.sh');
  const parser=await import(pathToFileURL(join(root,'tooling/skills/seo-audit/scripts/seo-audit-fleet.mjs')).href);
  const run=promisify(execFile),wrapper=fileURLToPath(new URL('./seo-audit-curl.mjs',import.meta.url));
  const results=[];
  for(let start=0;start<targets.length;start+=4){
    const batch=await Promise.all(targets.slice(start,start+4).map(async target=>{
      const temp=await mkdtemp(join(tmpdir(),'fleet-seo-audit-')),curl=join(temp,'curl'),counter=join(temp,'requests'),responses=join(temp,'responses'),limit=join(temp,'limit');
      try{
        await copyFile(wrapper,curl);await chmod(curl,0o700);await writeFile(counter,'0',{mode:0o600});await writeFile(responses,'0',{mode:0o600});await writeFile(limit,'0',{mode:0o600});
        const observedAt=new Date().toISOString();let output;
        try{const result=await run('bash',[script,target.url],{cwd:root,env:{PATH:`${temp}:${env.PATH}`,LANG:'C',FLEET_SEO_AUDIT_HOST:new URL(target.url).hostname,FLEET_SEO_AUDIT_COUNTER:counter,FLEET_SEO_AUDIT_RESPONSES:responses,FLEET_SEO_AUDIT_LIMIT:limit},timeout:180_000,maxBuffer:2*1024*1024});output=result.stdout+result.stderr;}
        catch(error){if(error.killed||error.signal||error.code==='ERR_CHILD_PROCESS_STDIO_MAXBUFFER')return null;output=(error.stdout??'')+(error.stderr??'');}
        const measured=Number(await readFile(responses,'utf8')),requests=Number(await readFile(counter,'utf8'));
        if(!Number.isSafeInteger(measured)||!Number.isSafeInteger(requests)||measured<1||requests<measured||await readFile(limit,'utf8')!=='0')return null;
        return seoAuditObservation(output,target,observedAt,parser.parseSeoAuditOutput);
      }catch{return null;}
      finally{await unlink(curl).catch(()=>{});await unlink(counter).catch(()=>{});await unlink(responses).catch(()=>{});await unlink(limit).catch(()=>{});await rmdir(temp).catch(()=>{});}
    }));
    results.push(...batch.filter(Boolean));
  }
  return results;
}

async function main([family, input, output], env) {
  if (!collectorFamilies.includes(family) || !input || !output) throw new Error('Invalid collector invocation');
  const manifest = validateCollectorManifest(JSON.parse(await readFile(input, 'utf8')));
  if (manifest.stageId !== env.FLEET_STAGE_ID) throw new Error('Staging identity mismatch');
  const projectId=family==='performance'?env.FLEET_PERFORMANCE_PROJECT_ID:undefined;
  const targets = family==='performance'?selectedPerformanceTargets(manifest,projectId):manifest.targets[family];
  const feed = { ...(projectId?{attemptProjectId:projectId}:{}),format: collectorObservationFormat(manifest.stageId), stageId: manifest.stageId, seedDigest: manifest.seedDigest, family };
  let qualified;
  try {
    let rows = targets.length ? await { domains, search, performance: measurePerformance,'seo-audit':seoAudit }[family](targets, env) : [];
    feed.finishedAt = new Date().toISOString();
    if(['seo-audit','performance'].includes(family))rows=qualifyCollectedSeoRows(feed,rows,manifest,feed.finishedAt);
    qualified = qualifiedCollectorFeed({ ...feed, rows }, manifest, feed.finishedAt);
  } catch {
    feed.finishedAt = new Date().toISOString();
    qualified = qualifiedCollectorFeed({ ...feed, rows: [] }, manifest, feed.finishedAt);
  }
  const { count: resultCount, encoded } = boundedCollectorBatch(feed, Object.values(qualified.records));
  await writeFile(output, encoded, { flag: 'wx', mode: 0o600 });
  console.log(`Collected ${resultCount} of ${targets.length} canonical targets`);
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
