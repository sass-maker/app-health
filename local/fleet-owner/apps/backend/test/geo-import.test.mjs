import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { outcomeProjection } from '../lib/dashboard-backend/outcome-projection.mjs';
import { qualifyGeoPolicy,readGeoPolicy,qualifyGeoBatch,reserveGeoBatch,persistGeoBatch,completeGeoBatch,
  geoBatchKey,geoImportStatus,readGeoBatch,overlayHostedGeo } from '../cloudflare/geo-import.mjs';

const identity='production-fixture',seedDigest='a'.repeat(64),projectId='fixture',rootDomain='fixture-public.net';
const at=Date.parse('2026-12-18T16:00:00Z'),date='2026-12-18';
const root={projectId,rootDomain,queries:['brand','exact-domain','category','problem'].map(kind=>({id:kind,kind,text:`Fixture ${kind}`}))};
const policy={format:'app-health.geo-root-policy.v1',ownerStoreId:identity,seedDigest,roots:[root]},policyDigest=snapshotDigest(policy);
const catalog={projects:[{id:projectId,lifecycle:{status:'active'},domains:[rootDomain]}]};
const baselineAt='2026-11-07T12:00:00.000Z';
const row={projectId,domain:rootDomain,name:'Fixture',observedAt:baselineAt,status:'absent',queries:4,runCount:2,classes:{A:0,B:0,C:4},
 coverage:{scope:'root-search',expected:4,observed:4,complete:true,observedAt:baselineAt,missing:[],legacy:{expected:2,observed:2,complete:true,observedAt:baselineAt}},
 observations:root.queries.map(q=>({qid:q.id,query:q.text,kind:q.kind,class:'C',source:'web-search'})),
 topThree:{label:'GEO top-three rate',observedAt:baselineAt,value:0,series:[{observedAt:baselineAt,value:0}]},
 pageOne:{label:'GEO page-one rate',observedAt:baselineAt,value:0,series:[{observedAt:baselineAt,value:0}]}};
const other={projectId:'other',domain:'other-public.net',observedAt:baselineAt,status:'top-three',coverage:{scope:'legacy-panel',expected:2,observed:2,complete:true,observedAt:baselineAt}};
const baseline={generatedAt:baselineAt,outcomes:{geoAwareness:[row,other]}};
function input(day=date){return {format:'app-health.geo-root-batch.v1',policyDigest,date:day,observations:root.queries.map((q,i)=>({
 date:day,product:projectId,qid:q.id,query:q.text,source:'web-search',class:i===0?'A':i===1?'B':'C',
 top:[i===0?`https://${rootDomain}/?via=search#part`:'https://public-result.net/', 'https://second-result.net/fact'],notes:'Observed top organic results for this exact query.'}))};}
function storeFixture(){const map=new Map();return {getMetadata:key=>map.has(key)?{value:structuredClone(map.get(key))}:null,setMetadata:(key,value)=>map.set(key,structuredClone(value))};}
function bucketFixture(){const map=new Map();return {map,fail:false,
 put:async function(key,body,options){if(this.fail)throw Error('synthetic upload failure');if(map.has(key)&&options?.onlyIf?.etagDoesNotMatch==='*')return null;map.set(key,body);return {};},
 get:async key=>map.has(key)?{size:new TextEncoder().encode(map.get(key)).length,json:async()=>JSON.parse(map.get(key))}:null};}
const qualify=values=>qualifyGeoBatch(values,policy,policyDigest);

