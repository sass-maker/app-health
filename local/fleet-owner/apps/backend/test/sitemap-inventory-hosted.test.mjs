import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync,existsSync,unlinkSync,rmdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectInventoryTarget } from '../../../scripts/run-sitemap-inventory.mjs';
import { reserveInventory,completeInventory,pinInventory,acceptInventory,inventoryPruneCandidates,beginInventoryPrune,finishInventoryPrune } from '../cloudflare/inventory-registry.mjs';
import { validateInventoryArtifact,inventoryArtifactDigest } from '../cloudflare/sitemap-inventory.mjs';
import { overlayStagingObservations,newerCollectorRecords,qualifiedCollectorFeed } from '../cloudflare/staging-collector-feed.mjs';
import { readinessObservations } from '../lib/dashboard-backend/readiness.mjs';
import { qualifyObservation,measurementContextText } from '../lib/dashboard-backend/measurement-contract.mjs';
import { parseSitemapXml } from '../lib/sitemap-xml.mjs';
import { snapshotDigest } from '../lib/store-snapshot.mjs';

const target={projectId:'fixture',surfaceUrl:'https://fixture.example/docs/'};
const timestamp='2026-12-18T01:00:00.000Z';

test('hosted sitemap collection preserves the exact public path scope and refuses incomplete sets',async()=>{
  const documents={
    'https://fixture.example/robots.txt':'Sitemap: https://fixture.example/sitemap.xml',
    'https://fixture.example/sitemap.xml':'<urlset><url><loc>https://fixture.example/docs/b</loc></url><url><loc>https://fixture.example/docs/a</loc></url><url><loc>https://fixture.example/elsewhere</loc></url><url><loc>https://unrelated.example/docs/a</loc></url></urlset>',
  };
  const fetchImpl=async url=>new Response(documents[url]??null,{status:documents[url]?200:404});
  const inventory=await collectInventoryTarget(target,{fetchImpl,now:timestamp});
  assert.deepEqual(inventory.urls,['https://fixture.example/docs/a','https://fixture.example/docs/b']);
  const document={format:'app-health.sitemap-inventory.v1',ownerStoreId:'production-fixture',seedDigest:'1'.repeat(64),...target,
    observedAt:timestamp,complete:true,urls:inventory.urls,sitemaps:inventory.sitemaps,fingerprint:inventory.fingerprint};
  const policy={identity:document.ownerStoreId,seedDigest:document.seedDigest,target,now:timestamp};
  const artifact=validateInventoryArtifact(document,policy);
  assert.equal(inventoryArtifactDigest(artifact),inventoryArtifactDigest({...artifact,observedAt:'2026-12-18T02:00:00.000Z'}));
  assert.throws(()=>validateInventoryArtifact({...document,urls:[...document.urls].reverse()},policy),/URL set/);
  const invalidUrls=['https://fixture.example/docs-other/'];
  assert.throws(()=>validateInventoryArtifact({...document,urls:invalidUrls,fingerprint:snapshotDigest(invalidUrls)},policy),/URL set/);
  documents['https://fixture.example/sitemap.xml']='<sitemapindex><sitemap><loc>https://fixture.example/missing.xml</loc></sitemap></sitemapindex>';
  assert.equal(await collectInventoryTarget(target,{fetchImpl,now:timestamp}),null);
});

