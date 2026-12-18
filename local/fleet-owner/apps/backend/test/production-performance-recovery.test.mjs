import test from 'node:test';
import assert from 'node:assert/strict';
import { qualifiedCollectorFeed,recoveredPerformanceCoverage } from '../cloudflare/staging-collector-feed.mjs';
import { selectedPerformanceTargets,retryPerformanceTargets } from '../../../scripts/run-staging-collector.mjs';

const fullAt='2026-12-18T10:00:00.000Z',retryAt='2026-12-18T12:00:00.000Z';
const targets=[{projectId:'a',url:'https://a.example/'},{projectId:'b',url:'https://b.example/'}];
const preset={score:98,lcp:1200,samples:5,lighthouseVersion:'13.0.0'};
const manifest={stageId:'production-fixture',seedDigest:'a'.repeat(64),targets:{performance:targets}};
const row=(target,observedAt)=>({...target,observedAt,chromeVersion:'148.0.0.0',runnerImage:'ubuntu24-fixture',desktop:preset,mobile:preset});
const observed=row(targets[0],fullAt),retry=row(targets[1],retryAt);
const fullAttempt={finishedAt:fullAt,resultCount:1,attemptDigest:'b'.repeat(64)};
const selective={format:'app-health.production-observations.v1',stageId:manifest.stageId,seedDigest:manifest.seedDigest,family:'performance',finishedAt:retryAt,attemptProjectId:'b',rows:[retry]};
const stored={...selective,rows:[observed,retry],attemptCount:1,attemptDigest:'c'.repeat(64),fullAttempt};

test('selective collection uses exactly one canonical target and retries missing targets only inside the original time budget',()=>{
  assert.deepEqual(selectedPerformanceTargets(manifest,''),targets);
  assert.deepEqual(selectedPerformanceTargets(manifest,'b'),[targets[1]]);
  assert.throws(()=>selectedPerformanceTargets(manifest,' b'));
  assert.throws(()=>selectedPerformanceTargets({...manifest,stageId:'staging-fixture'},'b'));
  const calls=[];
  const records=retryPerformanceTargets(targets,target=>{calls.push(target.projectId);return target.projectId==='b'&&calls.filter(id=>id==='b').length===1?null:target;},1000,()=>0);
  assert.deepEqual(calls,['a','b','b']);assert.deepEqual(records,targets);
  let now=0;const timed=retryPerformanceTargets(targets,target=>{now=1001;return target;},1000,()=>now);
  assert.deepEqual(timed,[targets[0]]);
});

test('only a server-merged selective feed may carry other qualified rows and full-attempt history',()=>{
  assert.equal(qualifiedCollectorFeed(selective,manifest,retryAt).resultCount,1);
  assert.throws(()=>qualifiedCollectorFeed({...selective,rows:[observed,retry]},manifest,retryAt));
  assert.throws(()=>qualifiedCollectorFeed({...selective,rows:[observed]},manifest,retryAt));
  assert.throws(()=>qualifiedCollectorFeed({...selective,attemptProjectId:'unknown'},manifest,retryAt));
  assert.throws(()=>qualifiedCollectorFeed({...selective,fullAttempt},manifest,retryAt));
  assert.throws(()=>qualifiedCollectorFeed({...stored,attemptCount:2},manifest,retryAt));
  assert.throws(()=>qualifiedCollectorFeed({...stored,rows:[observed]},manifest,retryAt));
  assert.throws(()=>qualifiedCollectorFeed({...stored,fullAttempt:{...fullAttempt,finishedAt:retryAt}},manifest,retryAt));
  const qualified=qualifiedCollectorFeed(stored,manifest,retryAt);
  assert.deepEqual(qualified.fullAttempt,fullAttempt);assert.equal(qualified.resultCount,1);assert.equal(qualified.targetCount,2);
  assert.equal(recoveredPerformanceCoverage(qualified,fullAttempt),true);
  const failed=qualifiedCollectorFeed({...stored,attemptCount:0,rows:[observed]},manifest,retryAt);
  assert.equal(recoveredPerformanceCoverage(failed,fullAttempt),false);
  const historical=qualifiedCollectorFeed({...stored,rows:[row(targets[0],'2026-12-17T10:00:00.000Z'),retry]},manifest,retryAt);
  assert.equal(recoveredPerformanceCoverage(historical,fullAttempt),false);
  const late='2026-12-19T12:00:00.000Z';
  const delayed=qualifiedCollectorFeed({...stored,finishedAt:late,rows:[observed,row(targets[1],late)]},manifest,late);
  assert.equal(recoveredPerformanceCoverage(delayed,fullAttempt),false);
  assert.equal(recoveredPerformanceCoverage({...qualified,records:{a:observed,b:row(targets[1],fullAt)}},fullAttempt),false);
});
