import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { readinessObservations } from '../lib/dashboard-backend/readiness.mjs';
import { qualifyObservation } from '../lib/dashboard-backend/measurement-contract.mjs';
import { outcomeProjection } from '../lib/dashboard-backend/outcome-projection.mjs';
import { qualifyGeoPolicy,readGeoPolicy,qualifyGeoBatch,reserveGeoBatch,persistGeoBatch,completeGeoBatch,
  geoBatchKey,geoImportStatus,readGeoBatch,overlayHostedGeo,replayAcceptedGeoBatch } from '../cloudflare/geo-import.mjs';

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
 const reassigned={projects:[{...catalog.projects[0],domains:['new-site.net'],websiteUrl:`https://${rootDomain}/`},{id:'new-owner',lifecycle:{status:'active'},domains:[rootDomain]}]};
 assert.throws(()=>qualifyGeoPolicy(policy,{...qualification,catalog:reassigned}),/current product catalog/);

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
  data=>data.observations[1].top[0]=data.observations[1].top[1]+'#section',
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
 let bucketReads=0;const guarded={get:async()=>{bucketReads++;throw Error('Do not access other seed');}};await assert.rejects(readGeoBatch(guarded,store,identity,'b'.repeat(64),date));assert.equal(bucketReads,0);

 const projection=overlayHostedGeo(store,baseline,new Date(at+4*86_400_000).toISOString(),policyDigest,catalog.projects);
 assert.equal(projection.hostedGeo.state,'fresh');assert.equal(projection.hostedGeo.roots,1);assert.deepEqual(projection.hostedGeo.coverage,{expected:4,observed:4,complete:true});
 const envelope=outcomeProjection(projection,'geo-awareness',{now:new Date(at+4*86_400_000).toISOString()}).source;assert.equal(envelope.state,'stale');assert.equal(envelope.rootBatch.state,'fresh');
 const sole=structuredClone(projection);sole.outcomes.geoAwareness=sole.outcomes.geoAwareness.slice(0,1);
 assert.equal(outcomeProjection(sole,'geo-awareness',{now:new Date(at+4*86_400_000).toISOString()}).source.state,'stale');
 sole.outcomes.geoAwareness[0].coverage.legacy={expected:2,observed:0,complete:false,observedAt:null};
 const incomplete=outcomeProjection(sole,'geo-awareness',{now:new Date(at+4*86_400_000).toISOString()}).source;assert.equal(incomplete.state,'stale');assert.equal(incomplete.rootBatch.state,'fresh');


 assert.deepEqual(projection.outcomes.geoAwareness[1],other);
 const current=projection.outcomes.geoAwareness[0];assert.deepEqual(current.classes,{A:1,B:1,C:2});
 assert.equal(current.topThree.value,25);assert.equal(current.pageOne.value,50);assert.equal(current.runCount,3);
 const readiness=readinessObservations(catalog.projects,projection,{}).filter(row=>row.source==='geoAwareness');assert.ok(readiness.every(item=>item.gap.includes('4 completed / 4 configured')));
 assert.equal(current.topThree.series.length,2);assert.equal(current.observations[0].previousClass,'C');
 assert.deepEqual(current.coverage.legacy,row.coverage.legacy);assert.equal(current.hostedImport.date,date);
 const next=qualify(input('2026-12-22')),later=reserveGeoBatch(store,next,policy,baseline,at+4*86_400_000);
 await persistGeoBatch(bucket,next,later.digest);completeGeoBatch(store,next,later,at+4*86_400_000);
 assert.equal(overlayHostedGeo(store,baseline,new Date(at+4*86_400_000).toISOString(),policyDigest,catalog.projects).outcomes.geoAwareness[0].runCount,4);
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

