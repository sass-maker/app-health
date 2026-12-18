import { backupBytes,BACKUP_LIMIT,collectionDue,compactObservation,hostedCollectionEligible,latestSuccessfulCapture,MAX_CELLS,retain,sameKey,validateWorkspace } from '../../web/src/features/app-store/domain.ts';
import { createAppleCaptureService } from '../lib/app-store/routes.mjs';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { commitOwnerWorkspaceRecord,readOwnerWorkspaceRecord } from './owner-workspaces.mjs';

// The existing workspace allows 20 projects, at most 60 cells each. Retries and
// cache hits consume the automatic daily budget too. Manual requests continue to
// share the provider's existing pacing allowance, independently of this cap.
export const AUTOMATIC_CELL_LIMIT=20*MAX_CELLS;
const MUTATION_LIMIT=2*AUTOMATIC_CELL_LIMIT+20;
const retryLimit=3, dayMs=86400000, retryDelay=5000;
const blockedNotice='Automatic collection is paused because this workspace cannot fit its next save. Export or shorten older research, then save the workspace to resume.';
const day=now=>new Date(now).toISOString().slice(0,10);
const untilTomorrow=now=>Math.floor(now/dayMs)*dayMs+dayMs+1000;
const iso=now=>new Date(now).toISOString();
const keysFor=project=>project.keywords.flatMap(term=>project.countries.map(country=>({term,country,platform:project.platform,limit:project.limit})));
const eligible=hostedCollectionEligible;
const configuration=project=>snapshotDigest({id:project.id,createdAt:project.createdAt,appId:project.app.id,cadenceHours:project.cadenceHours,hostedAutoRefresh:project.hostedAutoRefresh,keys:keysFor(project)});
const lastCollection=(workspace,project)=>[project.lastRunAt,latestSuccessfulCapture(workspace,project)].filter(Boolean).sort().at(-1)??'';
const validDate=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));
const sameRecord=(a,b)=>snapshotDigest(a)===snapshotDigest(b);
const retryable=error=>{
  const status=error?.statusCode??error?.status;
  return status===429||[502,503,504].includes(status)&&!['provider_shape','platform_mismatch','response_too_large'].includes(error?.code);
};

