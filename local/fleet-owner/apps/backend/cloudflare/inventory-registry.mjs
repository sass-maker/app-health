import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { validDigest } from '../lib/hosted-owner-identity.mjs';

const prefix='cloud:inventory-artifacts:';
const capacity=3;
// A hosted run has a 90-minute deadline. Server-time protection outlives it;
// the latest committed exchange remains protected independently of this lease.
const leaseMs=2*60*60_000;
const key=target=>`${prefix}${snapshotDigest([target.projectId,target.surfaceUrl])}`;
const denied=message=>Object.assign(new Error(message),{statusCode:409});
function registry(store,target){return store.getMetadata(key(target))?.value??{projectId:target.projectId,surfaceUrl:target.surfaceUrl,entries:[],current:null,prior:null};}
function save(store,target,value){store.setMetadata(key(target),value);}
function available(reg,digest){const entry=reg.entries.find(item=>item.digest===digest&&item.state==='available');if(!entry)throw denied('Sitemap artifact is not available');return entry;}
function lease(entry,now){entry.protectedUntil=new Date(Math.max(Date.parse(now)+leaseMs,Date.parse(entry.protectedUntil??entry.protectedAt??now))).toISOString();}
function eligible(reg,entry,now){return entry.digest!==reg.current&&entry.digest!==reg.prior&&(entry.state==='deleting'||Date.parse(entry.protectedUntil??entry.protectedAt)+(!entry.protectedUntil?leaseMs:0)<=Date.parse(now));}

// Reserve before writing to R2. Abandoned reservations hold capacity until a
// server-controlled lease expires and the serialized retirement verifies that
// neither the latest exchange nor the accepted generations reference them.
export function reserveInventory(store,target,digest,now){
  if(!validDigest(digest))throw denied('Invalid sitemap artifact digest');
  const reg=registry(store,target);let entry=reg.entries.find(item=>item.digest===digest);
  if(entry){if(entry.state==='deleting')throw denied('Sitemap artifact is being retired');}
  else{if(reg.entries.length>=capacity)throw denied('Sitemap artifact retention capacity reached');entry={digest,state:'uploading'};reg.entries.push(entry);}
  lease(entry,now);save(store,target,reg);
}
export function completeInventory(store,target,digest,now){
  const reg=registry(store,target),entry=reg.entries.find(item=>item.digest===digest);
  if(!entry||entry.state==='deleting')throw denied('Sitemap artifact reservation expired');
  entry.state='available';lease(entry,now);save(store,target,reg);
}
export function pinInventory(store,rows,now){
  for(const row of rows){const reg=registry(store,row);const entry=available(reg,row.artifactDigest);lease(entry,now);save(store,row,reg);}
}
export function acceptInventory(store,rows){
  for(const row of rows){
    const reg=registry(store,row);available(reg,row.artifactDigest);
    if(reg.current!==row.artifactDigest){reg.prior=reg.current;reg.current=row.artifactDigest;}
    save(store,row,reg);
  }
}
export function inventoryPruneCandidates(store,now,target=null){
  const registries=target?[registry(store,target)]:store.listMetadata({prefix}).filter(row=>row.key.startsWith(prefix)).map(row=>row.value);
  return registries.flatMap(value=>value.entries.filter(entry=>eligible(value,entry,now)).map(entry=>({projectId:value.projectId,surfaceUrl:value.surfaceUrl,digest:entry.digest})));
}
export function beginInventoryPrune(store,target,digest,now){
  const reg=registry(store,target),entry=reg.entries.find(item=>item.digest===digest);
  if(!entry||!eligible(reg,entry,now))return false;
  entry.state='deleting';save(store,target,reg);return true;
}
export function finishInventoryPrune(store,target,digest){
  const reg=registry(store,target);
  if(digest===reg.current||digest===reg.prior)throw denied('Cannot retire a referenced sitemap artifact');
  reg.entries=reg.entries.filter(entry=>entry.digest!==digest||entry.state!=='deleting');save(store,target,reg);
}
