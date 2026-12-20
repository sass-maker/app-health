import test from 'node:test';
import assert from 'node:assert/strict';
import { collectHttpBatch,prepareBatchPublication,commitBatchPublication,httpReadinessObservations } from '../cloudflare/http-collectors.mjs';
import { usageObservations,mergeUsageSnapshots } from '../lib/dashboard-backend/usage-evidence-core.mjs';
import { FLEET_SOCIAL_USAGE_PROVIDER } from '../lib/dashboard-backend/measurement-contract.mjs';
import { readEvidence } from '../cloudflare/evidence.mjs';

const today='2026-12-18T16:00:00.000Z',now=()=>today,start=new Date(Date.parse(today)-30*86400000).toISOString();
const social={id:'fleet-social',name:'Fleet Social',lifecycle:{status:'active'}};
const browser={id:'browser-fixture',name:'Browser Fixture',lifecycle:{status:'active'}};
const source='fleet-social.aggregate-ledger';
const available={format:'app-health.fleet-social.aggregate.v1',source,status:'available',reason:'measured',count:3,unit:'users',actionEvents:8,observedAt:today,windowStart:start,windowEnd:today,window:`${start} to ${today}`,sampled:false,gap:'Distinct account and retained workflow-event proxy; human adoption remains unqualified.'};
const missing={...available,status:'unavailable',reason:'no-retained-evidence',count:null,actionEvents:0};
const failedSource={...missing,reason:'source-unavailable',actionEvents:null};
const old={source,status:'available',count:7,actionEvents:11,unit:'users',observedAt:'2026-10-29T16:00:00.000Z',window:'2026-09-29T16:00:00.000Z to 2026-10-29T16:00:00.000Z'};
const unavailable=()=>{throw Error('No browser provider call expected');};
function collect(projects,read,env={},fetcher=unavailable) {
 return collectHttpBatch({family:'usage',projects,env:{OWNER_STORE_ID:'production-fixture',SITE_HEALTH_WRITER_ROLE:'active',...env,...(read?{FLEET_SOCIAL_USAGE:{read}}:{})},now,fetcher});
}

