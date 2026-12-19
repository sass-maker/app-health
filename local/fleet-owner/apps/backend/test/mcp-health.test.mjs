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
  const checks=[...passed,...Array.from({length:100},(_,index)=>({
    plugin:'starboard',id:`test-${String(index).padStart(3,'0')}-${'x'.repeat(70)}`,status:'failed',errorCode:'x'.repeat(80)
  }))];
  const receipt=qualifyMcpHealth(raw(checks),identity,now);
  const rows=mcpHealthRows(receipt,['starboard'],now);
  const catalog={projects:[{id:'starboard',name:'Starboard',lifecycle:{status:'active'},purpose:{audience:'public'},classification:{kind:'web'}}]};
  const snapshot=readOperationsSnapshot(buildOperationsSnapshot({catalog,mcpHealth:rows,now}));
  assert.equal(snapshot.feeds[0].health,'failing');
  assert.match(snapshot.feeds[0].summary,/100 failed/);
  assert.match(snapshot.feeds[0].summary,/95 more failures/);
  assert.ok(snapshot.feeds[0].summary.length<2000);
});