test('a qualified new current owner gets a first sample without archived-owner history',async()=>{
 const store=storeFixture(),bucket=bucketFixture();store.setMetadata('cloud:runtime',{ownerStoreId:identity,productionSeedDigest:seedDigest});
 const old={...baseline,outcomes:{geoAwareness:[{...row,projectId:'archived'}]}};
 const batch=qualify(input()),reservation=reserveGeoBatch(store,batch,policy,old,at,[{...catalog.projects[0],name:'Current Fixture'}]);
 await persistGeoBatch(bucket,batch,reservation.digest);completeGeoBatch(store,batch,reservation,at);
 const projected=overlayHostedGeo(store,old,new Date(at).toISOString(),policyDigest,catalog.projects).outcomes.geoAwareness;
 assert.equal(projected.length,2);assert.deepEqual(projected[0],old.outcomes.geoAwareness[0]);assert.equal(projected[1].name,'Current Fixture');
 assert.equal(projected[1].runCount,1);assert.ok(projected[1].observations.every(item=>item.previousClass===null));
});
test('policy rotation preserves raw replay and excludes removed or replaced measurements from current qualification',async()=>{
 const store=storeFixture(),bucket=bucketFixture();store.setMetadata('cloud:runtime',{ownerStoreId:identity,productionSeedDigest:seedDigest});
 const initial=qualify(input()),first=reserveGeoBatch(store,initial,policy,baseline,at);
 await persistGeoBatch(bucket,initial,first.digest);completeGeoBatch(store,initial,first,at);
 const rotatedRoot={projectId:'other',rootDomain:'other-public.net',queries:root.queries.map(q=>({...q,id:'other-'+q.id,text:'Other '+q.kind}))};
 const allProjects=[...catalog.projects,{id:'other',name:'Other',lifecycle:{status:'active'},domains:['other-public.net']}];
 const rotatedPolicy={...policy,roots:[rotatedRoot]},digest=snapshotDigest(rotatedPolicy),nextDate='2026-12-19',next=at+86_400_000;
 const rotatedBody={...input(nextDate),policyDigest:digest,observations:rotatedRoot.queries.map(q=>({product:'other',qid:q.id,query:q.text,class:'C',source:'web-search',date:nextDate,notes:'Qualified organic search result for this fixed query.',top:['https://public-result.net/','https://second-result.net/']}))};
 const batch=qualifyGeoBatch(rotatedBody,rotatedPolicy,digest),reservation=reserveGeoBatch(store,batch,rotatedPolicy,baseline,next,[{id:'other',name:'Other'}]);
 await persistGeoBatch(bucket,batch,reservation.digest);completeGeoBatch(store,batch,reservation,next);
 const projection=overlayHostedGeo(store,baseline,new Date(next).toISOString(),digest,allProjects),old=projection.outcomes.geoAwareness.find(item=>item.projectId===projectId);
 assert.equal(old.hostedImport.scope,'historical-policy');assert.equal(old.status,'retained');assert.equal(projection.hostedGeo.roots,1);assert.equal(projection.hostedGeo.state,'fresh');
 const readings=readinessObservations(catalog.projects,projection,{}).filter(item=>item.source==='geoAwareness');assert.ok(readings.every(item=>qualifyObservation(item,new Date(next).toISOString()).measurement.state==='retained'));
 const previous=await replayAcceptedGeoBatch(bucket,store,identity,seedDigest,input());assert.equal(previous.created,false);assert.equal(previous.digest,first.digest);
 const conflict=input();conflict.observations[0].notes+=' Changed.';await assert.rejects(replayAcceptedGeoBatch(bucket,store,identity,seedDigest,conflict),/already owns/);
 const reverted=overlayHostedGeo(store,baseline,new Date(next).toISOString(),policyDigest,allProjects);assert.equal(reverted.hostedGeo.state,'historical');assert.ok(reverted.outcomes.geoAwareness.every(item=>item.status==='retained'));
 const disabled=overlayHostedGeo(store,baseline,new Date(next).toISOString());assert.equal(disabled.hostedGeo.state,'historical');assert.ok(disabled.outcomes.geoAwareness.every(item=>item.status==='retained'));
 // The same current owner's changed query is a new baseline, not a comparison with the old panel.
 const amendedRoot={...root,queries:root.queries.map((q,i)=>i===0?{...q,text:'New exact brand phrase'}:q)},amendedPolicy={...policy,roots:[amendedRoot]},amendedDigest=snapshotDigest(amendedPolicy);
 const changed=input('2026-12-20');changed.policyDigest=amendedDigest;changed.observations[0].query=amendedRoot.queries[0].text;
 const changedBatch=qualifyGeoBatch(changed,amendedPolicy,amendedDigest),changedReservation=reserveGeoBatch(store,changedBatch,amendedPolicy,baseline,at+2*86_400_000);
 assert.equal(changedReservation.projection[0].runCount,1);assert.equal(changedReservation.projection[0].retainedGeo.hostedImport.policyDigest,policyDigest);
 await persistGeoBatch(bucket,changedBatch,changedReservation.digest);completeGeoBatch(store,changedBatch,changedReservation,at+2*86_400_000);
 const continued=structuredClone(changed);continued.date='2026-12-21';for(const item of continued.observations)item.date=continued.date;
 const continuedBatch=qualifyGeoBatch(continued,amendedPolicy,amendedDigest),continuedReservation=reserveGeoBatch(store,continuedBatch,amendedPolicy,baseline,at+3*86_400_000);
 assert.equal(continuedReservation.projection[0].runCount,2);assert.equal(continuedReservation.projection[0].retainedGeo.hostedImport.policyDigest,policyDigest);

});

