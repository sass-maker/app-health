import assert from 'node:assert/strict';
import test from 'node:test';
import { createOutcomeScope, searchPeriodSummary } from '../src/lib/cohort-scope.mjs';

test('failed inventory keeps outcome evidence visible and retries before applying current scope', async () => {
  let attempts = 0;
  const messages = [];
  const scope = createOutcomeScope(async () => {
    if (++attempts === 1) throw new Error('temporary inventory failure');
    return [{ id: 'current', lifecycle: { status: 'active' } }];
  }, (message) => messages.push(message));
  const payload = { rows: [{ projectId: 'current', clicks: 0 }, { projectId: 'retired', clicks: 12 }] };
  assert.equal(await scope(payload), payload);
  assert.match(messages.at(-1), /Scope unavailable.*all recorded/);
  assert.deepEqual((await scope(payload)).rows, [payload.rows[0]]);
  assert.match(messages.at(-1), /^1 current products/);
  assert.equal((await scope(payload, true)).rows, payload.rows);
  assert.equal(attempts, 2);
});


test('search period and mixed state reflect measured rows in active, all and empty cohorts', async()=>{
  const active={projectId:'active',observedAt:'2026-12-16',period:{start:'2026-11-16',end:'2026-12-13'},impressions:{value:0}};
  const inactive={projectId:'inactive',observedAt:'2026-12-17',period:{start:'2026-11-17',end:'2026-12-14'},impressions:{value:12}};
  const missing={projectId:'missing',observedAt:'2026-12-18',period:{start:'2026-11-18',end:'2026-12-15'},impressions:null};
  const scope=createOutcomeScope(async()=>[{id:'active',lifecycle:{status:'active'}},{id:'inactive',lifecycle:{status:'inactive'}},{id:'missing',lifecycle:{status:'active'}}],()=>{});
  const input={family:'search',rows:[active,inactive,missing],source:{period:inactive.period,mixedPeriods:true}};
  const activeSource=(await scope(input)).source;assert.deepEqual(activeSource.period,active.period);assert.equal(activeSource.mixedPeriods,false);assert.equal(activeSource.observedAt,active.observedAt);
  const allSource=(await scope(input,true)).source;assert.deepEqual(allSource.period,inactive.period);assert.equal(allSource.mixedPeriods,true);assert.equal(allSource.observedAt,inactive.observedAt);
  const empty=(await scope({...input,rows:[inactive,missing],source:{...input.source,state:'fresh',observedAt:inactive.observedAt}})).source;
  assert.equal(empty.state,'stale');assert.equal(empty.observedAt,null);assert.equal(empty.resultCount,0);
  assert.deepEqual(searchPeriodSummary([missing]),{period:null,mixedPeriods:false});
});
