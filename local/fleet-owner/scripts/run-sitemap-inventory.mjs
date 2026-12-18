#!/usr/bin/env node
import { Resolver } from 'node:dns/promises';
import https from 'node:https';
import { execFile } from 'node:child_process';
import { mkdtemp,readFile,rmdir,unlink,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { existsSync,realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath,pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { inventorySitemap } from '../apps/backend/lib/search-index-coverage.mjs';
import { safeCoverageUrl } from '../apps/backend/lib/search-index-scope.mjs';
import { publicIpv4 } from './seo-audit-curl.mjs';
import { boundedCollectorBatch,collectorObservationFormat,qualifiedCollectorFeed,validateCollectorManifest } from '../apps/backend/cloudflare/staging-collector-feed.mjs';
import { inventoryArtifactLimit,inventoryUrlLimit,validateInventoryArtifact } from '../apps/backend/cloudflare/sitemap-inventory.mjs';

export function boundedInventoryFetch(host){
  const maxDocumentBytes=2_000_000,maxTotalBytes=16*1024*1024,maxCalls=41;
  let total=0,requests=0;
  return async(input,{signal}={})=>{
    const url=safeCoverageUrl(input,host);
    if(!url||url.href!==input||input.length>2048||++requests>maxCalls)throw new Error('Sitemap request refused');
    signal?.throwIfAborted();
    const addresses=await new Resolver({timeout:2000,tries:2}).resolve4(host);
    if(!addresses.length||addresses.some(address=>!publicIpv4(address)))throw new Error('Public sitemap DNS required');
    signal?.throwIfAborted();
    return new Promise((resolve,reject)=>{
      const request=https.request(url,{family:4,agent:false,signal,headers:{'user-agent':'Fleet public sitemap inventory'},
        lookup:(_host,options,callback)=>options.all?callback(null,[{address:addresses[0],family:4}]):callback(null,addresses[0],4)},response=>{
        const status=response.statusCode??503;
        if(status<200||status>=300){response.destroy();resolve(new Response(null,{status:status>=200&&status<=599?status:503}));return;}
        const chunks=[];let size=0;
        response.on('error',reject);response.on('aborted',()=>reject(new Error('Incomplete sitemap response')));
        response.on('data',chunk=>{size+=chunk.length;total+=chunk.length;if(size>maxDocumentBytes||total>maxTotalBytes)response.destroy(new Error('Sitemap transfer bound'));else chunks.push(chunk);});
        response.on('end',()=>resolve(new Response([204,205,304].includes(status)?null:Buffer.concat(chunks),{status})));
      });
      request.on('error',reject);request.end();
    });
  };
}
export async function collectInventoryTarget(target,{fetchImpl,now=new Date().toISOString()}={}){
  const surface=safeCoverageUrl(target.surfaceUrl);
  if(!surface||surface.href!==target.surfaceUrl)throw new Error('Invalid canonical inventory surface');
  const inventory=await inventorySitemap({...target,domain:surface.hostname},{fetchImpl:fetchImpl??boundedInventoryFetch(surface.hostname),maxUrls:inventoryUrlLimit,signal:AbortSignal.timeout(180_000),deadline:Date.now()+180_000,now});
  return inventory.complete?inventory:null;
}

async function main([input,output],env){
  const manifest=validateCollectorManifest(JSON.parse(await readFile(input,'utf8')));
  if(manifest.stageId!==env.FLEET_STAGE_ID)throw new Error('Inventory collector identity mismatch');
  const targets=manifest.targets['sitemap-inventory']??[];
  if(!targets.length)throw new Error('Inventory target policy is unavailable');
  const rows=[];
  const exchangeScript=fileURLToPath(new URL('./github-performance-exchange.mjs',import.meta.url)),execute=promisify(execFile);
  for(let start=0;start<targets.length;start+=4){
    const batch=await Promise.all(targets.slice(start,start+4).map(async target=>{
      let temporary;
      try{
        const inventory=await collectInventoryTarget(target);
        if(!inventory)return null;
        const document=validateInventoryArtifact({format:'app-health.sitemap-inventory.v1',ownerStoreId:manifest.stageId,seedDigest:manifest.seedDigest,
          ...target,observedAt:inventory.observedAt,complete:true,urls:inventory.urls,sitemaps:inventory.sitemaps,fingerprint:inventory.fingerprint},
          {identity:manifest.stageId,seedDigest:manifest.seedDigest,target,now:new Date().toISOString()});
        const encoded=JSON.stringify(document);
        if(Buffer.byteLength(encoded)>inventoryArtifactLimit)return null;
        temporary=await mkdtemp(join(tmpdir(),'fleet-inventory-'));
        const artifact=join(temporary,'artifact.json'),receipt=join(temporary,'receipt.json');
        await writeFile(artifact,encoded,{mode:0o600,flag:'wx'});
        await execute(process.execPath,[exchangeScript,'artifacts',artifact,receipt],{env:{...env,FLEET_COLLECTOR_FAMILY:'sitemap-inventory'},timeout:90_000,maxBuffer:32*1024});
        const {digest}=JSON.parse(await readFile(receipt,'utf8'));
        return {...target,observedAt:document.observedAt,complete:true,fingerprint:document.fingerprint,artifactDigest:digest,total:document.urls.length,sitemapCount:document.sitemaps.length};
      }catch{return null;}
      finally{if(temporary){for(const file of ['artifact.json','receipt.json'])await unlink(join(temporary,file)).catch(()=>{});await rmdir(temporary).catch(()=>{});}}
    }));
    rows.push(...batch.filter(Boolean));
  }
  const feed={format:collectorObservationFormat(manifest.stageId),stageId:manifest.stageId,seedDigest:manifest.seedDigest,family:'sitemap-inventory',finishedAt:new Date().toISOString()};
  const qualified=qualifiedCollectorFeed({...feed,rows},manifest,feed.finishedAt);
  const {count,encoded}=boundedCollectorBatch(feed,Object.values(qualified.records));
  await writeFile(output,encoded,{mode:0o600,flag:'wx'});
  console.log(`Collected ${count} of ${targets.length} public sitemap inventories`);
  if(count<targets.length)process.exitCode=1;
}
if(process.argv[1]&&existsSync(process.argv[1])&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href){
  try{await main(process.argv.slice(2),process.env);}catch{console.error('Sitemap inventory collection failed before qualified publication.');process.exitCode=1;}
}