test('previous query-ID-ordered pending reservation resumes with its exact immutable digest',async()=>{
 const store=storeFixture(),bucket=bucketFixture(),batch=qualify(input());
 const legacy={...batch,observations:[...batch.observations].sort((a,b)=>a.qid.localeCompare(b.qid))},oldDigest=snapshotDigest(legacy);
 assert.notEqual(oldDigest,snapshotDigest(batch));
 store.setMetadata('cloud:geo-root-import',{runs:[],projection:[],pending:{date:batch.date,policyDigest,digest:oldDigest,reservedAt:new Date(at).toISOString()}});
 const reservation=reserveGeoBatch(store,batch,policy,baseline,at+1000);
 assert.deepEqual(reservation.batch,legacy);assert.equal(reservation.digest,oldDigest);
 await persistGeoBatch(bucket,reservation.batch,reservation.digest);completeGeoBatch(store,reservation.batch,reservation,at+1000);
 assert.equal(snapshotDigest(await readGeoBatch(bucket,store,identity,seedDigest,date)),oldDigest);
});
test('equal or newer unrelated legacy and previous-domain baselines cannot hide a qualified current panel',async()=>{
 for(const previous of [{...row,domain:'old-public.net',observedAt:'2026-12-18T18:00:00.000Z'},{...row,domain:'old-public.net',coverage:{...row.coverage,legacy:{expected:2,observed:0,complete:false,observedAt:null}},observedAt:'2026-12-18T18:00:00.000Z'},{...row,coverage:{...row.coverage,scope:'legacy-panel'},observedAt:'2026-12-18T12:00:00.000Z'}]){
  const store=storeFixture(),bucket=bucketFixture(),old={...baseline,outcomes:{geoAwareness:[previous]}};store.setMetadata('cloud:runtime',{ownerStoreId:identity,productionSeedDigest:seedDigest});
  const batch=qualify(input()),reservation=reserveGeoBatch(store,batch,policy,old,at,catalog.projects);
  await persistGeoBatch(bucket,batch,reservation.digest);completeGeoBatch(store,batch,reservation,at);
  const result=overlayHostedGeo(store,old,new Date(at).toISOString(),policyDigest,catalog.projects).outcomes.geoAwareness[0];
  assert.equal(result.topThree.value,25);assert.equal(result.coverage.scope,'root-search');assert.equal(result.queries,4);assert.equal(result.retainedGeo.domain,previous.domain);
  if(previous.coverage.scope==='root-search'){
   assert.deepEqual(result.coverage.legacy,previous.coverage.legacy);
   const projected=overlayHostedGeo(store,old,new Date(at).toISOString(),policyDigest,catalog.projects),source=outcomeProjection(projected,'geo-awareness',{now:new Date(at).toISOString()}).source;assert.equal(source.state,'stale');assert.equal(source.rootBatch.state,'fresh');
  }
 }
});
test('stored website-only ownership is historical after the explicit-domain upgrade',async()=>{
 const store=storeFixture(),bucket=bucketFixture();store.setMetadata('cloud:runtime',{ownerStoreId:identity,productionSeedDigest:seedDigest});
 const batch=qualify(input()),reservation=reserveGeoBatch(store,batch,policy,baseline,at,catalog.projects);
 await persistGeoBatch(bucket,batch,reservation.digest);completeGeoBatch(store,batch,reservation,at);
 const moved=[{...catalog.projects[0],domains:['new-root.net'],websiteUrl:`https://${rootDomain}/`},{id:'current-owner',lifecycle:{status:'active'},domains:[rootDomain]}];
 const result=overlayHostedGeo(store,baseline,new Date(at).toISOString(),policyDigest,moved);assert.equal(result.hostedGeo.state,'historical');assert.equal(result.outcomes.geoAwareness[0].status,'retained');
 const readings=readinessObservations(moved,result,{}).filter(item=>item.projectId===projectId&&item.source==='geoAwareness');assert.ok(readings.every(item=>qualifyObservation(item,new Date(at).toISOString()).measurement.state==='retained'));
 assert.equal(snapshotDigest(await readGeoBatch(bucket,store,identity,seedDigest,date)),reservation.digest);
});

