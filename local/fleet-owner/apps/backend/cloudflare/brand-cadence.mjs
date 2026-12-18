import { SqlBrandEvidenceStore,BrandEvidenceError } from '../lib/brand-evidence/store-core.mjs';
import { collectCommunityEvidence,collectWebsiteEvidence } from '../lib/brand-evidence/collection-core.mjs';
import { dueCommunityProjects } from '../lib/brand-evidence/schedule-core.mjs';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { DurableJobs } from './jobs.mjs';
import { isCurrentPortfolioProject } from '../lib/dashboard-backend/domain-scope.mjs';
import { hostedBrandCollector,approvedBrandWebsite } from './brand-http.mjs';

const hour=3_600_000,minute=60_000;
const activeProject=project=>isCurrentPortfolioProject(project);
const profileDigest=profile=>profile?snapshotDigest(profile):null;
const scheduleOpen=(profile,now)=>profile?.schedule==='daily'||profile?.schedule==='weekly'&&new Date(now).getUTCDay()===1;

// Cloudflare may terminate an in-flight Durable Object without invoking a
// shutdown handler. Journal only runs created by this hosted store, leaving
// imported historical records untouched during recovery.
export class HostedBrandEvidenceStore extends SqlBrandEvidenceStore {
  constructor(options){
    super(options);
    this.database.exec('CREATE TABLE IF NOT EXISTS _cloud_brand_active(kind TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(kind,id))');
    this.recovered=false;
  }
  journalStart(kind,start){
    let id;
    try{return this.transaction(()=>{id=start();this.database.prepare('INSERT INTO _cloud_brand_active VALUES(?,?)').run(kind,id);return id;});}
    catch(error){if(id)(kind==='collection'?this.activeCollections:this.activeChecks).delete(id);throw error;}
  }
  startCollection(...args){return this.journalStart('collection',()=>super.startCollection(...args));}
  finishCollection(id,...args){super.finishCollection(id,...args);this.database.prepare('DELETE FROM _cloud_brand_active WHERE kind=? AND id=?').run('collection',id);}
  createCheck(input){return (input.status??'running')==='running'&&input.trigger!=='imported'&&!input.importBatchId?this.journalStart('check',()=>super.createCheck(input)):super.createCheck(input);}
  finishCheck(id,...args){super.finishCheck(id,...args);this.database.prepare('DELETE FROM _cloud_brand_active WHERE kind=? AND id=?').run('check',id);}
  recoverHostedRuns(now){
    if(this.recovered)return;
    const rows=this.database.prepare('SELECT kind,id FROM _cloud_brand_active ORDER BY kind,id').all();
    if(rows.length){
      this.interruptOwnedRecords([{collections:rows.filter(row=>row.kind==='collection').map(row=>row.id),checks:rows.filter(row=>row.kind==='check').map(row=>row.id),interruptedAt:now}]);
      this.database.exec('DELETE FROM _cloud_brand_active');
    }
    this.recovered=true;
  }
}
export class HostedBrandCadence {
  #active;
  constructor({store,database,transaction,allowed,catalog,now=()=>Date.now(),fetchImpl=fetch}){
    this.store=store;this.allowed=allowed;this.catalog=catalog;this.now=now;this.fetchImpl=fetchImpl;
    this.database=database;
    this.jobs=new DurableJobs(database,transaction,{now,leaseMs:10*minute,maxBatchAttempts:2});
    database.exec('CREATE TABLE IF NOT EXISTS _cloud_brand_occurrences(scope TEXT NOT NULL,project_id TEXT NOT NULL,last_started INTEGER NOT NULL,PRIMARY KEY(scope,project_id))');
  }
  timestamp(){return new Date(this.now()).toISOString();}
  async refresh(projectId,scope,trigger='manual',expectedDigest=null){
    if(!await this.allowed())throw new BrandEvidenceError('Hosted brand collection unavailable; previous evidence retained',503);
    if(scope!=='community')throw new BrandEvidenceError('Hosted AI checks unavailable; saved evidence retained',503);
    this.store.recoverHostedRuns(this.timestamp());
    const projects=await this.catalog(),project=projects.find(row=>row.id===projectId&&activeProject(row)),profile=this.store.getProfile(projectId);
    if(!project||!profile)throw new BrandEvidenceError('Current project and brand profile required',404);
    const digest=profileDigest(profile);
    if(expectedDigest&&expectedDigest!==digest||trigger==='scheduled'&&!scheduleOpen(profile,this.now()))throw new BrandEvidenceError('Brand collection policy changed',409);
    const current=this.#active;
    if(current){
      if(current.projectId===projectId&&current.scope===scope&&current.digest===digest)return current.promise;
      throw new BrandEvidenceError('Another hosted brand refresh is running; retry shortly',409);
    }
    const assertCurrent=()=>{const latest=this.store.getProfile(projectId);if(profileDigest(latest)!==digest||trigger==='scheduled'&&!latest?.schedule)throw new BrandEvidenceError('Brand collection policy changed',409);};
    const now=()=>this.timestamp(),authorizeWebsite=value=>approvedBrandWebsite(value,project),collectorFactory=()=>hostedBrandCollector(project,{fetchImpl:this.fetchImpl,assertCurrent,now,allowed:this.allowed});
    const work=(async()=>{
      assertCurrent();const community=await collectCommunityEvidence({store:this.store,projectId,now,collectorFactory,assertCurrent});
      assertCurrent();const website=await collectWebsiteEvidence({store:this.store,projectId,now,collectorFactory,assertCurrent,authorizeWebsite});
      return {projectId,community,website};
    })().finally(()=>{this.#active=null;});
    this.#active={projectId,scope,digest,promise:work};return work;
  }
  async step(setRecovery){
    if(!await this.allowed())return null;
    if(this.#active)return this.now()+minute;
    this.store.recoverHostedRuns(this.timestamp());
    const projects=await this.catalog(),current=new Set(projects.filter(activeProject).map(row=>row.id));
    let claimed=this.jobs.claim();
    if(claimed?.exhausted)return this.now()+minute;
    if(!claimed){
      const due=dueCommunityProjects(this.store,{now:this.timestamp()}).filter(id=>current.has(id));
      for(const projectId of due){
        const profile=this.store.getProfile(projectId);if(!profile?.schedule)continue;
        const previous=this.database.prepare('SELECT last_started FROM _cloud_brand_occurrences WHERE scope=? AND project_id=?').get('community',projectId);
        const cadence=profile.schedule==='daily'?23*hour:6*24*hour;
        if(previous&&this.now()-previous.last_started<cadence)continue;
        const digest=profileDigest(profile),started=this.now(),input={family:'brand-community',projectId,scope:'community',profileDigest:digest};
        const job=this.jobs.start(input,`brand:community:${projectId}:${started}`,()=>this.database.prepare('INSERT INTO _cloud_brand_occurrences VALUES(?,?,?) ON CONFLICT(scope,project_id) DO UPDATE SET last_started=excluded.last_started').run('community',projectId,started));
        if(job.phase==='queued'||job.phase==='running'){claimed=this.jobs.claim();if(claimed)break;}
      }
    }
    if(!claimed||claimed.exhausted)return this.now()+hour;
    const {job,token}=claimed;
    await setRecovery(this.now()+10*minute);
    try{
      const profile=this.store.getProfile(job.projectId);
      if(!current.has(job.projectId)||!scheduleOpen(profile,this.now())||profileDigest(profile)!==job.profileDigest){this.jobs.finish(job.runId,token,{state:'failed',summary:'Owner brand policy changed'});return this.now()+minute;}
      const result=await this.refresh(job.projectId,job.scope,'scheduled',job.profileDigest);
      const statuses=[result.community?.status,result.website?.status];
      const complete=statuses.every(status=>['completed','skipped'].includes(status))&&statuses.includes('completed');
      this.jobs.finish(job.runId,token,{state:complete?'succeeded':'failed',summary:complete?'Hosted brand evidence collected':statuses.every(status=>status==='skipped')?'No eligible public sources configured':'One or more public sources unavailable; previous evidence retained'});
    }catch(error){
      try{if(error.statusCode===409||error.statusCode===404)this.jobs.finish(job.runId,token,{state:'failed',summary:'Owner brand policy changed; previous evidence retained'});
      else this.jobs.advance(job.runId,token,job.progress??{},{state:'queued',summary:'Hosted brand collection interrupted; bounded retry pending'});}catch{/* An expired lease cannot advance the job. */}
    }
    return this.now()+minute;
  }
}
