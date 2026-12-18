import { parseWorkspace, parseCloudWorkspace, type ScoreWorkspace } from './scoreboard';
import { ownerWorkspaceHosted, readOwnerWorkspace, writeOwnerWorkspace, type OwnerWorkspace } from '../../lib/owner-workspace';

const DATABASE = 'sitehealth-scoreboard';
const STORE = 'workspaces';

async function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('History storage is unavailable.'));
      return;
    }
    const request = indexedDB.open(DATABASE, 1);
    let blocked = false;
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Close older scoreboard tabs to open history storage.'));
    };
    request.onerror = () =>
      reject(request.error ?? new Error('History storage could not be opened.'));
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else {
        request.result.onversionchange = () => request.result.close();
        resolve(request.result);
      }
    };
  });
}

async function access(key: string, raw?: string, migrate = false): Promise<string | null> {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE, raw === undefined ? 'readonly' : 'readwrite');
      const request =
        raw === undefined || migrate
          ? transaction.objectStore(STORE).get(key)
          : transaction.objectStore(STORE).put(raw, key);
      let value: string | null = null;
      request.onsuccess = () => {
        if ((raw === undefined || migrate) && typeof request.result === 'string')
          value = request.result;
        else if (migrate && raw !== undefined) {
          transaction.objectStore(STORE).put(raw, key);
          value = raw;
        }
      };
      transaction.oncomplete = () => resolve(value);
      transaction.onabort = () =>
        reject(transaction.error ?? new Error('History storage transaction was aborted.'));
      transaction.onerror = () => reject(transaction.error ?? new Error('History storage failed.'));
    });
  } finally {
    db.close();
  }
}

/** Migrate a validated legacy copy once. Keep the original as a recovery copy. */
async function readLocalWorkspaceStore(
  key: string
): Promise<{ raw: string | null; available: boolean; localRevision?:string|null }> {
  try {
    const saved = await access(key);
    if (saved !== null) return { raw: saved, available: true,localRevision:saved };
    let legacy: string | null = null;
    try {
      legacy = localStorage.getItem(key);
    } catch {
      /* IndexedDB remains usable. */
    }
    if (legacy !== null) {
      let normalized:string;
      try{normalized=JSON.stringify(parseWorkspace(legacy));}catch{return {raw:legacy,available:true,localRevision:null};}
      const migrated=await access(key,normalized,true);return {raw:migrated,available:true,localRevision:migrated};
    }
    return { raw:null,available:true,localRevision:null };
  } catch (error) {
    // Do not silently replace a primary history store with an older legacy copy.
    // A readable legacy copy can still be inspected/exported if storage is denied.
    let legacy: string | null = null;
    try {
      legacy = localStorage.getItem(key);
    } catch {
      /* Read-only fallback is unavailable too. */
    }
    return { raw: legacy, available: false };
  }
}

function recoveryDocuments(raw:string|null):string[]{
  if(raw===null)return [];
  try{const result:unknown=JSON.parse(raw);if(Array.isArray(result)&&result.every(value=>typeof value==='string'))return result;}catch{/* Preserve incompatible recovery documents verbatim. */}
  return [raw];
}

