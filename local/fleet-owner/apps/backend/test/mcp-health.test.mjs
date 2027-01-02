import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair, SignJWT } from 'jose';
import { collectorAudience, verifyCollectorToken } from '../cloudflare/github-performance-exchange.mjs';
import { mcpConnections, mcpHealthRows, qualifyMcpHealth, mcpHealthPublication } from '../cloudflare/mcp-health.mjs';
import { buildOperationsSnapshot } from '../../../../../scripts/lib/operations-normalize.mjs';
import { currentOperationsSnapshot, readOperationsSnapshot } from '../../../../../packages/contracts/src/operations.ts';

const epoch = Math.floor(Date.now() / 1000);
const now = new Date().toISOString();
const checkedAt = new Date(Date.parse(now) - 60_000).toISOString();
const identity = { runId: '50469068619', runAttempt: 1, sourceRevision: 'f'.repeat(40) };
const passed = mcpConnections.flatMap(({ plugin, required }) =>
  required.map(id => ({ plugin, id, status: 'passed' })));
function raw(checks = passed, overrides = {}) {
  return { schemaVersion: 1, checkedAt, checks, ...identity,
    summary: { passed: checks.filter(row => row.status === 'passed').length,
      failed: checks.filter(row => row.status === 'failed').length,
      skipped: checks.filter(row => row.status === 'skipped').length, total: checks.length }, ...overrides };
}

test('only the exact scheduled/dispatch workflow, production environment and signed run identity may publish', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const origin = 'https://owner.example', pathname = '/_internal/fleet-collectors/mcp-health/observations';
  const audience = collectorAudience(origin, 'POST', pathname);
  const claims = { iss: 'https://token.actions.githubusercontent.com', aud: audience,
    sub: 'repo:sass-maker/saas-maker:environment:fleet-production-mcp-health',
    repository: 'sass-maker/saas-maker', repository_id: '1167719851',
    repository_owner: 'sass-maker', repository_owner_id: '305889503', ref: 'refs/heads/main',
    ref_type: 'branch', environment: 'fleet-production-mcp-health', event_name: 'schedule',
    runner_environment: 'github-hosted', workflow_ref: 'sass-maker/saas-maker/.github/workflows/mcp-production-monitor.yml@refs/heads/main',
    sha: identity.sourceRevision, run_id: identity.runId, run_attempt: '1',
    iat: epoch, nbf: epoch, exp: epoch + 300, jti: 'fixture-jti' };
  const verify = async (overrides = {}, context = {}) => verifyCollectorToken(
    await new SignJWT({ ...claims, ...overrides }).setProtectedHeader({ alg: 'RS256' }).sign(privateKey),
    { origin, method: 'POST', pathname, identity: 'production-fixture', family: 'mcp-health', ...context }, async () => publicKey);
  assert.deepEqual(await verify(), identity);
  assert.deepEqual(await verify({ event_name: 'workflow_dispatch' }), identity);
  for (const patch of [{ repository: 'sass-maker/app-health' }, { repository_id: '1306418865' },
    { environment: 'fleet-production' }, { workflow_ref: 'wrong' }, { event_name: 'pull_request' },
    { runner_environment: 'self-hosted' }, { ref: 'refs/heads/feature' }, { run_id: undefined },
    { run_attempt: '0' }, { sha: 'wrong' }, { aud: 'wrong' }]) assert.equal(await verify(patch), false);
  assert.equal(await verify({}, { identity: 'staging-fixture' }), false);
  assert.equal(await verify({}, { method: 'GET' }), false);
});

