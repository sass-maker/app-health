import { ownerWorkspaceHosted, readOwnerWorkspace, writeOwnerWorkspace } from '../../lib/owner-workspace.ts';
import { emptyWorkspace, retain, validateWorkspace, type Workspace } from './domain.ts';
export class ConflictError extends Error {}
export class StoredDataError extends Error {
  raw: unknown;
  constructor(error: unknown, raw: unknown) {
    super(
      `Stored workspace is invalid. ${error instanceof Error ? error.message : 'Validation failed.'}`,
    );
    this.raw = raw;
  }
}
export class CloudWorkspaceUnavailable extends Error {
  readonly recovery:Workspace|null;
  constructor(recovery: Workspace|null){super('Private cloud workspace is unavailable. A browser recovery copy may be older.');this.recovery=recovery;}
}
export type SavedWorkspace = { revision: number; data: Workspace; cloudPending?:boolean; invalidBrowser?:boolean };
export type BrowserRecovery = { label:string; data?:Workspace; raw?:unknown };
const DB = 'site-health-app-store-seo';
export class WorkspaceStore {
  private db: IDBDatabase | null;
  readonly hosted: boolean;
  private channel =
    typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('site-health-app-store-seo');
  constructor(db: IDBDatabase | null, hosted = false) {
    this.db = db;
    this.hosted = hosted;
    if (db) db.onversionchange = () => db.close();
  }
  static async open(): Promise<WorkspaceStore> {
    const hosted = ownerWorkspaceHosted();
    try {
      return await new Promise<WorkspaceStore>((resolve, reject) => {
        const request = indexedDB.open(DB, 1);
        request.onupgradeneeded = () => {
          request.result.createObjectStore('workspace');
        };
        request.onblocked = () =>
          reject(new Error('Close another App Store SEO tab to upgrade storage.'));
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(new WorkspaceStore(request.result, hosted));
      });
    } catch (error) {
      if (hosted) return new WorkspaceStore(null, true);
      throw error;
    }
  }
  subscribe(callback: () => void) {
    if (!this.channel) return () => {};
    this.channel.addEventListener('message', callback);
    return () => this.channel?.removeEventListener('message', callback);
  }
  async read(): Promise<SavedWorkspace> {
    if (!this.hosted) return this.readLocal();
    try {
      const remote = await readOwnerWorkspace('app-store');
      if (remote.raw === null) {
        const confirmed=await this.readRecovery('cloud-current').catch(()=>({revision:0,data:emptyWorkspace()}));
        if(confirmed.revision>0)return confirmed;
        try{const local=await this.readRecovery('current');return {revision:0,data:local.data,cloudPending:local.revision>0};}
        catch(error){if(error instanceof StoredDataError)return {revision:0,data:emptyWorkspace(),invalidBrowser:true};throw error;}
      }
      let data:Workspace;
      try{data=validateWorkspace(JSON.parse(remote.raw));}catch(error){throw new StoredDataError(error,remote.raw);}
      const current={revision:remote.revision,data};
      return await this.cache(current).catch(()=>current);
    } catch (error) {
      if(error instanceof StoredDataError)throw error;
      const cached=await this.readRecovery('cloud-current');
      const local=cached.revision>0?cached:await this.readRecovery('current');
      throw new CloudWorkspaceUnavailable(local.revision>0?local.data:null);
    }
  }
  private async readRecovery(key:string):Promise<SavedWorkspace>{
    try{return await this.readLocal(key);}catch(error){if(error instanceof StoredDataError)throw error;return {revision:0,data:emptyWorkspace()};}
  }
  private readRaw(key:string):Promise<unknown> {
    const db=this.db;if(!db)return Promise.resolve(undefined);
    return new Promise((resolve,reject)=>{const tx=db.transaction('workspace','readonly'),request=tx.objectStore('workspace').get(key);request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});
  }
  private readLocal(key='current'): Promise<SavedWorkspace> {
    const db = this.db;
    if (!db) return Promise.resolve({ revision: 0, data: emptyWorkspace() });
    return new Promise((resolve, reject) => {
      const tx = db.transaction('workspace', 'readonly');
      const r = tx.objectStore('workspace').get(key);
      r.onsuccess = () => {
        try {
          if(r.result&&(!Number.isSafeInteger(r.result.revision)||r.result.revision<0))throw new Error('Invalid saved revision');
          resolve(
            r.result
              ? { revision: r.result.revision, data: validateWorkspace(r.result.data) }
              : { revision: 0, data: emptyWorkspace() },
          );
        } catch (e) {
          reject(new StoredDataError(e, r.result));
        }
      };
      r.onerror = () => reject(r.error);
    });
  }
  async write(data: Workspace, revision: number,allowMigration=false): Promise<SavedWorkspace> {
    const valid = validateWorkspace(retain(data));
    if (this.hosted) {
      if(revision===0&&!allowMigration&&(await this.readRecovery('current')).revision>0)throw new Error('Explicitly upload the existing browser workspace before making changes.');
      const next = { revision: await writeOwnerWorkspace('app-store', JSON.stringify(valid), revision), data: valid };
      const latest=await this.cache(next).catch(()=>next);
      this.channel?.postMessage(latest.revision);
      return latest;
    }
    const db = this.db;
    if (!db) throw new Error('Browser storage unavailable');
    return new Promise((resolve, reject) => {
      const tx = db.transaction('workspace', 'readwrite');
      const store = tx.objectStore('workspace');
      const r = store.get('current');
      let conflict = false;
      const next = { revision: revision + 1, data: valid };
      r.onsuccess = () => {
        if ((r.result?.revision ?? 0) !== revision) {
          conflict = true;
          tx.abort();
          return;
        }
        store.put(next, 'current');
      };
      tx.oncomplete = () => {
        this.channel?.postMessage(next.revision);
        resolve(next);
      };
      tx.onabort = () =>
        reject(
          conflict
            ? new ConflictError(
                'Another tab saved changes. Reload the current workspace and retry; your on-screen changes remain available to back up.',
              )
            : (tx.error ?? new Error('Storage transaction failed.')),
        );
      tx.onerror = () => reject(tx.error);
    });
  }
  async recoveryVersions(current?:Workspace):Promise<BrowserRecovery[]>{
    const results:BrowserRecovery[]=[];
    if(!this.hosted)return results;
    for(const [key,label] of [['current','Original browser workspace'],['recovery','Earlier browser recovery'],['cloud-current','Last cloud cache']]){
      try{
        const value=await this.readLocal(key);
        if(value.revision>0&&JSON.stringify(value.data)!==JSON.stringify(current)
          &&!results.some(record=>record.data&&JSON.stringify(record.data)===JSON.stringify(value.data)))results.push({label,data:value.data});
      }catch(error){if(error instanceof StoredDataError)results.push({label,raw:error.raw});}
    }
    const archived=await this.readRaw('cloud-recoveries-v2').catch(()=>undefined);
    if(Array.isArray(archived))for(const raw of archived)results.push({label:'Earlier incompatible cloud cache',raw});
    return results;
  }
  private cache(next: SavedWorkspace): Promise<SavedWorkspace> {
    const db = this.db;
    if (!db) return Promise.resolve(next);
    return new Promise((resolve, reject) => {
      let result=next;
      const transaction = db.transaction('workspace', 'readwrite');
      const store = transaction.objectStore('workspace');
      const current = store.get('cloud-current');
      current.onsuccess = () => {
        const previous = current.result;
        if(previous){
          try{
            if(!Number.isSafeInteger(previous.revision)||previous.revision<0)throw new Error('Invalid cache revision');
            const data=validateWorkspace(previous.data);
            if(previous.revision>next.revision){result={revision:previous.revision,data};return;}
          }catch{
            if(Number.isSafeInteger(previous.revision)&&previous.revision>next.revision)return;
            const archived=store.get('cloud-recoveries-v2');
            archived.onsuccess=()=>{
              const records=Array.isArray(archived.result)?archived.result:archived.result===undefined?[]:[archived.result];
              store.put([...records,previous],'cloud-recoveries-v2');store.put(next,'cloud-current');
            };
            return;
          }
        }
        store.put(next,'cloud-current');
      };
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(transaction.error ?? new Error('Cache write interrupted'));
      transaction.onerror = () => reject(transaction.error ?? new Error('Cache write failed'));
    });
  }
  close() {
    this.channel?.close();
    this.db?.close();
  }
}
