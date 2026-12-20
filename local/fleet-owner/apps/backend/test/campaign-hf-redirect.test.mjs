import test from 'node:test';
import assert from 'node:assert/strict';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { refreshCampaigns } from '../cloudflare/hosted-derived.mjs';

const project={id:'one',name:'One',lifecycle:{status:'active'},domains:['brand.example.com']};
const catalog={projects:[project],catalogRevision:'c'.repeat(64)},stageId='production-derived-fixture',seedDigest='a'.repeat(64);
const collectionUrl='https://huggingface.co/collections/owner/fixture-123';
const metadataUrl='https://huggingface.co/api/collections/owner/fixture-123';
const candidate={campaignId:'campaign-one',itemKey:'item-one',projectId:'one',targetRoot:'brand.example.com',provider:'huggingface',originalOutcome:'published',resultUrl:collectionUrl,recordedAt:'2026-12-10T00:00:00.000Z',dueAt:null,manifestHash:'d'.repeat(64),itemIdentity:'item-one',approvalDecidedAt:'2026-12-09T00:00:00.000Z',receiptDigest:'e'.repeat(64)};
const metadata={slug:'owner/fixture-123',private:false,items:[{id:'fixture'}]};
const location='https://evil.example.com/unapproved';
async function refresh(status,metadataResponse,{target=candidate,redirected=false}={}){
  const doc={format:'app-health.production-campaign-targets.v1',stageId,seedDigest,catalogRevision:catalog.catalogRevision,targets:[target]},encoded=new TextEncoder().encode(JSON.stringify(doc));
  const env={OWNER_STORE_ID:stageId,SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST:snapshotDigest(doc),COLLECTOR_TARGETS:{get:async()=>({size:encoded.byteLength,arrayBuffer:async()=>encoded.buffer})}};
  const previous={...target,state:'externally-verified',checkedAt:'2026-12-18T00:00:00.000Z',firstVerifiedAt:'2026-12-18T00:00:00.000Z',httpStatus:200,finalUrl:target.resultUrl};
  const map=new Map([['campaign-reconciliation:portfolio',{lastSuccessAt:previous.checkedAt,items:[previous]}]]);
  const store={getMetadata:key=>map.has(key)?{value:map.get(key)}:null,setMetadata:(key,value)=>map.set(key,value)};
  const requests=[];
  const fetchImpl=async(url,init)=>{
    requests.push(url);assert.equal(init.redirect,'manual');assert.equal(init.headers.authorization,undefined);
    if(url===target.resultUrl){
      const response=new Response(null,{status,headers:{location}});
      if(redirected)Object.defineProperty(response,'redirected',{value:true});
      return response;
    }
    assert.equal(url,metadataUrl);
    return metadataResponse();
  };
  assert.equal(await refreshCampaigns({env,runtime:{productionSeedDigest:seedDigest},catalog,store,now:'2026-12-20T00:00:00.000Z',fetchImpl}),true);
  return {requests,row:map.get('campaign-reconciliation:portfolio').items[0]};
}
test('manual HTML redirect statuses qualify only the original exact public Hugging Face collection API',async()=>{
  for(const status of [301,302,303,307,308]){
    const {requests,row}=await refresh(status,()=>Response.json(metadata));
    assert.deepEqual(requests,[collectionUrl,metadataUrl]);
    assert.equal(row.state,'externally-verified');assert.equal(row.provenance,'provider-metadata');
    assert.equal(row.httpStatus,status);assert.equal(row.metadataHttpStatus,200);assert.equal(row.metadataUrl,metadataUrl);
    assert.equal(row.firstVerifiedAt,'2026-12-18T00:00:00.000Z');
    for(const key of ['finalUrl','canonical','indexable','followState'])assert.equal(Object.hasOwn(row,key),false);
  }
  const boundary=await refresh(302,()=>new Response(JSON.stringify(metadata).padEnd(256000),{headers:{'content-type':'application/json'}}));
  assert.deepEqual(boundary.requests,[collectionUrl,metadataUrl]);assert.equal(boundary.row.state,'externally-verified');
});
test('redirected metadata, private/mismatched/malformed metadata and unapproved original paths never qualify',async()=>{
  for(const response of [
    ()=>new Response(null,{status:302,headers:{location}}),
    ()=>{const value=Response.json(metadata);Object.defineProperty(value,'redirected',{value:true});return value;},
    ()=>Response.json({...metadata,private:true}),
    ()=>Response.json({...metadata,slug:'owner/other'}),
    ()=>Response.json({...metadata,items:null}),
    ()=>new Response('not JSON',{headers:{'content-type':'application/json'}}),
    ()=>new Response(JSON.stringify(metadata),{headers:{'content-type':'text/html'}}),
    ()=>new Response(JSON.stringify(metadata).padEnd(256001),{headers:{'content-type':'application/json'}}),
  ]){
    const {requests,row}=await refresh(302,response);
    assert.deepEqual(requests,[collectionUrl,metadataUrl]);
    assert.equal(row.state,'not-verified');assert.equal(row.httpStatus,302);
    assert.equal(row.lastVerified.httpStatus,200);assert.equal(row.lastVerified.finalUrl,collectionUrl);
  }
  for(const options of [
    {target:{...candidate,resultUrl:'https://huggingface.co/owner/fixture-123'}},
    {target:{...candidate,provider:'medium',resultUrl:'https://medium.com/p/fixture'}},
    {redirected:true},
  ]){
    const {requests,row}=await refresh(302,()=>assert.fail('Only the approved collection may request metadata'),options);
    assert.deepEqual(requests,[options.target?.resultUrl??collectionUrl]);assert.equal(row.state,'not-verified');
  }
  const {requests,row}=await refresh(304,()=>assert.fail('Unlisted status may not request metadata'));
  assert.deepEqual(requests,[collectionUrl]);assert.equal(row.state,'not-verified');
});