test('bounded receipt, exact signed identity, idempotency and monotonic replacement', () => {
  const qualified = qualifyMcpHealth(raw(), identity, now);
  const seedDigest = 'a'.repeat(64);
  const first = mcpHealthPublication(null, qualified, seedDigest);
  assert.equal(first.state, 'accepted');
  assert.equal(mcpHealthPublication(first.next, qualified, seedDigest).state, 'unchanged');
  const changed = qualifyMcpHealth(raw(passed.map((row,index) => index===0?{...row,status:'failed',errorCode:'request_unavailable'}:row)), identity, now);
  assert.equal(mcpHealthPublication(first.next, changed, seedDigest).state, 'conflict');
  const newer = qualifyMcpHealth(raw(passed, { checkedAt: now, runAttempt: 2 }), { ...identity, runAttempt: 2 }, now);
  assert.equal(mcpHealthPublication(first.next, newer, seedDigest).state, 'accepted');
  const old = { ...qualified, runId: '1', checkedAt: now };
  assert.equal(mcpHealthPublication(first.next, old, seedDigest).state, 'conflict');
  for (const invalid of [
    raw(passed.slice(1)),
    raw([...passed, passed[0]]), raw([{ ...passed[0], evidence: { body: 'private' } }]),
    raw([{ ...passed[0], plugin: 'unknown' }]), raw([{ ...passed[0], status: 'failed', errorCode: 'raw response' }]),
    raw(passed, { runId: '1' }), raw(passed, { summary: { failed: 0, skipped: 0, passed: 1, total: 1 } }),
    raw(passed, { checkedAt: new Date(Date.parse(now) - 37 * 3_600_000).toISOString() }),
  ]) assert.throws(() => qualifyMcpHealth(invalid, identity, now), /Invalid MCP health receipt/);
});

test('production Operations distinguishes public, protected, failing, stale, incomplete and local connections', () => {
  const checks = passed.map(row =>
    row.plugin === 'saas-maker' ? { ...row, status: 'failed', errorCode: 'request_unavailable' } :
    row.plugin === 'high-signal-native' && row.id === 'direct-initialize' ? {...row,status:'skipped',skipReason:'pagination_dataset_too_small'} :
    row.plugin==='starboard'&&row.id==='pagination'?{...row,status:'skipped',skipReason:'pagination_dataset_too_small'}:row);
  const receipt = qualifyMcpHealth(raw(checks), identity, now);
  const activeIds = ['saas-maker', 'starboard', 'anchor', 'app-health', 'high-signal', 'techdata', 'linkedin-insights'];
  const rows = mcpHealthRows(receipt, activeIds, now);
  const row = id => rows.find(connection => connection.id === `mcp:${id}`);
  assert.equal(row('starboard').health, 'healthy');
  assert.equal(row('saas-maker').health, 'failing');
  assert.equal(row('anchor').health, 'attention');
  assert.match(row('anchor').limitations, /Signed-in account tool reads are unmeasured/);
  assert.equal(row('high-signal-native').health, 'unknown');
  assert.match(row('high-signal-native').summary,/Required checks were skipped/);
  assert.equal(row('local:app-health').health, 'unavailable');
  assert.equal(row('research-papers').projectId, 'techdata');
  assert.equal(row('calorie'), undefined);
  assert.equal(mcpHealthRows(receipt, activeIds, new Date(Date.parse(now) + 37 * 3_600_000).toISOString()).find(r => r.id === 'mcp:starboard').freshness, 'stale');
  const catalog = { projects: activeIds.map(id => ({ id, name:id, lifecycle: { status:'active' }, purpose: { audience:'internal' }, classification: { kind:'web' } })) };
  const snapshot = buildOperationsSnapshot({ catalog, mcpHealth: rows, now });
  assert.equal(snapshot.families.find(family => family.id === 'mcp-health').connected, true);
  assert.equal(snapshot.feeds.find(feed => feed.id === 'mcp:saas-maker').health, 'failing');
  assert.ok(snapshot.observations.some(observation => observation.feedId === 'mcp:saas-maker'));
  assert.ok(snapshot.observations.some(observation => observation.feedId === 'mcp:high-signal-native'));
  assert.ok(!snapshot.observations.some(observation => observation.feedId === 'mcp:local:app-health'));
  assert.equal(snapshot.feeds.find(feed => feed.id === 'mcp:starboard').maximumAgeMs, 36 * 3_600_000);
  const future=Date.parse(checkedAt)+36*3_600_000+1;
  const aged=currentOperationsSnapshot(readOperationsSnapshot(snapshot),future);
  assert.equal(aged.feeds.find(feed=>feed.id==='mcp:starboard').health,'unknown');
  assert.equal(aged.feeds.find(feed=>feed.id==='mcp:starboard').freshness,'stale');
  assert.equal(aged.observations.filter(observation=>observation.feedId==='mcp:starboard').length,1);
  assert.equal(aged.observations.filter(observation=>observation.feedId==='mcp:saas-maker').length,1);
  assert.ok(!aged.observations.some(observation=>observation.feedId==='mcp:local:app-health'));
  const omitted=mcpHealthRows({...receipt,checks:receipt.checks.filter(check=>check.plugin!=='starboard')},activeIds,now);
  assert.match(omitted.find(connection=>connection.id==='mcp:starboard').summary,/latest receipt omitted/);
});

