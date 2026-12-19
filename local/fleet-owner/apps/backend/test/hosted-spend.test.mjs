import assert from 'node:assert/strict';
import test from 'node:test';
import { hostedSpendSnapshot, refreshHostedSpend } from '../cloudflare/hosted-spend.mjs';

const seedDigest = 'a'.repeat(64);
const now = '2026-12-19T15:00:00.000Z';
const baseline = { state: 'partial', observedAt: '2026-09-05T07:28:03.000Z', providers: [
  { provider: 'cloudflare', spendState: 'unknown', quotas: [{ metric: 'old' }] },
  { provider: 'turso', spendState: 'known', costs: [{ amountUsd: 8 }] },
] };
function dailyRows(request, first, rest = {}) {
  const start=Date.parse(request.params.start), count=Math.floor((Date.parse(request.params.end)-start)/86_400_000)+1;
  const data=Array.from({length:count},(_,index)=>({day:new Date(start+index*86_400_000).toISOString().slice(0,10),...(index?rest:first)}));
  return {rows:data.length,data};
}
function fixture() {
  let value = null, writes = 0;
  const store = { getMetadata: () => value && { value }, setMetadata: (_key, next) => { value = structuredClone(next); writes++; } };
  const calls = [];
  const binding = { async query(request) {
    calls.push(request);
    return request.query.includes('workersInvocations')
      ? dailyRows(request,{requests:'8000000',cpuMs:130000000.25},{requests:0,cpuMs:0})
      : dailyRows(request,{reads:'6000000000',writes:'12000000'},{reads:0,writes:0});
  } };
  const refresh = options => refreshHostedSpend({ binding, store, seedDigest, now, authorized: () => true, ...options });
  const read = options => hostedSpendSnapshot({ store, baseline, seedDigest, now, ...options });
  return { store, binding, calls, refresh, read, writes: () => writes };
}