export class HostedAppStoreCadence {
  constructor({database,store,env,allowed,now=Date.now,fetchImpl=fetch}) {
    this.database=database;this.env=env;this.allowed=allowed;this.now=now;
    this.capture=createAppleCaptureService({store,fetchImpl,now});
    database.exec('CREATE TABLE IF NOT EXISTS _cloud_app_store_research (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)');
  }
  state(){
    const data=this.database.prepare('SELECT data FROM _cloud_app_store_research WHERE id=1').get()?.data;
    const today=day(this.now());
    const state=data?JSON.parse(data):{day:today,used:0,mutations:0,job:null};
    if(!/^\d{4}-\d{2}-\d{2}$/.test(state.day)||!Number.isInteger(state.used)||state.used<0||!Number.isInteger(state.mutations)||state.mutations<0)throw new Error('Invalid automatic research checkpoint');
    if(state.providerNotBefore!==undefined&&(!Number.isSafeInteger(state.providerNotBefore)||state.providerNotBefore<0))throw new Error('Invalid provider cooldown');
    if(today>state.day){state.day=today;state.used=0;state.mutations=0;}
    return state;
  }
  save(state){this.database.prepare('INSERT OR REPLACE INTO _cloud_app_store_research VALUES (1,?)').run(JSON.stringify(state));}
  clear(state){state.job=null;this.save(state);return this.now()+1000;}
  async read(){
    const record=await readOwnerWorkspaceRecord(this.env,'app-store');
    return {record,workspace:record.raw===null?null:validateWorkspace(JSON.parse(record.raw))};
  }
  matchingProject(workspace,job){
    const project=workspace?.projects.find(item=>item.id===job.projectId);
    return eligible(project)&&configuration(project)===job.configuration?project:null;
  }
  status(){try{return this.state().blockedRevision!==undefined?{state:'blocked',reason:blockedNotice}:null;}catch{return {state:'blocked',reason:'Automatic research checkpoint is unavailable. Manual research remains available.'};}}
  block(state,record){state.blockedRevision=record.revision;state.job=null;this.save(state);return false;}
  async write(state,record,workspace){
    if(!await this.allowed())return false;
    if(state.mutations>=MUTATION_LIMIT)return false;
    state.mutations++;this.save(state);
    const valid=validateWorkspace(workspace);
    if(backupBytes(valid)>BACKUP_LIMIT)return this.block(state,record);
    const raw=JSON.stringify(valid);
    if(raw===record.raw)return true;
    try{return await commitOwnerWorkspaceRecord(this.env,'app-store',record,raw)!==null;}
    catch(error){if(error?.statusCode===413)return this.block(state,record);throw error;}
  }
  async publish(state){
    const job=state.job,now=this.now();
    if(state.mutations>=MUTATION_LIMIT)return untilTomorrow(now);
    const {record,workspace}=await this.read(),project=this.matchingProject(workspace,job);
    // An owner can pause, reconfigure, delete, or initiate a newer manual run.
    // A pending automatic response must never resurrect or overwrite that work.
    if(!project||project.lastRunAt!==job.startedAt)return this.clear(state);
    const {attempt,observation}=job.pending;
    const target=keysFor(project)[job.index];
    if(!target||attempt?.id!==`auto-${job.id}-${job.index}`||attempt.projectId!==project.id||!sameKey(attempt.key,target))throw new Error('Invalid automatic capture checkpoint');
    const existingAttempt=workspace.attempts.find(item=>item.id===attempt.id);
    const existingObservation=observation&&workspace.observations.find(item=>item.id===observation.id);
    const matchingObservation=!observation||existingObservation&&sameRecord(compactObservation(existingObservation),observation);
    const publishedFallback=existingAttempt&&job.fallbackAttempt&&sameRecord(existingAttempt,job.fallbackAttempt);
    if(!publishedFallback&&(!existingAttempt||!sameRecord(existingAttempt,attempt)||!matchingObservation)){
      // Imported records can reuse public observation IDs. Never attach an
      // attempt to different evidence or silently discard a completed capture.
      let next=null;
      let failure=existingAttempt?'A saved attempt conflicts with scheduled evidence. Existing records were preserved.':existingObservation&&!matchingObservation?'A saved observation conflicts with scheduled evidence. Existing records were preserved.':null;
      if(!failure){
        try{
          next=retain({...workspace,observations:observation&&!existingObservation?[...workspace.observations,observation]:workspace.observations,attempts:[...workspace.attempts,attempt]});
          if(!next.attempts.some(item=>item.id===attempt.id)||observation&&!next.observations.some(item=>item.id===observation.id))failure='Scheduled evidence could not fit within the retained history. Export or shorten older records.';
        }catch{failure='Scheduled evidence could not fit within the retained history. Export or shorten older records.';}
      }
      if(failure){
        const failed={id:attempt.id,projectId:project.id,key:target,at:attempt.at,status:'failure',message:failure};
        next=workspace;
        if(!existingAttempt){try{next=retain({...workspace,attempts:[...workspace.attempts,failed]});}catch{/* Keep the failure as a project notice when retention is exhausted. */}}
        // If even the bounded failure attempt is excluded by retention (or an
        // ID collision), retain the explanation on the project instead.
        if(!existingAttempt&&next.attempts.some(item=>item.id===failed.id)){job.fallbackAttempt=failed;this.save(state);}
        else next={...workspace,projects:workspace.projects.map(item=>item.id===project.id?{...item,hostedResearchNotice:failure}:item)};
      }
      if(!await this.write(state,record,next))return this.now()+retryDelay;
    }
    job.index++;job.pending=null;job.fallbackAttempt=null;job.tries=0;job.retryAt=null;
    if(job.index>=job.keys.length)return this.clear(state);
    this.save(state);return this.now()+3334;
  }
  async step(){
    if(!await this.allowed())return null;
    const state=this.state(),now=this.now();
    if(state.job?.pending)return this.publish(state);
    if(state.providerNotBefore>now)return Math.min(state.providerNotBefore,now+dayMs);
    if(state.used>=AUTOMATIC_CELL_LIMIT||state.mutations>=MUTATION_LIMIT){this.save(state);return untilTomorrow(now);}
    const {record,workspace}=await this.read();
    if(state.blockedRevision!==undefined){
      if(state.blockedRevision===record.revision)return null;
      delete state.blockedRevision;this.save(state);
    }
    if(!workspace){if(state.job)this.clear(state);return null;}
    if(!state.job){
      const project=workspace.projects.filter(item=>eligible(item)&&collectionDue(workspace,item,now))
        .sort((a,b)=>lastCollection(workspace,a).localeCompare(lastCollection(workspace,b))||a.id.localeCompare(b.id))[0];
      if(!project)return null;
      // Persist the intention before claiming the run in the shared workspace.
      state.job={id:crypto.randomUUID(),projectId:project.id,configuration:configuration(project),startedAt:iso(now),previousRunAt:project.lastRunAt??null,keys:keysFor(project),index:0,claiming:true,tries:0,retryAt:null,pending:null};
      this.save(state);
    }
    const job=state.job,project=this.matchingProject(workspace,job);
    if(!project||!validDate(job.startedAt)||!Array.isArray(job.keys)||job.keys.length>MAX_CELLS||!Number.isInteger(job.index)||job.index<0||job.index>=job.keys.length)return this.clear(state);
    if(job.claiming){
      if(project.lastRunAt!==job.startedAt){
        if((project.lastRunAt??null)!==job.previousRunAt||!collectionDue(workspace,project,now))return this.clear(state);
        const next={...workspace,projects:workspace.projects.map(item=>item.id===project.id?{...item,lastRunAt:job.startedAt,hostedResearchNotice:undefined}:item)};
        if(!await this.write(state,record,next))return this.now()+retryDelay;
      }
      job.claiming=false;this.save(state);return this.now()+1000;
    }
    if(project.lastRunAt!==job.startedAt)return this.clear(state);
    if(job.retryAt&&Date.parse(job.retryAt)>now)return Date.parse(job.retryAt);
    const key=job.keys[job.index];
    if(!sameKey(key,keysFor(project)[job.index]))return this.clear(state);
    if(!await this.allowed())return null;
    if(job.tries>=retryLimit){
      job.pending={attempt:{id:`auto-${job.id}-${job.index}`,projectId:project.id,key,at:iso(this.now()),status:'failure',message:'Scheduled Apple collection did not finish within its retry allowance.'}};
      this.save(state);return this.publish(state);
    }
    // Reserve a bounded automatic processing attempt before any provider work.
    // The shared Apple cache and rate limiter remain authoritative for requests.
    state.used++;job.tries++;this.save(state);
    const base={id:`auto-${job.id}-${job.index}`,projectId:project.id,key,at:iso(this.now())};
    try{
      const capture=await this.capture({...key,kind:'search'});
      const observation=compactObservation(capture.observation);
      if(!sameKey(observation.key,key)||!['hit','miss'].includes(capture.cache)||Buffer.byteLength(JSON.stringify(observation))>1_500_000)throw new Error('Automatic capture does not match its target or size bound');
      job.pending={observation,attempt:{...base,at:iso(this.now()),status:'success',observationId:observation.id,cache:capture.cache}};
    }catch(error){
      if(error?.code==='apple_pacing'){
        // Local reservation waits are bounded processing work, but no provider
        // request was made and they must not exhaust the provider retry budget.
        job.tries--;this.save(state);return this.now()+Math.max(1000,error.retryAfter*1000);
      }
      if(retryable(error)){
        const requestedDelay=Math.max(5,Number(error.retryAfter)||0)*1000;
        const delay=Math.min(dayMs,requestedDelay);
        state.providerNotBefore=Math.max(state.providerNotBefore??0,this.now()+delay);
        if(requestedDelay<=dayMs&&job.tries<retryLimit){this.save(state);return state.providerNotBefore;}
      }
      job.pending={attempt:{...base,at:iso(this.now()),status:'failure',message:'Scheduled Apple collection unavailable; retry at the next cadence or manually.'}};
    }
    // Checkpoint the completed response before conditional workspace publication.
    // A crash resumes the exact capture and attempt instead of duplicating it.
    this.save(state);return this.publish(state);
  }
}
