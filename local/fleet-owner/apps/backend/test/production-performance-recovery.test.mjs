import test from 'node:test';
import assert from 'node:assert/strict';
import { qualifiedCollectorFeed,completePerformanceCoverage,performanceAttemptHistory,validateCollectorManifest } from '../cloudflare/staging-collector-feed.mjs';
import { buildEvidenceEnvelope } from '../lib/dashboard-backend/evidence-freshness.mjs';
import { selectedPerformanceTargets,retryPerformanceTargets,summarizePerformanceRuns } from '../../../scripts/run-staging-collector.mjs';

const fullAt='2026-12-18T10:00:00.000Z',retryAt='2026-12-18T12:00:00.000Z';
const targets=[{projectId:'a',url:'https://a.example/'},{projectId:'b',url:'https://b.example/'}];
const preset={score:98,lcp:1200,samples:5,lighthouseVersion:'13.0.0'};
const manifest={stageId:'production-fixture',seedDigest:'a'.repeat(64),targets:{performance:targets}};
const row=(target,observedAt)=>({...target,observedAt,chromeVersion:'148.0.0.0',runnerImage:'ubuntu24-fixture',desktop:preset,mobile:preset});
const observed=row(targets[0],fullAt),retry=row(targets[1],retryAt);
const fullAttempt={finishedAt:fullAt,resultCount:1,attemptDigest:'b'.repeat(64),readings:{a:fullAt}};
const selective={format:'app-health.production-observations.v1',stageId:manifest.stageId,seedDigest:manifest.seedDigest,family:'performance',finishedAt:retryAt,attemptProjectId:'b',rows:[retry]};
const history={b:{finishedAt:retryAt,resultCount:1,attemptDigest:'c'.repeat(64),qualifiedSuccess:{finishedAt:retryAt,observedAt:retryAt}}};
const stored={...selective,rows:[observed,retry],attemptCount:1,attemptDigest:'c'.repeat(64),fullAttempt,selectiveAttempts:history};
const qualify=document=>qualifiedCollectorFeed(document,manifest,'2026-12-31T00:00:00.000Z');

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
  const malformed=Array.from({length:10},(_,index)=>({preset:index<5?'desktop':'mobile-mid',performance_score:98,lcp:1200,lighthouse_version:'unknown'}));
  assert.equal(summarizePerformanceRuns(malformed),null);
  assert.equal(summarizePerformanceRuns(malformed.map(run=>({...run,lighthouse_version:'13.0.0',lcp:0.5}))),null);
});

test('only a server-merged selective feed may carry other qualified rows and full-attempt history',()=>{
  assert.equal(qualify(selective).resultCount,1);
  assert.throws(()=>qualify({...selective,rows:[observed,retry]}));
  assert.throws(()=>qualify({...selective,rows:[observed]}));
  assert.throws(()=>qualify({...selective,attemptProjectId:'unknown'}));
  assert.throws(()=>qualify({...selective,attemptProjectId:'portfolio'}));
  assert.throws(()=>qualify({...selective,fullAttempt}));
  assert.throws(()=>qualify({...stored,attemptCount:2}));
  assert.throws(()=>qualify({...stored,rows:[observed]}));
  assert.throws(()=>qualify({...stored,fullAttempt:{...fullAttempt,finishedAt:retryAt}}));
  const qualified=qualify(stored);
  assert.deepEqual(qualified.fullAttempt,fullAttempt);
  assert.equal(qualified.resultCount,1);assert.equal(qualified.targetCount,2);
  assert.deepEqual(completePerformanceCoverage(qualified),{completedAt:retryAt,oldestObservedAt:fullAt,recovered:true,targetCount:2});
  const late='2026-12-19T12:00:00.000Z';
  const delayed=qualify({...stored,finishedAt:late,rows:[observed,row(targets[1],late)],selectiveAttempts:{b:{finishedAt:late,resultCount:1,attemptDigest:'c'.repeat(64)}}});
  assert.equal(completePerformanceCoverage(delayed),null);
});

