import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { validDigest } from '../lib/hosted-owner-identity.mjs';

const prefix='cloud:inventory-artifacts:';
const capacity=3;
const key=target=>`${prefix}${snapshotDigest([target.projectId,target.surfaceUrl])}`;
const denied=message=>Object.assign(new Error(message),{statusCode:409});
function registry(store,target){return store.getMetadata(key(target))?.value??{projectId:target.projectId,surfaceUrl:target.surfaceUrl,entries:[],current:null,prior:null};}
function save(store,target,value){store.setMetadata(key(target),value);}
function available(reg,digest){const entry=reg.entries.find(item=>item.digest===digest&&item.state==='available');if(!entry)throw denied('Sitemap artifact is not available');return entry;}
function protection(now,finishedAt){return new Date(Math.max(Date.parse(now),Date.parse(finishedAt??now))).toISOString();}

// Reserve before writing to R2. Pending or failed writes count toward the hard
// limit, so retries cannot create unbounded orphaned inventory generations.
export function reserveInventory(store,target,digest,now){
  if(!validDigest(digest))throw denied('Invalid sitemap artifact digest');
  const reg=registry(store,target),entry=reg.entries.find(item=>item.digest===digest);
  if(entry){if(entry.state==='deleting')throw denied('Sitemap artifact is being retired');entry.protectedAt=protection(now,entry.protectedAt);}
  else{if(reg.entries.length>=capacity)throw denied('Sitemap artifact retention capacity reached');reg.entries.push({digest,state:'uploading',protectedAt:now});}
  save(store,target,reg);
}
export function completeInventory(store,target,digest,now){
  const reg=registry(store,target),entry=reg.entries.find(item=>item.digest===digest);
  if(!entry||entry.state==='deleting')throw denied('Sitemap artifact reservation expired');
  entry.state='available';entry.protectedAt=protection(now,entry.protectedAt);save(store,target,reg);
}
export function pinInventory(store,rows,finishedAt,now){
  for(const row of rows){const reg=registry(store,row);const entry=available(reg,row.artifactDigest);
    entry.protectedAt=protection(protection(now,finishedAt),entry.protectedAt);save(store,row,reg);}
}
export function acceptInventory(store,rows,finishedAt){
  for(const row of rows){
    const reg=registry(store,row);available(reg,row.artifactDigest);
    if(reg.current!==row.artifactDigest){reg.prior=reg.current;reg.current=row.artifactDigest;}
    for(const entry of reg.entries){
      if(entry.state==='available'&&entry.digest!==reg.current&&entry.digest!==reg.prior&&Date.parse(entry.protectedAt)<=Date.parse(finishedAt))entry.state='deleting';
    }
    save(store,row,reg);
  }
}
export function inventoryPruneCandidates(store){
  return store.listMetadata().filter(row=>row.key.startsWith(prefix)).flatMap(({value})=>value.entries.filter(entry=>entry.state==='deleting').map(entry=>({projectId:value.projectId,surfaceUrl:value.surfaceUrl,digest:entry.digest})));
}
export function finishInventoryPrune(store,target,digest){
  const reg=registry(store,target);
  if(digest===reg.current||digest===reg.prior)throw denied('Cannot retire a referenced sitemap artifact');
  reg.entries=reg.entries.filter(entry=>entry.digest!==digest||entry.state!=='deleting');save(store,target,reg);
}