test('maximum bounded receipt preserves useful failure detail without invalidating Operations',()=>{
  const extra=180-passed.length;
  const checks=[...passed,...Array.from({length:extra},(_,index)=>({
    plugin:'starboard',id:`test-${String(index).padStart(3,'0')}-${'x'.repeat(70)}`,status:'failed',errorCode:'x'.repeat(80)
  }))];
  const receipt=qualifyMcpHealth(raw(checks),identity,now);
  const rows=mcpHealthRows(receipt,['starboard'],now);
  const catalog={projects:[{id:'starboard',name:'Starboard',lifecycle:{status:'active'},purpose:{audience:'public'},classification:{kind:'web'}}]};
  const snapshot=readOperationsSnapshot(buildOperationsSnapshot({catalog,mcpHealth:rows,now}));
  assert.equal(snapshot.feeds[0].health,'failing');
  assert.ok(snapshot.feeds[0].summary.includes(`${extra} failed`));
  assert.ok(snapshot.feeds[0].summary.includes(`${extra-5} more failures`));
  assert.ok(snapshot.feeds[0].summary.length<2000);
});


test('qualifies cloud CI evidence for local adapters without claiming device runtime or accepting foreign runs',()=>{
  const entries=[
    ['codevetter','Codevetter/codevetter','ci.yml','Rust core, CLI, and MCP contracts'],
    ['pace','HeyPace/pace','ci.yml','Test Pace MCP catalogue over stdio'],
    ['posttrainllm','PostTrainLLM/posttrainllm','ci.yml','Verify local MCP stdio client'],
    ['fleet-social','sass-maker/fleet-social','ci.yml','Run uv run --extra mcp pytest -q'],
    ['free-ai','sass-maker/saas-maker','mcp-ci.yml','Run pnpm check'],
    ['knowledge-base','sass-maker/knowledge-base','ci.yml','Run pnpm test:coverage'],
    ['rolepatch','Significant-Hobbies/rolepatch','ci.yml','Run pnpm quality'],
    ['app-health','sass-maker/app-health','ci.yml','Run pnpm run test:backend:ci'],
    ['meme-lab','Significant-Hobbies/meme-lab','ci.yml','Run pnpm test'],
    ['nutrition-formula-engine','Significant-Hobbies/nutrition-formula-engine','ci.yml','Run uv run --locked --python 3.12 --project mcp python -B -m unittest discover -s mcp -v'],
    ['daddyrad','sass-maker/saas-maker','daddyrad-mcp-ci.yml','Run node apps/mcp/local/daddyrad/scripts/check.mjs'],
    ['techdata','High-Signal-App/techdata','ci.yml','Run pnpm run test'],
    ['domain-inbox','sass-maker/fleet-mail','ci.yml','Run pnpm test'],
  ];
  const localQualification=entries.map(([projectId,repo,workflow,step],index)=>({
    projectId,repo,workflow,step,checkedAt,sourceRevision:'a'.repeat(40),runRevision:'a'.repeat(40),runId:String(123456789+index),status:'passed'
  }));
  localQualification[8]={...localQualification[8],runRevision:'b'.repeat(40),status:'stale'};
  const qualified=qualifyMcpHealth(raw(passed,{localQualification}),identity,now);
  assert.equal(qualified.localQualification.length,13);
  const legacy = [...localQualification, {...localQualification[0],projectId:'anchor',repo:'Significant-Hobbies/anchor',workflow:'native-review.yml',step:'Verify shared package'}];
  assert.deepEqual(qualifyMcpHealth(raw(passed,{localQualification:legacy}),identity,now),qualified);
  assert.ok(!qualified.localQualification.some(row=>row.projectId==='anchor'));
  const rows=mcpHealthRows(qualified,['codevetter','anchor','meme-lab'],now);
  const local=rows.find(row=>row.id==='mcp:local:codevetter');
  assert.equal(local.health,'unavailable');assert.equal(local.freshness,'missing');
  assert.match(local.summary,/CI fixture qualification: passed at observed main revision/);
  assert.equal(local.evidenceUrl,'https://github.com/Codevetter/codevetter/actions/runs/123456789');
  assert.ok(!rows.some(row=>row.id==='mcp:local:anchor'));
  assert.match(rows.find(row=>row.id==='mcp:local:meme-lab').summary,/stale or from a different revision/);
  const aged=mcpHealthRows(qualified,['codevetter'],new Date(Date.parse(checkedAt)+37*3_600_000).toISOString());
  assert.match(aged.find(row=>row.id==='mcp:local:codevetter').summary,/CI fixture qualification: stale/);
  const catalog = { projects: ['codevetter','anchor','meme-lab'].map(id => ({ id, name:id, lifecycle: { status:'active' }, purpose: { audience:'internal' }, classification: { kind:'web' } })) };
  const snapshot=readOperationsSnapshot(buildOperationsSnapshot({catalog,mcpHealth:rows,now}));
  const snapshotLocal=snapshot.feeds.find(row=>row.id==='mcp:local:codevetter');
  assert.deepEqual(snapshotLocal.localQualification,{status:'passed',checkedAt});
  const future=Date.parse(checkedAt)+37*3_600_000;
  const agedSnapshot=currentOperationsSnapshot(snapshot,future);
  const agedLocal=agedSnapshot.feeds.find(row=>row.id==='mcp:local:codevetter');
  assert.match(agedLocal.summary,/CI fixture qualification: stale/);
  assert.equal(agedLocal.health,'unavailable');assert.equal(agedLocal.freshness,'missing');
  assert.ok(!agedSnapshot.observations.some(row=>row.feedId===agedLocal.id));
  for (const status of ['wrong', ['passed']]) {
    assert.throws(()=>readOperationsSnapshot({...snapshot,feeds:snapshot.feeds.map(row=>row.id===snapshotLocal.id?{...row,localQualification:{status,checkedAt}}:row)}),/Invalid operations snapshot/);
  }
  const seedDigest='d'.repeat(64);
  const previous=mcpHealthPublication(null,qualified,seedDigest).next;
  const laterIdentity={...identity,runId:'50469068620'};
  const later=(rows)=>qualifyMcpHealth(raw(passed,{...laterIdentity,checkedAt:now,localQualification:rows.map(row=>({...row,checkedAt:now}))}),laterIdentity,now);
  assert.equal(mcpHealthPublication(previous,later(localQualification),seedDigest).state,'accepted');
  const reusedOldMonitor=localQualification.map(row=>row.projectId==='free-ai'?{...row,runId:identity.runId}:row);
  assert.equal(mcpHealthPublication(previous,later(reusedOldMonitor),seedDigest).state,'conflict');
  const reusedKnownRun=localQualification.map(row=>row.projectId==='daddyrad'
    ? {...row,runId:localQualification[4].runId}
    : row.projectId==='free-ai'?{...row,runId:'1234567999'}:row);
  assert.equal(mcpHealthPublication(previous,later(reusedKnownRun),seedDigest).state,'conflict');
  const revisedKnownRun=localQualification.map(row=>row.projectId==='codevetter'
    ? {...row,runRevision:'c'.repeat(40),sourceRevision:'c'.repeat(40)}:row);
  assert.equal(mcpHealthPublication(previous,later(revisedKnownRun),seedDigest).state,'conflict');
  assert.equal(mcpHealthPublication(previous,later(revisedKnownRun),'e'.repeat(64)).state,'accepted');
  const intervening=localQualification.map(row=>row.projectId==='free-ai'
    ? {...row,runId:null,runRevision:null,status:'unverified',step:null}:row);
  const acceptedIntervening=mcpHealthPublication(previous,later(intervening),seedDigest);
  assert.equal(acceptedIntervening.state,'accepted');
  const finalIdentity={...identity,runId:'50469068621'};
  const after=raw(passed,{...finalIdentity,checkedAt:new Date(Date.parse(now)+1).toISOString(),
    localQualification:reusedKnownRun.map(row=>({...row,checkedAt:now}))});
  assert.equal(mcpHealthPublication(acceptedIntervening.next,qualifyMcpHealth(after,finalIdentity,now),seedDigest).state,'conflict');
  const firstMonitorOnly=mcpHealthPublication(null,qualifyMcpHealth(raw(),identity,now),seedDigest);
  assert.equal(firstMonitorOnly.next.ciIdentities,undefined);
  const secondMonitorOnly=mcpHealthPublication(firstMonitorOnly.next,qualifyMcpHealth(raw(passed,{...laterIdentity,checkedAt:now}),laterIdentity,now),seedDigest);
  assert.equal(secondMonitorOnly.state,'accepted');
  assert.deepEqual(new Map(secondMonitorOnly.next.ciIdentities).get('sass-maker/saas-maker/'+identity.runId),['mcp-production-monitor.yml',identity.sourceRevision]);
  const reusedFirstMonitor=raw(passed,{...finalIdentity,checkedAt:new Date(Date.parse(now)+1).toISOString(),
    localQualification:reusedOldMonitor.map(row=>({...row,checkedAt:now}))});
  assert.equal(mcpHealthPublication(secondMonitorOnly.next,qualifyMcpHealth(reusedFirstMonitor,finalIdentity,now),seedDigest).state,'conflict');
  const corruptLegacyMonitor={...qualified,localQualification:qualified.localQualification.map(row=>
    row.projectId==='free-ai'?{...row,runId:identity.runId,runRevision:null,status:'unverified',step:null}:row)};
  assert.equal(mcpHealthPublication({seedDigest,receipt:corruptLegacyMonitor},later(reusedOldMonitor),seedDigest).state,'conflict');
  const repairedMonitor=mcpHealthPublication({seedDigest,receipt:corruptLegacyMonitor},later(localQualification),seedDigest);
  assert.equal(repairedMonitor.state,'accepted');
  assert.deepEqual(new Map(repairedMonitor.next.ciIdentities).get('sass-maker/saas-maker/'+identity.runId),['mcp-production-monitor.yml',identity.sourceRevision]);
  const ambiguousLegacy={...qualified,localQualification:qualified.localQualification.map(row=>
    row.projectId==='daddyrad'?{...row,runId:localQualification[4].runId,runRevision:null,status:'unverified',step:null}:row)};
  assert.equal(mcpHealthPublication({seedDigest,receipt:ambiguousLegacy},later(localQualification),seedDigest).state,'conflict');
  const changedFixtureRuns=localQualification.map(row=>row.projectId==='free-ai'?{...row,runId:'1234567999'}:row);
  const repairedAmbiguity=mcpHealthPublication({seedDigest,receipt:ambiguousLegacy},later(changedFixtureRuns),seedDigest);
  assert.equal(repairedAmbiguity.state,'accepted');
  assert.deepEqual(new Map(repairedAmbiguity.next.ciIdentities).get('sass-maker/saas-maker/'+localQualification[4].runId),[null,null]);
  const unknownLegacy={...qualified,localQualification:qualified.localQualification.map(row=>
    row.projectId==='codevetter'?{...row,runRevision:null,status:'unverified',step:null}:row)};
  const upgraded=mcpHealthPublication({seedDigest,receipt:unknownLegacy},later(localQualification),seedDigest);
  assert.equal(upgraded.state,'accepted');
  assert.equal(new Map(upgraded.next.ciIdentities).size,localQualification.length + 2);
  assert.deepEqual(new Map(upgraded.next.ciIdentities).get('Codevetter/codevetter/123456789'),['ci.yml','a'.repeat(40)]);
  const manyOldIdentities=Array.from({length:512},(_,i)=>[`Codevetter/codevetter/${i+1}`,['ci.yml','a'.repeat(40)]]);
  const bounded=mcpHealthPublication({...previous,ciIdentities:manyOldIdentities},later(localQualification),seedDigest);
  assert.equal(bounded.state,'accepted');
  assert.equal(bounded.next.ciIdentities.length,512);
  assert.equal(new Map(bounded.next.ciIdentities).has('Codevetter/codevetter/1'),false);
  assert.equal(new Map(bounded.next.ciIdentities).has('Codevetter/codevetter/123456789'),true);
  const oldFormat=qualifyMcpHealth(raw(passed,{...finalIdentity,checkedAt:new Date(Date.parse(now)+1).toISOString()}),finalIdentity,now);
  const retained=mcpHealthPublication(acceptedIntervening.next,oldFormat,seedDigest);
  assert.equal(retained.state,'accepted');
  assert.equal(new Map(retained.next.ciIdentities).has('sass-maker/saas-maker/123456793'),true);
  const priorClaimsNewMonitor=qualifyMcpHealth(raw(passed,{localQualification:localQualification.map(row=>row.projectId==='free-ai'?{...row,runId:laterIdentity.runId}:row)}),identity,now);
  assert.equal(mcpHealthPublication({seedDigest,receipt:priorClaimsNewMonitor},later(localQualification),seedDigest).state,'conflict');
  const contradictoryRun = localQualification.map(row=>row.projectId==='daddyrad'
    ? {...row,runId:localQualification[4].runId} : row);
  const ownMonitorRun = localQualification.map(row=>row.projectId==='free-ai'
    ? {...row,runId:identity.runId} : row);
  const invalidRows=[
    localQualification.slice(1),
    contradictoryRun,
    ownMonitorRun,
    [{...localQualification[0],status:'unverified',runRevision:null,step:null},...localQualification.slice(1)],
    [{...localQualification[0],repo:'untrusted/repo'},...localQualification.slice(1)],
    [{...localQualification[0],runRevision:'b'.repeat(40)},...localQualification.slice(1)],
    [{...localQualification[0],step:'Different workflow step'},...localQualification.slice(1)],
    [{...localQualification[0],checkedAt:'2099-01-01T00:00:00.000Z'},...localQualification.slice(1)],
  ];
  for(const rows of invalidRows) assert.throws(()=>qualifyMcpHealth(raw(passed,{localQualification:rows}),identity,now),/Invalid MCP health receipt/);
  assert.equal(qualifyMcpHealth(raw(),identity,now).localQualification,undefined);
});