test('actual latest full membership survives legacy feeds, overlapping historical rows and multiple retries',()=>{
  const full={...selective,attemptProjectId:undefined,finishedAt:fullAt,rows:[observed]};
  // The legacy full exchange had no server attempt digest. Its one exact row
  // establishes membership and the next actual B reading can repair coverage.
  const qFull=qualify(full),legacyHistory=performanceAttemptHistory(qualify(selective),qFull,full,'c'.repeat(64));
  assert.deepEqual(legacyHistory.fullAttempt.readings,{a:fullAt});
  const repaired=qualify({...stored,...legacyHistory});
  assert.equal(completePerformanceCoverage(repaired).oldestObservedAt,fullAt);
  // A retained A observation from a prior run in the same five-hour window
  // cannot establish membership of a new 0/2 full attempt.
  const old=row(targets[0],'2026-12-18T09:00:00.000Z'),zero={...full,rows:[old],attemptCount:0,attemptDigest:'d'.repeat(64)};
  const noMembership=performanceAttemptHistory(qualify(selective),qualify(zero),zero,'c'.repeat(64));
  const partial=qualify({...stored,rows:[old,retry],...noMembership});
  assert.equal(completePerformanceCoverage(partial),null);
  const next='2026-12-18T12:10:00.000Z';
  const retryA={...selective,attemptProjectId:'a',finishedAt:next,rows:[row(targets[0],next)]};
  const afterA=performanceAttemptHistory(qualify(retryA),partial,{...stored,...noMembership},'e'.repeat(64));
  const merged=qualify({...retryA,rows:[row(targets[0],next),retry],attemptCount:1,attemptDigest:'e'.repeat(64),...afterA});
  assert.equal(completePerformanceCoverage(merged).completedAt,next);
  assert.deepEqual(Object.keys(merged.selectiveAttempts).sort(),['a','b']);
  // A later failed B retry preserves the actual earlier completed recovery
  // even if all three exchanges occur before the first worker import.
  const last='2026-12-18T12:20:00.000Z',failedB={...selective,finishedAt:last,rows:[]};
  const afterFailure=performanceAttemptHistory(qualify(failedB),merged,{...retryA,...afterA},'f'.repeat(64));
  const final=qualify({...failedB,rows:[row(targets[0],next),retry],attemptCount:0,attemptDigest:'f'.repeat(64),...afterFailure});
  assert.equal(final.selectiveAttempts.b.resultCount,0);
  assert.equal(final.selectiveAttempts.b.lastSuccessAt,retryAt);
  assert.equal(final.selectiveAttempts.a.resultCount,1);
  assert.deepEqual(completePerformanceCoverage(final),completePerformanceCoverage(merged));
  const newFullAt='2026-12-18T13:00:00.000Z',newFull={...full,finishedAt:newFullAt,rows:[]};
  const afterFull=performanceAttemptHistory(qualify(newFull),final,{...failedB,...afterFailure},'1'.repeat(64));
  assert.deepEqual(afterFull.completedCoverage,completePerformanceCoverage(merged));
  assert.equal(afterFull.selectiveAttempts.b.lastSuccessAt,retryAt);
  assert.equal(afterFull.selectiveAttempts.b.qualifiedSuccess,undefined);
  const stale=buildEvidenceEnvelope({family:'psi',rows:[{observedAt:next},{observedAt:'2026-12-28T12:00:00.000Z'}],receipt:{state:'succeeded',lastSuccessAt:next,lastAttemptAt:next},now:'2026-12-28T12:00:00.000Z',coverageObservedAt:retryAt});
  assert.equal(stale.state,'stale');
});

test('a full-count result outside its genuine measurement window remains incomplete until selectively repaired',()=>{
  const staleAt='2026-12-18T03:00:00.000Z',stale=row(targets[0],staleAt),full={...selective,attemptProjectId:undefined,finishedAt:fullAt,rows:[stale,row(targets[1],fullAt)]};
  const q=qualify(full),h=performanceAttemptHistory(q,null,null,'3'.repeat(64));
  assert.equal(completePerformanceCoverage({targetCount:2,...h}),null);
  const old=qualify({...full,attemptCount:2,attemptDigest:'3'.repeat(64),...h});
  const repair={...selective,attemptProjectId:'a',rows:[row(targets[0],retryAt)]};
  const repaired=performanceAttemptHistory(qualify(repair),old,{...full,...h},'4'.repeat(64));
  assert.deepEqual(repaired.completedCoverage,{completedAt:retryAt,oldestObservedAt:fullAt,recovered:true,targetCount:2});
});
