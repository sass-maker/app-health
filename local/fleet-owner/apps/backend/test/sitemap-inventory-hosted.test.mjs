import test from 'node:test';
import assert from 'node:assert/strict';
import { collectInventoryTarget } from '../../../scripts/run-sitemap-inventory.mjs';
import { reserveInventory,completeInventory,pinInventory,acceptInventory,inventoryPruneCandidates,finishInventoryPrune } from '../cloudflare/inventory-registry.mjs';
import { validateInventoryArtifact,inventoryArtifactDigest } from '../cloudflare/sitemap-inventory.mjs';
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

test('artifact capacity is bounded before R2 writes and retirement preserves current and previous sets',()=>{
  const values=new Map();
  const store={getMetadata:key=>values.has(key)?{value:structuredClone(values.get(key))}:null,setMetadata:(key,value)=>values.set(key,structuredClone(value)),listMetadata:()=>Array.from(values,([key,value])=>({key,value:structuredClone(value)}))};
  const digest=index=>String(index).repeat(64),clock=index=>new Date(Date.parse(timestamp)+index*1000).toISOString();
  const row=index=>({...target,artifactDigest:digest(index)});
  const upload=(index,time)=>{reserveInventory(store,target,digest(index),clock(time));completeInventory(store,target,digest(index),clock(time));};
  const accept=(index,time)=>{pinInventory(store,[row(index)],clock(time),clock(time));acceptInventory(store,[row(index)],clock(time));};
  upload(1,1);accept(1,2);upload(2,3);accept(2,4);upload(3,5);
  assert.throws(()=>reserveInventory(store,target,digest(4),clock(6)),/retention capacity/);
  assert.throws(()=>finishInventoryPrune(store,target,digest(1)),/referenced/);
  accept(3,7);
  assert.deepEqual(inventoryPruneCandidates(store),[{...target,digest:digest(1)}]);
  assert.throws(()=>reserveInventory(store,target,digest(1),clock(8)),/being retired/);
  finishInventoryPrune(store,target,digest(1));
  assert.deepEqual(inventoryPruneCandidates(store),[]);
  upload(4,9);
  assert.throws(()=>reserveInventory(store,target,digest(5),clock(10)),/retention capacity/);
  upload(4,10); // Retry of the same pending content consumes no additional slot.
});