test('two replacement batches keep the newest prior hosted policy link with or without a seed baseline row',async()=>{
 for(const existingBaseline of [baseline,{...baseline,outcomes:{geoAwareness:[]}}]){
  const store=storeFixture(),bucket=bucketFixture();store.setMetadata('cloud:runtime',{ownerStoreId:identity,productionSeedDigest:seedDigest});
  const projects=[{...catalog.projects[0],domains:[rootDomain,'new-root.net']}],secondRoot={...root,rootDomain:'new-root.net'},thirdRoot={...secondRoot,queries:secondRoot.queries.map((q,i)=>i===0?{...q,text:'Replacement brand phrase'}:q)};
  const policies=[policy,{...policy,roots:[secondRoot]},{...policy,roots:[thirdRoot]},{...policy,roots:[thirdRoot]}];
  for(const [index,selected] of policies.entries()){
   const instant=at+index*86_400_000,day=new Date(instant).toISOString().slice(0,10),digest=snapshotDigest(selected),selectedRoot=selected.roots[0];
   const submitted={...input(day),policyDigest:digest,observations:selectedRoot.queries.map(q=>({date:day,product:projectId,qid:q.id,query:q.text,source:'web-search',class:'C',top:['https://public-result.net/','https://second-result.net/'],notes:'Qualified live organic results for exact root query.'}))};
   const batch=qualifyGeoBatch(submitted,selected,digest),reservation=reserveGeoBatch(store,batch,selected,existingBaseline,instant,projects);
   await persistGeoBatch(bucket,batch,reservation.digest);completeGeoBatch(store,batch,reservation,instant);
   if(index>=2){
    const projected=overlayHostedGeo(store,existingBaseline,new Date(instant).toISOString(),digest,projects),current=projected.outcomes.geoAwareness.find(item=>item.projectId===projectId);
    assert.equal(current.retainedGeo.hostedImport.date,'2026-12-19');assert.equal(current.domain,'new-root.net');
   }
  }
 }
});