test('seed- and digest-bound policy accepts only current exact four-query roots',async()=>{
 const bucket=bucketFixture();await bucket.put(`geo-policy/${identity}/${seedDigest}/${policyDigest}.json`,JSON.stringify(policy));
 const qualification={identity,seedDigest,policyDigest,catalog};
 assert.deepEqual(await readGeoPolicy(bucket,qualification),policy);
 assert.throws(()=>qualifyGeoPolicy(policy,{...qualification,identity:'production-other'}));
 assert.throws(()=>qualifyGeoPolicy(policy,{...qualification,policyDigest:'b'.repeat(64)}));
 assert.throws(()=>qualifyGeoPolicy(policy,{...qualification,catalog:{projects:[]}}));
 for(const mutator of [p=>p.roots[0].queries[1].id='brand',p=>p.roots[0].queries[1].kind='brand',p=>p.roots[0].rootDomain='unrelated.net']){
  const changed=structuredClone(policy);mutator(changed);
  assert.throws(()=>qualifyGeoPolicy(changed,{...qualification,policyDigest:snapshotDigest(changed)}));
 }
});
test('complete exact batches preserve observed URLs but reject partial, duplicate, unsafe, differing and invalid classes',()=>{
 assert.equal(qualify(input()).observations.length,4);const reversed=input();reversed.observations.reverse();assert.equal(snapshotDigest(qualify(reversed)),snapshotDigest(qualify(input())));
 const values=[
  data=>data.observations.pop(),
  data=>data.observations[1]=data.observations[0],
  data=>data.observations[0].query='different',
  data=>data.observations[0].class='B',
  data=>data.observations[0].source='api-model',
  data=>data.observations[1].top[0]='http://127.0.0.1/private',
  data=>data.observations[1].top[0]='https://account:password@private-result.net/',
  data=>data.observations[1].top[0]='https://internal.local/',
  data=>data.observations[1].top[0]=data.observations[1].top[1],
  data=>data.observations[1].product=[projectId],
  data=>data.observations[1].notes='short',
  data=>data.observations[1].date='2026-12-19',
  data=>data.date='2026-02-30',
 ];
 for(const change of values){const data=input();change(data);assert.throws(()=>qualify(data));}
 const none=input();none.observations[3].top=[];none.observations[3].notes='No organic results were returned for the exact live query.';assert.equal(qualify(none).observations.length,4);
});
test('reservation survives upload failure; atomic completion and exact immutable replay retain broader history',async()=>{
 const store=storeFixture(),bucket=bucketFixture(),batch=qualify(input());store.setMetadata('cloud:runtime',{ownerStoreId:identity,productionSeedDigest:seedDigest});
 const reservation=reserveGeoBatch(store,batch,policy,baseline,at);
 const duplicate=reserveGeoBatch(store,batch,policy,baseline,at+1000);
 assert.deepEqual(reservation,duplicate);assert.equal(geoImportStatus(store,policy,policyDigest).pending.digest,reservation.digest);
 const conflict=input();conflict.observations[0].notes+=' Different evidence.';
 assert.throws(()=>reserveGeoBatch(store,qualify(conflict),policy,baseline,at),/awaiting completion/);
 bucket.fail=true;await assert.rejects(persistGeoBatch(bucket,batch,reservation.digest));
 assert.deepEqual(overlayHostedGeo(store,baseline),baseline);
 bucket.fail=false;
 // Exact interrupted reservations remain recoverable after the normal admission window.
 const retry=reserveGeoBatch(store,batch,policy,baseline,at+4*86_400_000);
 await persistGeoBatch(bucket,batch,retry.digest);await persistGeoBatch(bucket,batch,retry.digest);
 const completed=completeGeoBatch(store,batch,retry,at+4*86_400_000);assert.equal(completed.created,true);
 assert.equal(completeGeoBatch(store,batch,retry,at+4*86_400_000).created,false);
 assert.equal(bucket.map.size,1);
 assert.equal(reserveGeoBatch(store,batch,policy,baseline,at+7*86_400_000).existing.digest,retry.digest);
 assert.throws(()=>reserveGeoBatch(store,qualify(conflict),policy,baseline,at),/already owns this date/);
 assert.deepEqual(await readGeoBatch(bucket,store,identity,seedDigest,date),batch);
 const projection=overlayHostedGeo(store,baseline,new Date(at+4*86_400_000).toISOString());
 assert.equal(projection.hostedGeo.state,'fresh');assert.equal(projection.hostedGeo.roots,1);assert.deepEqual(projection.hostedGeo.coverage,{expected:4,observed:4,complete:true});
 const envelope=outcomeProjection(projection,'geo-awareness',{now:new Date(at+4*86_400_000).toISOString()}).source;assert.equal(envelope.state,'stale');assert.equal(envelope.rootBatch.state,'fresh');

 assert.deepEqual(projection.outcomes.geoAwareness[1],other);
 const current=projection.outcomes.geoAwareness[0];assert.deepEqual(current.classes,{A:1,B:1,C:2});
 assert.equal(current.topThree.value,25);assert.equal(current.pageOne.value,50);assert.equal(current.runCount,3);
 assert.equal(current.topThree.series.length,2);assert.equal(current.observations[0].previousClass,'C');
 assert.deepEqual(current.coverage.legacy,row.coverage.legacy);assert.equal(current.hostedImport.date,date);
 const next=qualify(input('2026-12-22')),later=reserveGeoBatch(store,next,policy,baseline,at+4*86_400_000);
 await persistGeoBatch(bucket,next,later.digest);completeGeoBatch(store,next,later,at+4*86_400_000);
 assert.equal(overlayHostedGeo(store,baseline).outcomes.geoAwareness[0].runCount,4);
 assert.equal(geoImportStatus(store,policy,policyDigest).runs.length,2);
 store.setMetadata('cloud:runtime',{ownerStoreId:'staging-fixture',stagingSeedDigest:seedDigest});assert.deepEqual(overlayHostedGeo(store,baseline),baseline);
 store.setMetadata('cloud:runtime',{ownerStoreId:'production-other',productionSeedDigest:seedDigest});assert.deepEqual(overlayHostedGeo(store,baseline),baseline);
 store.setMetadata('cloud:runtime',{ownerStoreId:identity,productionSeedDigest:seedDigest});

 const key=geoBatchKey(identity,seedDigest,policyDigest,date,retry.digest);bucket.map.set(key,'{}');
 await assert.rejects(readGeoBatch(bucket,store,identity,seedDigest,date),/integrity/);
});
test('new backdated and future batches cannot reserve or create evidence',()=>{
 const store=storeFixture();
 assert.throws(()=>reserveGeoBatch(store,qualify(input('2026-12-16')),policy,baseline,at),/today|current/);
 assert.throws(()=>reserveGeoBatch(store,qualify(input('2026-12-19')),policy,baseline,at),/today|current/);
});