test('daily native account analytics produces bounded estimates without inventing invoice costs', async () => {
  const f = fixture();
  const initial=f.read();assert.equal(initial.state,'not-collected');assert.equal(initial.observedAt,null);
  assert.equal(initial.historicalObservedAt,baseline.observedAt);assert.deepEqual(initial.providers[1].costs,[]);
  assert.deepEqual(f.read({seedDigest:null}),baseline);
  assert.equal(await f.refresh(), true);
  const snapshot = f.read();
  assert.equal(snapshot.observedAt, now);
  assert.equal(snapshot.historicalObservedAt, baseline.observedAt);
  assert.equal(snapshot.state, 'partial');
  assert.equal(snapshot.latestAttempt.state, 'succeeded');
  assert.equal(f.calls.length, 2);
  assert.equal(f.writes(), 2);
  for (const call of f.calls) {
    assert.match(call.query, /WHERE timestamp >= \$start AND timestamp <= \$end GROUP BY day ORDER BY day ASC LIMIT 31$/u);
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

test('later daily runs refresh only the previous partial day onward, retain complete days, and reject truncated data',async()=>{
  const f=fixture();await f.refresh();
  const nextDay='2026-12-20T15:00:00.000Z';
  f.binding.query=async request=>{
    f.calls.push(request);
    return request.query.includes('workersInvocations')
      ? dailyRows(request,{requests:100,cpuMs:200},{requests:300,cpuMs:400})
      : dailyRows(request,{reads:100,writes:200},{reads:300,writes:400});
  };
  assert.equal(await f.refresh({now:nextDay}),true);
  for(const call of f.calls.slice(-2)) assert.equal(call.params.start,'2026-12-19T00:00:00.000Z');
  assert.deepEqual(f.read({now:nextDay}).providers[0].quotas.map(row=>row.used),[8000400,130000600.25,6000000400,12000600]);
  const later='2026-12-21T15:00:00.000Z',previous=f.read({now:nextDay});
  f.binding.query=async request=>dailyRows({...request,params:{...request.params,start:'2026-12-21T00:00:00.000Z'}},{requests:1,cpuMs:1});
  assert.equal(await f.refresh({now:later}),false);
  assert.deepEqual(f.read({now:later}).providers[0].quotas,previous.providers[0].quotas);
});

test('a missing open-day source publishes through yesterday without fabricating open-day counts',async()=>{
  const f=fixture();
  f.binding.query=async request=>{
    const response=request.query.includes('workersInvocations')
      ? dailyRows(request,{requests:100,cpuMs:200},{requests:5,cpuMs:6})
      : dailyRows(request,{reads:300,writes:400},{reads:7,writes:8});
    if(request.query.includes('d1BackendRequest')){response.data.pop();response.rows--;}
    return response;
  };
  const first='2027-01-01T00:05:00.000Z';assert.equal(await f.refresh({now:first}),false);
  const second='2027-01-02T00:05:00.000Z';assert.equal(await f.refresh({now:second}),true);
  const snapshot=f.read({now:second});assert.equal(snapshot.providers[0].period.end,'2027-01-01T23:59:59.999Z');
  assert.deepEqual(snapshot.providers[0].quotas.map(row=>row.used),[100,200,300,400]);
  assert.equal(snapshot.providers[0].estimatedCosts.reduce((sum,row)=>sum+row.amountUsd,0),5);
  assert.equal(await f.refresh({now:'2027-01-02T12:00:00.000Z'}),false);
  const original=f.binding.query;
  f.binding.query=async request=>{assert.equal(request.params.start,'2027-01-02T00:00:00.000Z');return original(request);};
  const third='2027-01-03T00:05:00.000Z';assert.equal(await f.refresh({now:third}),true);
  const retained=f.read({now:third});assert.equal(retained.providers[0].period.end,'2027-01-02T23:59:59.999Z');
  assert.deepEqual(retained.providers[0].quotas.map(row=>row.used),[200,400,600,800]);
});

test('success in the next month preserves the previous month snapshot with its original evidence time',async()=>{
  const f=fixture();await f.refresh();const previous=f.read();
  const nextMonth='2027-01-01T15:00:00.000Z';
  assert.equal(await f.refresh({now:nextMonth}),true);
  for(const call of f.calls.slice(-2)) assert.equal(call.params.start,'2027-01-01T00:00:00.000Z');
  assert.equal(f.read({now:nextMonth}).observedAt,nextMonth);
  assert.deepEqual(f.store.getMetadata().value.previousMonth,previous.providers[0]);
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

test('a prior day query finishing after midnight cannot consume the next day budget',async()=>{
  const f=fixture();let time='2026-12-19T23:59:00.000Z',release;
  const blocked=new Promise(resolve=>{release=resolve;}),original=f.binding.query;
  f.binding.query=async request=>{if(request.params.end===time)await blocked;return original(request);};
  const old=f.refresh({now:time,clock:()=>time});time='2026-12-20T00:01:00.000Z';
  assert.equal(f.read({now:time}).latestAttempt.state,'unavailable');
  f.binding.query=original;
  assert.equal(await f.refresh({now:time,clock:()=>time}),true);
  release();assert.equal(await old,false);
  assert.equal(f.calls.filter(call=>call.params.end===time).length,2);
  assert.equal(f.calls.filter(call=>call.params.end==='2026-12-19T23:59:00.000Z').length,1);
});

test('a healthy current reading remains visible during refresh, while abandoned attempts become stale',async()=>{
  const f=fixture();await f.refresh();
  const original=f.binding.query;let release;const blocked=new Promise(resolve=>{release=resolve;});
  f.binding.query=async request=>{await blocked;return original(request);};
  const next='2026-12-20T15:00:00.000Z',pending=f.refresh({now:next});
  const running=f.read({now:next});assert.equal(running.state,'partial');assert.equal(running.latestAttempt.state,'running');
  assert.match(running.alert.reasons[0].detail,/running/u);
  const abandoned=f.read({now:'2026-12-20T15:16:00.000Z'});assert.equal(abandoned.state,'unavailable');assert.equal(abandoned.providers[0].evidenceStatus,'stale');
  assert.equal(abandoned.latestAttempt.state,'unavailable');assert.match(abandoned.alert.reasons[0].detail,/did not complete/u);
  release();await pending;
});

test('missing native binding is explicit and stale evidence retains the refresh outcome',async()=>{
  const f=fixture();const unconfigured=f.read({bindingAvailable:false});
  assert.equal(unconfigured.state,'unavailable');assert.match(unconfigured.alert.reasons[0].detail,/binding is unavailable/u);
  await f.refresh();const original=f.binding.query;let release;
  const blocked=new Promise(resolve=>{release=resolve;});f.binding.query=async request=>{await blocked;return original(request);};
  const next='2026-12-21T15:00:00.000Z',pending=f.refresh({now:next});
  const running=f.read({now:next});assert.equal(running.providers[0].evidenceStatus,'stale');assert.match(running.alert.reasons[0].detail,/retained.*running/u);
  const abandoned=f.read({now:'2026-12-21T15:16:00.000Z'});assert.equal(abandoned.latestAttempt.state,'unavailable');assert.match(abandoned.alert.reasons[0].detail,/retained.*did not complete/u);
  release();await pending;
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
  assert.equal(newMonth.state,'not-collected');assert.match(newMonth.alert.reasons[0].detail,/not yet/u);
  await f.refresh({now:'2027-01-01T12:00:00.000Z'});
  assert.match(f.read({now:'2027-01-01T13:00:00.000Z'}).alert.reasons[0].detail,/did not complete/u);
});

test('disabled binding and writer, stale seed and mid-query authorization loss fail closed', async () => {
  const f = fixture();
  assert.equal(await f.refresh({ binding: null }), false);
  assert.equal(await f.refresh({ authorized: () => false }), false);
  assert.equal(f.writes(), 0);
  assert.equal(f.calls.length, 0);
  let allowed = true;
  f.binding.query = async request => { f.calls.push(request); allowed = false; return dailyRows(request,{requests:0,cpuMs:0},{requests:0,cpuMs:0}); };
  assert.equal(await f.refresh({ authorized: () => allowed }), false);
  assert.equal(f.calls.length, 1);
  assert.equal(f.read().latestAttempt.state, 'running');
  assert.equal(f.read({ seedDigest: 'b'.repeat(64) }).state,'not-collected');
  assert.deepEqual(f.read({ seedDigest: 'b'.repeat(64) }).providers[1].costs,[]);
});

test('authorization loss during a valid D1 response suppresses publication',async()=>{
  const f=fixture();const original=f.binding.query;let allowed=true;
  f.binding.query=async request=>{const response=await original(request);if(request.query.includes('d1BackendRequest'))allowed=false;return response;};
  assert.equal(await f.refresh({authorized:()=>allowed}),false);
  assert.equal(f.calls.length,2);assert.equal(f.writes(),1);assert.equal(f.read().observedAt,null);
});