export type ScoreboardStored={raw:string|null;available:boolean;revision?:number;localRevision?:string|null;cloudPending?:boolean;recoveries?:string[];invalidRaw?:string;browserRecoveryOnly?:boolean};
export type WorkspacePin={revision?:number;localRevision?:string|null;raw:string|null;temporaryRevision?:number};
export function workspacePin(stored:ScoreboardStored,temporaryRevision?:number):WorkspacePin{
  return {revision:stored.revision,localRevision:stored.localRevision,raw:stored.raw,temporaryRevision};
}
export function localPinMatches(pin:WorkspacePin,stored:ScoreboardStored,temporaryRevision:number){
  if(pin.temporaryRevision!==undefined)return !stored.available&&pin.temporaryRevision===temporaryRevision;
  return stored.available&&stored.localRevision===pin.localRevision&&stored.raw===pin.raw;
}
async function cloudCache(key:string,next?:OwnerWorkspace):Promise<OwnerWorkspace|null>{
  const db=await database();
  try{return await new Promise((resolve,reject)=>{
    const transaction=db.transaction(STORE,next?'readwrite':'readonly');
    const store=transaction.objectStore(STORE),request=store.get(`${key}:cloud-cache-v2`);
    let current:OwnerWorkspace|null=null;
    request.onsuccess=()=>{
      const value=request.result;
      if(Number.isSafeInteger(value?.revision)&&value.revision>0&&typeof value.raw==='string')current=value;
      if(next&&next.raw!==null&&(!current||next.revision>=current.revision)){
        store.put(next,`${key}:cloud-cache-v2`);current=next;
      }
    };
    transaction.oncomplete=()=>resolve(current);
    transaction.onabort=()=>reject(transaction.error??new Error('Cloud cache interrupted'));
    transaction.onerror=()=>reject(transaction.error??new Error('Cloud cache unavailable'));
  });}finally{db.close();}
}
export async function readWorkspaceStore(key:string):Promise<ScoreboardStored>{
  const local=await readLocalWorkspaceStore(key);
  const prior=await access(`${key}:recovery`).catch(()=>null);
  const archived=recoveryDocuments(await access(`${key}:recoveries-v2`).catch(()=>null));
  let originalLegacy:string|null=null;try{originalLegacy=localStorage.getItem(key);}catch{/* Legacy storage may be unavailable. */}
  if(!ownerWorkspaceHosted())return {...local,recoveries:[...new Set([prior,...archived,originalLegacy].filter((raw):raw is string=>raw!==null&&raw!==local.raw))]};
  const legacyCache=await access(`${key}:cloud-cache`).catch(()=>null);
  const copies=[...new Set([local.raw,prior,...archived,legacyCache,originalLegacy].filter((value):value is string=>value!==null))];
  let remote:OwnerWorkspace;
  try{remote=await readOwnerWorkspace('scoreboard');}
  catch{
    const cache=await cloudCache(key).catch(()=>null);
    const raw=cache?.raw??legacyCache??local.raw;
    return {raw,available:false,recoveries:copies.filter(copy=>copy!==raw)};
  }
  const cache=await cloudCache(key).catch(()=>null);
  if(cache&&cache.revision>remote.revision)remote=cache;
  if(remote.raw!==null){
    try{parseCloudWorkspace(remote.raw,true);}
    catch{return {raw:null,available:true,revision:remote.revision,invalidRaw:remote.raw,recoveries:[...new Set([...copies,remote.raw,...(cache?.raw!==null&&cache?.raw!==undefined?[cache.raw]:[])])]};}
    const latest=await cloudCache(key,remote).catch(()=>null);
    if(latest&&latest.revision>remote.revision)remote=latest;
  }
  if(remote.revision===0&&local.raw!==null){try{parseCloudWorkspace(local.raw);}catch{return {raw:null,available:true,revision:0,browserRecoveryOnly:true,invalidRaw:local.raw,recoveries:copies};}}
  return {raw:remote.raw??local.raw,available:true,revision:remote.revision,cloudPending:remote.revision===0&&local.raw!==null,
    recoveries:copies.filter(raw=>raw!==remote.raw)};
}

export async function writeWorkspaceStore(key:string,workspace:ScoreWorkspace,revision?:number,allowMigration=false,expectedLocalRevision?:string|null){
  const raw=JSON.stringify(workspace);
  if(ownerWorkspaceHosted()){
    if(revision===undefined)throw new Error('Read the private cloud workspace before saving.');
    if(revision===0&&!allowMigration&&(await readLocalWorkspaceStore(key)).raw!==null)throw new Error('Save the existing browser copy to private cloud before making changes.');
    parseCloudWorkspace(raw,true);
    const confirmed=await writeOwnerWorkspace('scoreboard',raw,revision);
    try{await cloudCache(key,{revision:confirmed,raw});}catch{/* Confirmed cloud save remains durable. */}
  }else{
    const db=await database();
    try{await new Promise<void>((resolve,reject)=>{
      const transaction=db.transaction(STORE,'readwrite'),store=transaction.objectStore(STORE),request=store.get(key);
      let conflict=false;
      request.onsuccess=()=>{
        const previous=typeof request.result==='string'?request.result:null;
        if(expectedLocalRevision!==undefined&&previous!==expectedLocalRevision){conflict=true;transaction.abort();return;}
        if(previous!==null){try{parseWorkspace(previous);}catch{
          const recoveryKey=`${key}:recoveries-v2`,recovery=store.get(recoveryKey);
          recovery.onsuccess=()=>{
            const archived=recoveryDocuments(typeof recovery.result==='string'?recovery.result:null);
            store.put(JSON.stringify([...new Set([...archived,previous])]),recoveryKey);
            store.put(raw,key);
          };
          return;
        }}
        store.put(raw,key);
      };
      transaction.oncomplete=()=>resolve();
      transaction.onerror=()=>reject(transaction.error??new Error('Browser workspace save failed'));
      transaction.onabort=()=>reject(conflict?new Error('Another tab saved changes. Preview again before replacing history.'):transaction.error??new Error('Browser restore interrupted'));
    });}finally{db.close();}
  }
  // Only a non-sensitive invalidation token goes into localStorage. Private
  // assessments live in IndexedDB, avoiding localStorage's small history quota.
  try {
    localStorage.setItem(`${key}:changed`, crypto.randomUUID());
  } catch {
    /* BroadcastChannel also refreshes other tabs. */
  }
}
