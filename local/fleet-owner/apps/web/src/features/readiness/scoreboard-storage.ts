import { parseWorkspace, type ScoreWorkspace } from './scoreboard';
import { ownerWorkspaceHosted, readOwnerWorkspace, writeOwnerWorkspace } from '../../lib/owner-workspace';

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
): Promise<{ raw: string | null; available: boolean }> {
  try {
    const saved = await access(key);
    if (saved !== null) return { raw: saved, available: true };
    let legacy: string | null = null;
    try {
      legacy = localStorage.getItem(key);
    } catch {
      /* IndexedDB remains usable. */
    }
    if (legacy) {
      const normalized = JSON.stringify(parseWorkspace(legacy));
      return { raw: await access(key, normalized, true), available: true };
    }
    return { raw: null, available: true };
  } catch (error) {
    // Do not silently replace a primary history store with an older legacy copy.
    // A readable legacy copy can still be inspected/exported if storage is denied.
    let legacy: string | null = null;
    try {
      legacy = localStorage.getItem(key);
    } catch {
      /* Read-only fallback is unavailable too. */
    }
    if (error instanceof SyntaxError) throw error;
    return { raw: legacy, available: false };
  }
}

export type ScoreboardStored = {raw:string|null;available:boolean;revision?:number;cloudPending?:boolean;recoveries?:string[]};
export async function readWorkspaceStore(key: string): Promise<ScoreboardStored> {
  if (!ownerWorkspaceHosted()) return readLocalWorkspaceStore(key);
  const local=await readLocalWorkspaceStore(key).catch(()=>{try{return {raw:localStorage.getItem(key),available:false};}catch{return {raw:null,available:false};}});
  const prior = await access(`${key}:recovery`).catch(()=>null);
  const cached = await access(`${key}:cloud-cache`).catch(()=>null);
  const copies=[...new Set([local.raw,prior].filter((value):value is string=>value!==null))];
  try {
    const remote = await readOwnerWorkspace('scoreboard');
    if (remote.raw !== null) {
      parseWorkspace(remote.raw);
      try { await access(`${key}:cloud-cache`,remote.raw); } catch { /* Cloud remains authoritative. */ }
    }
    return {raw:remote.raw??local.raw,available:true,revision:remote.revision,cloudPending:remote.raw===null&&local.raw!==null,
      recoveries:copies.filter(raw=>raw!==remote.raw)};
  } catch {
    return {raw:cached??local.raw,available:false,recoveries:copies.filter(raw=>raw!==(cached??local.raw))};
  }
}

export async function writeWorkspaceStore(key: string, workspace: ScoreWorkspace, revision?: number) {
  const raw = JSON.stringify(workspace);
  if (ownerWorkspaceHosted()) {
    if (revision === undefined) throw new Error('Read the private cloud workspace before saving.');
    await writeOwnerWorkspace('scoreboard', raw, revision);
    try { await access(`${key}:cloud-cache`, raw); } catch { /* Cloud save is durable without a browser cache. */ }
  } else await access(key, raw);
  // Only a non-sensitive invalidation token goes into localStorage. Private
  // assessments live in IndexedDB, avoiding localStorage's small history quota.
  try {
    localStorage.setItem(`${key}:changed`, crypto.randomUUID());
  } catch {
    /* BroadcastChannel also refreshes other tabs. */
  }
}