test('artifact capacity retains both accepted generations and a pending lease; abandoned reservations can retire',()=>{
  const values=new Map();
  const store={getMetadata:key=>values.has(key)?{value:structuredClone(values.get(key))}:null,setMetadata:(key,value)=>values.set(key,structuredClone(value)),listMetadata:()=>Array.from(values,([key,value])=>({key,value:structuredClone(value)}))};
  const digest=index=>String(index).repeat(64),clock=index=>new Date(Date.parse(timestamp)+index*1000).toISOString();
  const row=index=>({...target,artifactDigest:digest(index)});
  const upload=(index,time)=>{reserveInventory(store,target,digest(index),clock(time));completeInventory(store,target,digest(index),clock(time));};
  const accept=(index,time)=>{pinInventory(store,[row(index)],clock(time));acceptInventory(store,[row(index)]);};
  upload(1,1);accept(1,2);upload(2,3);accept(2,4);
  reserveInventory(store,target,digest(3),clock(5)); // Interrupted before R2 commit.
  assert.throws(()=>reserveInventory(store,target,digest(4),clock(6)),/retention capacity/);
  assert.equal(beginInventoryPrune(store,target,digest(1),clock(10_000)),false);
  assert.deepEqual(inventoryPruneCandidates(store,clock(300)),[]); // Future-skewed import cannot expire server lease.
  assert.deepEqual(inventoryPruneCandidates(store,clock(7300)),[{...target,digest:digest(3)}]);
  assert.equal(beginInventoryPrune(store,target,digest(3),clock(7300)),true);
  assert.throws(()=>reserveInventory(store,target,digest(3),clock(7301)),/being retired/);
  finishInventoryPrune(store,target,digest(3));
  upload(4,7302); // Interrupted after R2 commit; available but not yet accepted.
  accept(2,7303);assert.deepEqual(inventoryPruneCandidates(store,clock(7600)),[]);
  assert.deepEqual(inventoryPruneCandidates(store,clock(14600)),[{...target,digest:digest(4)}]);
  accept(4,14601); // A committed exchange can safely pin and import after the lease, before retirement.
  assert.deepEqual(inventoryPruneCandidates(store,clock(14602)),[{...target,digest:digest(1)}]);
  assert.equal(beginInventoryPrune(store,target,digest(1),clock(14602)),true);finishInventoryPrune(store,target,digest(1));
  assert.deepEqual(inventoryPruneCandidates(store,clock(14603)),[]);
});

test('strict sitemap XML ignores extension locations and rejects incomplete, ambiguous and unbounded documents',async()=>{
  const valid='<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1"><url><loc>https://fixture.example/docs/a?x=1&amp;y=2</loc><image:image><image:loc>https://fixture.example/docs/image.png</image:loc></image:image></url></urlset>';
  assert.deepEqual(parseSitemapXml(valid).locations,['https://fixture.example/docs/a?x=1&y=2']);
  for(const xml of [valid.slice(0,-9),'<urlset><url><loc>https://fixture.example/docs/a</loc><loc>https://fixture.example/docs/b</loc></url></urlset>','<!DOCTYPE urlset [<!ENTITY a SYSTEM "file:///private">]><urlset/>','<urlset><url><loc>&unknown;</loc></url></urlset>','<urlset>'+ '<loc>'.repeat(100_000)])assert.throws(()=>parseSitemapXml(xml),/Invalid sitemap XML|work limit/);
  assert.throws(()=>parseSitemapXml(valid,{signal:AbortSignal.abort()}),/abort/i);
  assert.throws(()=>parseSitemapXml(valid,{deadline:Date.now()-1}),/deadline/);
  const inventory=await collectInventoryTarget(target,{fetchImpl:async url=>new Response(url.endsWith('robots.txt')?'':valid),now:timestamp});
  assert.equal(inventory.urls.length,1);
  assert.equal(await collectInventoryTarget(target,{fetchImpl:async url=>new Response(url.endsWith('robots.txt')?'':valid.slice(0,-9)),now:timestamp}),null);
});


