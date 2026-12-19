import assert from 'node:assert/strict';
import test from 'node:test';
import { hostedSpendSnapshot, refreshHostedSpend } from '../cloudflare/hosted-spend.mjs';

const seedDigest = 'a'.repeat(64);
const now = '2026-12-19T15:00:00.000Z';
const baseline = { state: 'partial', observedAt: '2026-09-05T07:28:03.000Z', providers: [
  { provider: 'cloudflare', spendState: 'unknown', quotas: [{ metric: 'old' }] },
  { provider: 'turso', spendState: 'known', costs: [{ amountUsd: 8 }] },
] };
function fixture() {
  let value = null, writes = 0;
  const store = { getMetadata: () => value && { value }, setMetadata: (_key, next) => { value = structuredClone(next); writes++; } };
  const calls = [];
  const binding = { async query(request) {
    calls.push(request);
    return { rows: 1, data: [request.query.includes('workersInvocations') ? { requests: '8000000', cpuMs: 130000000.25 } : { reads: '6000000000', writes: '12000000' }] };
  } };
  const refresh = options => refreshHostedSpend({ binding, store, seedDigest, now, authorized: () => true, ...options });
  const read = options => hostedSpendSnapshot({ store, baseline, seedDigest, now, ...options });
  return { store, binding, calls, refresh, read, writes: () => writes };
}

test('daily native account analytics produces bounded estimates without inventing invoice costs', async () => {
  const f = fixture();
  assert.deepEqual(f.read(), baseline);
  assert.equal(await f.refresh(), true);
  const snapshot = f.read();
  assert.equal(snapshot.observedAt, now);
  assert.equal(snapshot.historicalObservedAt, baseline.observedAt);
  assert.equal(snapshot.state, 'partial');
  assert.equal(snapshot.latestAttempt.state, 'succeeded');
  assert.equal(f.calls.length, 2);
  assert.equal(f.writes(), 2);
  for (const call of f.calls) {
    assert.match(call.query, /WHERE timestamp >= \$start AND timestamp <= \$end$/u);
    assert.doesNotMatch(call.query, /FORMAT|accountTag|zoneTag/u);
    assert.deepEqual(call.params, { start: '2026-12-01T00:00:00.000Z', end: now });
  }
  const [cloudflare, turso] = snapshot.providers;
  assert.equal(cloudflare.spendState, 'unknown');
  assert.deepEqual(cloudflare.costs, []);
  assert.deepEqual(cloudflare.quotas.map(row => row.used), [8000000, 130000000.25, 6000000000, 12000000]);
  assert.equal(cloudflare.estimatedCosts.reduce((sum, cost) => sum + cost.amountUsd, 0).toFixed(2), '7.00');
  assert.deepEqual(turso.costs, []);
  assert.equal(turso.spendState, 'unknown');
  assert.equal(baseline.providers[1].costs[0].amountUsd, 8);
  assert.equal(await f.refresh({ now: '2026-12-19T23:59:00.000Z' }), false);
  assert.equal(f.calls.length, 2);
  assert.equal(f.writes(), 2);
});

test('concurrent scheduled attempt and restart cannot amplify queries', async () => {
  const f = fixture();
  const original = f.binding.query;
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  f.binding.query = async request => { await blocked; return original(request); };
  const pending = f.refresh();
  assert.equal(await f.refresh(), false);
  assert.equal(f.writes(), 1);
  release();
  assert.equal(await pending, true);
  assert.equal(f.calls.length, 2);
  assert.equal(f.writes(), 2);
});

test('failed or malformed query retains last good data; month rollover never reports old charges', async () => {
  const f = fixture();
  await f.refresh();
  const before = f.read();
  const nextDay = '2026-12-20T15:00:00.000Z';
  f.binding.query = async () => ({ rows: 1, data: [{ requests: null, cpuMs: 0 }] });
  assert.equal(await f.refresh({ now: nextDay }), false);
  const failed = f.read({ now: nextDay });
  assert.equal(failed.latestAttempt.state, 'unavailable');
  assert.equal(failed.providers[0].evidenceStatus, 'stale');
  assert.deepEqual(failed.providers[0].estimatedCosts, before.providers[0].estimatedCosts);
  assert.equal(failed.observedAt, now);
  assert.equal(await f.refresh({ now: nextDay }), false);
  const newMonth = f.read({ now: '2027-01-01T00:00:00.000Z' });
  assert.equal(newMonth.observedAt, null);
  assert.deepEqual(newMonth.providers[0].estimatedCosts, []);
  assert.deepEqual(newMonth.providers[0].quotas, []);
});

test('disabled binding and writer, stale seed and mid-query authorization loss fail closed', async () => {
  const f = fixture();
  assert.equal(await f.refresh({ binding: null }), false);
  assert.equal(await f.refresh({ authorized: () => false }), false);
  assert.equal(f.writes(), 0);
  assert.equal(f.calls.length, 0);
  let allowed = true;
  f.binding.query = async request => { f.calls.push(request); allowed = false; return { rows: 1, data: [{ requests: 0, cpuMs: 0 }] }; };
  assert.equal(await f.refresh({ authorized: () => allowed }), false);
  assert.equal(f.calls.length, 1);
  assert.equal(f.read().latestAttempt.state, 'running');
  assert.deepEqual(f.read({ seedDigest: 'b'.repeat(64) }), baseline);
});
