import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityObservations, mergeEntryTraffic } from '../lib/dashboard-backend/activity-proxy.mjs';
import { qualifyObservation } from '../lib/dashboard-backend/measurement-contract.mjs';
import { usageObservations } from '../lib/dashboard-backend/usage-evidence.mjs';

const projects = ['linkedin-insights', 'high-signal', 'fleet-social'].map(id => ({ id, lifecycle:'active' }));
const start = '2026-10-01T00:00:00Z', end = '2026-10-31T00:00:00Z';
const traffic = { projectId:'high-signal', source:'cloudflare.zone-analytics', start, end,
  scope:'entry-get-200-excluding-listed-bots', requests:50, visits:40, grants:5 };
const ledger = { source:'fleet-social.aggregate-ledger', providerSource:'Fleet Social production aggregate ledger',
  observedAt:end, window:start+' to '+end, count:null, actionEvents:null, status:'empty', unit:'users' };

test('only a verified empty ledger provides zero retained rows, never zero accounts or actions', () => {
  const rows = usageObservations(projects,{records:{'fleet-social':ledger}}).filter(x=>x.projectId==='fleet-social');
  assert.deepEqual(rows.map(x=>x.value),[null,null,0]);
  assert.equal(rows[2].unit,'retained rows');
  for(const patch of [{status:'failed'},{status:'retained'},{source:'other'},{providerSource:null},{count:0},{actionEvents:1},{observedAt:start},{window:'invalid'},{window:[ledger.window]},{sampled:true},{sampled:'false'}]){
    assert.deepEqual(activityObservations(projects,{records:{'fleet-social':{...ledger,...patch}}}),[]);
  }
});

test('entry visits and access responses stay separate, expire on the source clock and omit raw fields', () => {
  const entryTraffic=mergeEntryTraffic(null,{'high-signal':{...traffic,extra:'discard'},'linkedin-insights':{...traffic,projectId:'linkedin-insights',grants:null}});
  assert.deepEqual(entryTraffic['high-signal'],traffic);
  const rows=activityObservations(projects,{entryTraffic});
  assert.deepEqual(rows.map(row=>row.value),[40,40,5]);
  assert.equal(qualifyObservation(rows[1],end).qualification,'proxy');
  assert.equal(qualifyObservation(rows[1],'2026-11-01T01:00:00Z').measurement.state,'stale');
  assert.deepEqual(mergeEntryTraffic(entryTraffic,undefined),entryTraffic);
  assert.deepEqual(activityObservations([{id:'high-signal',lifecycle:'past'}],{entryTraffic}),[]);
});

test('scope, identity, invalid window and malformed readings fail closed', () => {
  for(const patch of [{scope:'all'},{source:'other'},{projectId:'linkedin-insights'},{start:end},{visits:0},{requests:2},{grants:-1},{visits:1.25}]){
    assert.deepEqual(mergeEntryTraffic({}, {'high-signal':{...traffic,...patch}}),{});
  }
});

test('zero sampled grants do not discard entry traffic or imply no successful access', () => {
  const entryTraffic=mergeEntryTraffic(null,{'high-signal':{...traffic,grants:0}});
  assert.deepEqual(activityObservations(projects,{entryTraffic}).map(row=>row.value),[40]);
});