test('Paths reports every public check against its canonical Fleet project', () => {
  const paths = ['health','host-isolation','initialize','mutation-absence','pagination','representative-read','tools-readonly']
    .map(id => ({ plugin: 'paths', id, status: 'passed' }));
  const others = passed.filter(row => row.plugin !== 'paths');
  const receipt = qualifyMcpHealth(raw([...others, ...paths]), identity, now);
  const [row] = mcpHealthRows(receipt, ['what-it-takes-to-win'], now);
  assert.equal(row.id, 'mcp:paths');
  assert.equal(row.health, 'healthy');
  assert.throws(() => qualifyMcpHealth(raw([...others, ...paths.slice(1)]), identity, now));
  assert.throws(() => qualifyMcpHealth(raw([...others, ...paths, {...paths[0],plugin:'unregistered'}]), identity, now));
});

test('source review is distinct from runtime health and restricted to active projects', () => {
  const receipt = qualifyMcpHealth(raw([...passed,
    {plugin:'saas-maker',id:'source-review-karte',status:'passed'},
    {plugin:'saas-maker',id:'source-review-pace',status:'failed',errorCode:'source_review_required'},
  ]),identity,now);
  const rows=mcpHealthRows(receipt,['saas-maker','karte','pace'],now);
  const status=id=>rows.find(row=>row.id===id).health;
  assert.equal(status('mcp:saas-maker'),'healthy');
  assert.equal(status('mcp:source:saas-maker'),'unavailable');
  assert.equal(status('mcp:source:karte'),'healthy');
  assert.equal(status('mcp:source:pace'),'failing');
  const [stale]=mcpHealthRows(receipt,['karte'],new Date(Date.parse(now)+37*3600000).toISOString());
  assert.equal(stale.health,'unknown');
  assert.equal(stale.freshness,'stale');
});