test('an exact current Fleet Social-only job reads one fixed aggregate, without browser credentials or outbound APIs',async()=>{
 let reads=0;
 const {snapshot}=await collect([social],async(...args)=>{assert.equal(args.length,0);reads++;return available;});
 const row=snapshot.records['fleet-social'];assert.equal(reads,1);assert.equal(row.source,source);assert.equal(row.providerSource,FLEET_SOCIAL_USAGE_PROVIDER);
 assert.deepEqual([row.count,row.unit,row.actionEvents,row.window,row.status],[3,'users',8,available.window,'available']);
 const [accountProxy,events]=usageObservations([social],snapshot);
 assert.equal(accountProxy.id,'monthly-local-proxy');assert.equal(accountProxy.source,source);assert.equal(accountProxy.context.scope,'Fleet Social production ledger');assert.match(accountProxy.label,/cloud workflow/);
 assert.equal(events.id,'high-intent-events');assert.equal(events.value,8);assert.match(events.label,/unqualified/);
});
test('browser reports for other products retain existing semantics; no ledger read for a browser-only or inactive project',async()=>{
 let reads=0,requests=[];
 const fetcher=async input=>{
  const url=new URL(input);requests.push(url.pathname);
  if(url.pathname==='/v1/apps')return Response.json({apps:[{app:{id:browser.id,name:browser.name},environments:[{id:'prod',name:'production'}]}]});
  assert.equal(url.searchParams.get('app_id'),browser.id);
  return Response.json({from:start,to:today,sampled:false,source:'analytics-engine',sessions:0,audience:{visitors:0},events:[]});
 };
 const reader=async()=>{reads++;return available;};
 const mixed=await collect([social,browser],reader,{APP_HEALTH_READ_TOKEN:'synthetic'},fetcher);
 assert.deepEqual(requests,['/v1/apps','/v1/analytics/report']);assert.equal(reads,1);
 assert.deepEqual([mixed.snapshot.records[browser.id].status,mixed.snapshot.records[browser.id].count],['available',0]);
 assert.equal(usageObservations([browser],mixed.snapshot)[0].source,'app-health.browser-report');
 requests=[];await collect([browser,{...social,lifecycle:{status:'inactive'}}],reader,{APP_HEALTH_READ_TOKEN:'synthetic'},fetcher);assert.equal(reads,1);
 const stage=await collect([social],reader,{OWNER_STORE_ID:'staging-fixture',SITE_HEALTH_WRITER_ROLE:'staging',APP_HEALTH_READ_TOKEN:'synthetic'},fetcher);assert.equal(reads,1);assert.equal(stage.snapshot.records[social.id].status,'unmapped');
});
test('a credential-free mixed portfolio can continue earlier browser-only batches without opening the ordinary token gate',async()=>{
 const options={family:'usage',projects:[browser],env:{OWNER_STORE_ID:'production-fixture',SITE_HEALTH_WRITER_ROLE:'active'},now,fetcher:unavailable};
 await assert.rejects(collectHttpBatch(options),/read token binding unavailable/);
 const {snapshot}=await collectHttpBatch({...options,tokenlessUsagePortfolio:true});
 assert.equal(snapshot.records[browser.id].status,'failed');
 await assert.rejects(collectHttpBatch({...options,tokenlessUsagePortfolio:true,env:{OWNER_STORE_ID:'staging-fixture',SITE_HEALTH_WRITER_ROLE:'staging'}}),/read token binding unavailable/);
});
test('a qualified empty workflow ledger remains unknown usage without failing a collector publication',async()=>{
 const {snapshot}=await collect([social],async()=>missing);
 const row=snapshot.records[social.id];
 assert.deepEqual([row.status,row.count,row.actionEvents,row.observedAt,row.window],['empty',null,null,today,missing.window]);
 assert.match(row.gap,/activity is unknown/);
 assert.ok(usageObservations([social],snapshot).every(item=>item.value===null&&item.status==='empty'));
 const map=new Map(),meta=new Map(),bucket={put:async(key,body)=>map.set(key,body),get:async key=>map.has(key)?{size:Buffer.byteLength(map.get(key)),json:async()=>JSON.parse(map.get(key))}:null};
 const store={getMetadata:key=>meta.has(key)?{value:meta.get(key)}:null,setMetadata:(key,value)=>meta.set(key,value)};
 const publication=await prepareBatchPublication({store,bucket,job:{family:'usage',targets:[social.id]},batch:{family:'usage',snapshot},now:today});
 assert.equal(publication.failures,0);assert.equal(publication.count,1);
 store.setMetadata('cloud:source:usage',publication.reference);
 const observed=await httpReadinessObservations(store,bucket,[social],usageObservations([social],{records:{[social.id]:old}}));
 assert.ok(observed.every(item=>item.status==='empty'&&item.value===null&&item.observedAt===today));
});
test('measured ledger history survives one or several empty windows and later genuine failure',async()=>{
 const measured={schemaVersion:1,observedAt:old.observedAt,records:{[social.id]:old}};
 const empty=await collect([social],async()=>missing),first=mergeUsageSnapshots(empty.snapshot,measured);
 assert.equal(first.records[social.id].status,'empty');assert.equal(first.records[social.id].count,null);
 assert.equal(first.records[social.id].lastMeasured.count,7);
 const twice=mergeUsageSnapshots(empty.snapshot,first);
 assert.equal(twice.records[social.id].lastMeasured.observedAt,old.observedAt);
 const failed=mergeUsageSnapshots((await collect([social],async()=>failedSource)).snapshot,twice);
 assert.equal(failed.records[social.id].status,'retained');assert.equal(failed.records[social.id].count,7);
 assert.equal(failed.records[social.id].observedAt,old.observedAt);
 assert.ok(usageObservations([social],failed).every(item=>item.value===null&&item.status==='retained'));
});
test('unavailable, disabled, invalid, missing and stale aggregates remain same-source failed evidence, not measured zero',async()=>{
 const badRows=[failedSource,{...missing,reason:'disabled',actionEvents:null},{...missing,reason:'scan-limit-exceeded',actionEvents:null},
  {...available,count:0,actionEvents:0},{...available,actionEvents:2},{...available,unit:'devices'},{...available,sampled:true},
  {...available,windowStart:today},{...available,observedAt:'2026-12-18T15:40:00.000Z'},
  {...available,source:'other.aggregate'},{...available,format:'invalid'},{...available,unexpected:'private'},
 ];
 for(const response of badRows){
  const {snapshot}=await collect([social],async()=>response);const row=snapshot.records[social.id];
  assert.equal(row.status,'failed');assert.equal(row.source,source);assert.equal(row.count,null);assert.equal(row.actionEvents,null);
  const merged=mergeUsageSnapshots(snapshot,{observedAt:old.observedAt,records:{[social.id]:old}});
  assert.equal(merged.records[social.id].status,'retained');assert.equal(merged.records[social.id].count,7);assert.equal(merged.records[social.id].observedAt,old.observedAt);
  assert.ok(usageObservations([social],merged).every(item=>item.value===null&&item.status==='retained'));
 }
 const absent=await collect([social]);assert.equal(absent.snapshot.records[social.id].status,'failed');
 const rejected=await collect([social],async()=>{throw Error('Synthetic binding failure');});assert.equal(rejected.snapshot.records[social.id].count,null);
 const partial=mergeUsageSnapshots(absent.snapshot,{observedAt:old.observedAt,records:{[social.id]:{...old,count:null}}});assert.equal(partial.records[social.id].actionEvents,11);assert.equal(partial.records[social.id].status,'retained');
});
test('named aggregate publication retains old seeded source on first failure, then qualifies actual updated counts',async()=>{
 const map=new Map(),meta=new Map(),bucket={put:async(key,body)=>map.set(key,body),get:async key=>map.has(key)?{size:Buffer.byteLength(map.get(key)),json:async()=>JSON.parse(map.get(key))}:null};
 const store={getMetadata:key=>meta.has(key)?{value:meta.get(key)}:null,setMetadata:(key,value)=>meta.set(key,value)};
 const seeded=usageObservations([social],{records:{[social.id]:old}});
 const failed=await collect([social],async()=>failedSource);
 const job={family:'usage',targets:[social.id]};
 const publication=await prepareBatchPublication({store,bucket,job,batch:failed,now:today});
 store.setMetadata('cloud:source:usage',publication.reference);
 const retained=await httpReadinessObservations(store,bucket,[social],seeded);
 assert.equal(retained.length,2);assert.ok(retained.every(row=>row.status==='retained'&&row.source===source&&row.value===null));assert.match(retained[0].gap,/last-known seeded 7/);
 const good=await collect([social],async()=>available),published=await prepareBatchPublication({store,bucket,job,batch:good,now:today});
 assert.equal((await readEvidence(bucket,published.reference,'usage')).source,'fleet-usage-aggregates');
 store.setMetadata('cloud:source:usage',published.reference);
 const current=await httpReadinessObservations(store,bucket,[social],seeded);
 assert.deepEqual(current.map(row=>row.value),[3,8]);assert.ok(current.every(row=>row.source===source&&row.context.scope==='Fleet Social production ledger'));
});
test('canonical ledger supersedes only live browser proxies and survives missing or corrupt evidence as retained historical readings',async()=>{
 const map=new Map(),meta=new Map(),bucket={put:async(key,body)=>map.set(key,body),get:async key=>map.has(key)?{size:Buffer.byteLength(map.get(key)),json:async()=>JSON.parse(map.get(key))}:null};
 const store={getMetadata:key=>meta.has(key)?{value:meta.get(key)}:null,setMetadata:(key,value)=>meta.set(key,value)};
 const database={prepare:()=>({get:()=>null,run:()=>{}})};
 const seeded=[...usageObservations([social,browser],{records:{[social.id]:{...old,source:'app-health.browser-report'},[browser.id]:{...old,source:'app-health.browser-report'}}}),
  ...usageObservations([social],{records:{[social.id]:old}})];
 const pristine=structuredClone(seeded),job={runId:'fixture',family:'usage',targets:[social.id]};
 const good=await collect([social],async()=>available),publication=await prepareBatchPublication({store,bucket,job,batch:good,now:today});
 commitBatchPublication({store,database,job,publication,now:today});
 assert.equal(meta.get('cloud:usage-authority:fleet-social'),source);
 const projectRows=async()=> (await httpReadinessObservations(store,bucket,[social,browser],seeded)).filter(row=>row.projectId===social.id);
 assert.deepEqual((await projectRows()).map(row=>[row.id,row.source,row.value]),[['monthly-local-proxy',source,3],['high-intent-events',source,8]]);
 assert.deepEqual((await httpReadinessObservations(store,bucket,[social,browser],seeded)).filter(row=>row.projectId===browser.id),seeded.filter(row=>row.projectId===browser.id));
 const failed=await collect([social],async()=>failedSource),failedPublication=await prepareBatchPublication({store,bucket,job:{...job,runId:'failed'},batch:failed,now:today});
 commitBatchPublication({store,database,job:{...job,runId:'failed'},publication:failedPublication,now:today});
 assert.ok((await projectRows()).every(row=>row.source===source&&row.status==='retained'&&row.value===null));
 const key=`evidence/usage/${failedPublication.reference.digest}.json`;
 for(const replacement of [null,'{}']){
  if(replacement===null)map.delete(key);else map.set(key,replacement);
  const restored=await projectRows();
  assert.equal(restored.length,2);assert.ok(restored.every(row=>row.source===source&&row.status==='retained'&&row.value===null));
  const browserOnly=(await httpReadinessObservations(store,bucket,[social],seeded.filter(row=>row.source==='app-health.browser-report'))).filter(row=>row.projectId===social.id);
  assert.ok(browserOnly.every(row=>row.source===source&&row.status==='failed'&&row.value===null));
 }
 meta.delete('cloud:usage-authority:fleet-social');
 assert.ok((await projectRows()).every(row=>row.source===source&&row.status==='retained'&&row.value===null));
 const alreadyRetained=usageObservations([social],{records:{[social.id]:{...old,status:'retained',lastAttemptAt:today,gap:'Last-known 7 users retained; refresh unavailable.'}}});
 assert.ok(alreadyRetained.every(row=>row.value===null&&row.status==='retained'));
 for(const method of [()=>map.delete(key),()=>map.set(key,'{}')]){
  method();
  assert.deepEqual(await httpReadinessObservations(store,bucket,[social],alreadyRetained),alreadyRetained);
 }
 assert.deepEqual(seeded,pristine);
});
