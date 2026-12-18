import { canonicalJson,snapshotDigest } from '../lib/store-snapshot.mjs';
import { safeCoverageUrl,urlInCoverageScope } from '../lib/search-index-scope.mjs';
import { validDigest } from '../lib/hosted-owner-identity.mjs';
import { canonicalTimestamp } from '../lib/dashboard-backend/measurement-contract.mjs';

export const inventoryArtifactLimit=16*1024*1024;
export const inventoryUrlLimit=100_000;
export const inventorySitemapLimit=40;
const format='app-health.sitemap-inventory.v1';
const bytes=value=>new TextEncoder().encode(JSON.stringify(value)).length;
const validUrl=(value,host)=>typeof value==='string'&&value.length<=2048&&safeCoverageUrl(value,host)?.href===value;
export const inventoryArtifactKey=(identity,seedDigest,digest)=>`evidence/sitemap-inventory/${identity}/${seedDigest}/${digest}.json`;

export function validateInventoryArtifact(doc,{identity,seedDigest,target,now}){
  const observedAt=canonicalTimestamp(doc?.observedAt);
  if(doc?.format!==format||doc.ownerStoreId!==identity||doc.seedDigest!==seedDigest||doc.projectId!==target?.projectId||doc.surfaceUrl!==target?.surfaceUrl
    ||!observedAt||Date.parse(observedAt)>Date.parse(now)+5*60_000||doc.complete!==true||!Array.isArray(doc.urls)||doc.urls.length>inventoryUrlLimit
    ||!Array.isArray(doc.sitemaps)||doc.sitemaps.length<1||doc.sitemaps.length>inventorySitemapLimit||!validDigest(doc.fingerprint))throw new Error('Invalid sitemap inventory artifact');
  const surface=safeCoverageUrl(target.surfaceUrl),host=surface?.hostname;
  if(!host||!doc.urls.every((url,index)=>validUrl(url,host)&&urlInCoverageScope(url,target.surfaceUrl)&&(index===0||doc.urls[index-1]<url))
    ||!doc.sitemaps.every(url=>validUrl(url,host))||new Set(doc.sitemaps).size!==doc.sitemaps.length||snapshotDigest(doc.urls)!==doc.fingerprint)throw new Error('Invalid sitemap inventory URL set');
  const value={format,ownerStoreId:identity,seedDigest,projectId:target.projectId,surfaceUrl:target.surfaceUrl,observedAt,complete:true,urls:doc.urls,sitemaps:doc.sitemaps.toSorted(),fingerprint:doc.fingerprint};
  if(Object.keys(doc).length!==Object.keys(value).length||Object.keys(doc).some(key=>!Object.hasOwn(value,key))||bytes(value)>inventoryArtifactLimit)throw new Error('Invalid sitemap inventory artifact');
  return value;
}

export function inventorySummary(target,row){
  if(row.surfaceUrl!==target.surfaceUrl||row.complete!==true||!validDigest(row.artifactDigest)||!validDigest(row.fingerprint)
    ||!Number.isSafeInteger(row.total)||row.total<0||row.total>inventoryUrlLimit||!Number.isSafeInteger(row.sitemapCount)||row.sitemapCount<1||row.sitemapCount>inventorySitemapLimit)throw new Error('Invalid sitemap inventory summary');
  return {artifactDigest:row.artifactDigest,fingerprint:row.fingerprint,total:row.total,sitemapCount:row.sitemapCount,complete:true};
}
export function qualifyStoredInventorySummary(target,summary,now,{migration=false}={}){
  const observedAt=canonicalTimestamp(summary?.observedAt);
  if(!target||typeof target.projectId!=='string'||!target.projectId||!target.surfaceUrl||safeCoverageUrl(target.surfaceUrl)?.href!==target.surfaceUrl||summary?.projectId!==target.projectId||summary.surfaceUrl!==target.surfaceUrl||!observedAt||Date.parse(observedAt)>Date.parse(now)+5*60_000)throw new Error('Invalid sitemap inventory summary attribution');
  if(migration){
    if(summary.provenance!=='migration-public-probe'||!validDigest(summary.archiveDigest))throw new Error('Invalid seeded sitemap inventory summary');
    const {artifactDigest,...qualified}=inventorySummary(target,{...summary,artifactDigest:summary.archiveDigest});
    const result={...target,observedAt,...qualified,archiveDigest:artifactDigest,provenance:'migration-public-probe'};
    if(Object.keys(summary).length!==Object.keys(result).length||Object.keys(summary).some(key=>!Object.hasOwn(result,key)))throw new Error('Invalid seeded sitemap inventory summary');
    return result;
  }
  return {...target,observedAt,...inventorySummary(target,summary)};
}
export function validateSeedInventorySummaries(catalog,dashboard){
  const targets=new Map((catalog.collectorTargets?.['sitemap-inventory']??[]).map(target=>[target.projectId,target]));
  const now=new Date().toISOString();
  for(const row of dashboard.outcomes.indexCoverage??[]){
    const summary=row.indexCoverage?.hostedInventory;if(summary===undefined)continue;
    try{qualifyStoredInventorySummary(targets.get(row.projectId),summary,now,{migration:true});}
    catch{throw new Error('Invalid seeded sitemap inventory summary');}
  }
}
function metadata(identity,seedDigest,digest,row){return {ownerStoreId:identity,seedDigest,artifactDigest:digest,projectId:row.projectId,
  surfaceDigest:snapshotDigest(row.surfaceUrl),fingerprint:row.fingerprint,total:String(row.total),sitemapCount:String(row.sitemapCount)};}
const immutableInventory=({observedAt,...document})=>document;
export const inventoryArtifactDigest=doc=>snapshotDigest(immutableInventory(doc));
export async function writeInventoryArtifact(bucket,doc,identity,seedDigest){
  const artifact=immutableInventory(doc),digest=snapshotDigest(artifact),key=inventoryArtifactKey(identity,seedDigest,digest),body=JSON.stringify(artifact);
  const attributes=metadata(identity,seedDigest,digest,{...doc,total:doc.urls.length,sitemapCount:doc.sitemaps.length});
  await bucket.put(key,body,{onlyIf:{etagDoesNotMatch:'*'},customMetadata:attributes,httpMetadata:{contentType:'application/json'}});
  const object=await bucket.get(key);
  if(!object||object.size>inventoryArtifactLimit||snapshotDigest(await object.json())!==digest||canonicalJson(object.customMetadata)!==canonicalJson(attributes))throw new Error('Sitemap inventory publication failed integrity verification');
  return digest;
}
export async function verifyInventoryReference(bucket,identity,seedDigest,row){
  const object=await bucket.head(inventoryArtifactKey(identity,seedDigest,row.artifactDigest));
  if(!object||object.size>inventoryArtifactLimit||canonicalJson(object.customMetadata)!==canonicalJson(metadata(identity,seedDigest,row.artifactDigest,row)))throw new Error('Sitemap inventory artifact is unavailable');
}