test('an enabled sitemap runner fails with a legacy manifest that has no inventory targets',()=>{
  const directory=mkdtempSync(join(tmpdir(),'inventory-empty-manifest-')),input=join(directory,'targets.json'),output=join(directory,'result.json');
  const stageId='staging-fixture';
  try{
    writeFileSync(input,JSON.stringify({format:'app-health.staging-targets.v1',stageId,seedDigest:'1'.repeat(64),targets:{domains:[],search:[],performance:[]}}));
    const child=spawnSync(process.execPath,[fileURLToPath(new URL('../../../scripts/run-sitemap-inventory.mjs',import.meta.url)),input,output],{env:{...process.env,FLEET_STAGE_ID:stageId},encoding:'utf8'});
    assert.equal(child.status,1);assert.match(child.stderr,/failed before qualified publication/);assert.equal(existsSync(output),false);
  }finally{unlinkSync(input);if(existsSync(output))unlinkSync(output);rmdirSync(directory);}
});


test('malformed persisted inventory summaries cannot suppress a newer qualified observation',()=>{
  const malformed={...target,observedAt:'not a timestamp',total:-1,sitemapCount:1,complete:true,provenance:'migration-public-probe',archiveDigest:'1'.repeat(64),fingerprint:'2'.repeat(64)};
  const latest={...target,observedAt:timestamp,total:7,sitemapCount:1,complete:true,artifactDigest:'3'.repeat(64),fingerprint:'4'.repeat(64)};
  const payload={generatedAt:timestamp,outcomes:{indexCoverage:[{projectId:target.projectId,domain:target.surfaceUrl,indexCoverage:{hostedInventory:malformed,total:null,indexedPercentage:null,observedAt:null}}]}};
  const identity='production-fixture',seedDigest='5'.repeat(64),family='sitemap-inventory',recordKey=`${target.projectId}:${target.surfaceUrl}`;
  const accepted=qualifiedCollectorFeed({format:'app-health.production-observations.v1',stageId:identity,seedDigest,family,finishedAt:timestamp,rows:[latest]},{stageId:identity,seedDigest,targets:{[family]:[target]}},timestamp);
  for(const prior of [{...latest,observedAt:'invalid'},{...latest,observedAt:'2030-01-01T00:00:00Z'},{...latest,total:-1}]){
    const merged=newerCollectorRecords({[recordKey]:prior},accepted.records,family,timestamp);
    assert.equal(merged[recordKey].total,7);
    const qualified=overlayStagingObservations({getMetadata:key=>key.endsWith(':sitemap-inventory')?{value:merged}:null},payload,timestamp);
    assert.equal(qualified.outcomes.indexCoverage[0].indexCoverage.hostedInventory.total,7);
  }
  const withLive=overlayStagingObservations({getMetadata:key=>key.endsWith(':sitemap-inventory')?{value:accepted.records}:null},payload,timestamp);
  assert.equal(withLive.outcomes.indexCoverage[0].indexCoverage.hostedInventory.total,7);
  const missing=overlayStagingObservations({getMetadata:()=>null},payload,timestamp);
  assert.equal(missing.outcomes.indexCoverage[0].indexCoverage.hostedInventory,undefined);
  const reading=readinessObservations([{id:target.projectId,name:'Fixture',audience:'public',status:'active',lifecycle:{status:'active'}}],withLive).find(row=>row.id.startsWith('indexCoverage:inventory:'));
  assert.equal(qualifyObservation(reading,timestamp).measurement.state,'missing');assert.match(reading.gap,/No fingerprint-matched/);
  const partial=structuredClone(withLive);Object.assign(partial.outcomes.indexCoverage[0].indexCoverage,{total:5,indexed:1,checked:1,inventoryObservedAt:'2026-12-17T00:00:00Z'});
  const partialReading=readinessObservations([{id:target.projectId,name:'Fixture',audience:'public',status:'active',lifecycle:{status:'active'}}],partial).find(row=>row.id.startsWith('indexCoverage:inventory:'));
  const qualifiedPartial=qualifyObservation(partialReading,timestamp);assert.equal(qualifiedPartial.measurement.state,'missing');assert.equal(qualifiedPartial.context.denominator,5);
  assert.match(measurementContextText(qualifiedPartial),/historical sitemap inventory/);assert.doesNotMatch(measurementContextText(qualifiedPartial),/current sitemap inventory/);
});
