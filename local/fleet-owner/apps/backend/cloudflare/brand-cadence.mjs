import { SqlBrandEvidenceStore,BrandEvidenceError } from '../lib/brand-evidence/store-core.mjs';
import { collectCommunityEvidence,collectWebsiteEvidence } from '../lib/brand-evidence/collection-core.mjs';
import { runApiModelCheck,dueProjects } from '../lib/brand-evidence/runner.mjs';
import { prepareCommunityBrief } from '../lib/brand-evidence/community-brief-core.mjs';
import { HostedBrandAiBudget,hostedBrandCheckSource,hostedBrandAsk } from './brand-ai.mjs';
import { dueCommunityProjects } from '../lib/brand-evidence/schedule-core.mjs';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { DurableJobs } from './jobs.mjs';
import { isCurrentPortfolioProject } from '../lib/dashboard-backend/domain-scope.mjs';
import { hostedBrandCollector,approvedBrandWebsite } from './brand-http.mjs';

const hour=3_600_000,minute=60_000;
const activeProject=project=>isCurrentPortfolioProject(project);
const profileDigest=profile=>profile?snapshotDigest(profile):null;
const brandIdentity=profile=>profile?snapshotDigest({brandName:profile.brandName,brandUrl:profile.brandUrl,aliases:profile.aliases,competitors:profile.competitors}):null;
const scheduleOpen=(profile,now)=>profile?.schedule==='daily'||profile?.schedule==='weekly'&&new Date(now).getUTCDay()===1;

// Cloudflare may terminate an in-flight Durable Object without invoking a
// shutdown handler. Journal only runs created by this hosted store, leaving
// imported historical records untouched during recovery.
export class HostedBrandEvidenceStore extends SqlBrandEvidenceStore {
  constructor(options){
    super(options);
    this.database.exec('CREATE TABLE IF NOT EXISTS _cloud_brand_active(kind TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(kind,id))');
    const oldTables=new Set(this.database.prepare("SELECT name FROM sqlite_schema WHERE name IN ('_cloud_brand_check_identity','_cloud_brand_identity_changed')").all().map(row=>row.name));
    if(oldTables.size)this.transaction(()=>{
      if(oldTables.has('_cloud_brand_check_identity'))this.database.exec(`UPDATE evidence_checks SET source='app-health-hosted',source_status='brand-identity:'||(SELECT brand_digest FROM _cloud_brand_check_identity WHERE check_id=evidence_checks.id) WHERE source!='app-health-hosted' AND id IN (SELECT check_id FROM _cloud_brand_check_identity)`);
      if(oldTables.has('_cloud_brand_identity_changed'))for(const {project_id:projectId} of this.database.prepare('SELECT project_id FROM _cloud_brand_identity_changed').all()){
        if(!this.database.prepare("SELECT id FROM evidence_history WHERE project_id=? AND source='app-health-hosted' AND action='brand-identity-changed' LIMIT 1").get(projectId))this.appendHistory({projectId,subjectKind:'profile',subjectId:projectId,action:'brand-identity-changed',source:'app-health-hosted'});
      }
    });
    this.recovered=false;
  }
  journalStart(kind,start){
    let id;
    try{return this.transaction(()=>{id=start();this.database.prepare('INSERT INTO _cloud_brand_active VALUES(?,?)').run(kind,id);return id;});}
    catch(error){if(id)(kind==='collection'?this.activeCollections:this.activeChecks).delete(id);throw error;}
  }
  startCollection(...args){return this.journalStart('collection',()=>super.startCollection(...args));}
  finishCollection(id,...args){super.finishCollection(id,...args);this.database.prepare('DELETE FROM _cloud_brand_active WHERE kind=? AND id=?').run('collection',id);}
  saveProfile(projectId,input,options){return this.transaction(()=>{
    const before=brandIdentity(this.getProfile(projectId)),profile=super.saveProfile(projectId,input,options),after=brandIdentity(profile);
    if(before&&before!==after)this.appendHistory({projectId,subjectKind:'profile',subjectId:projectId,action:'brand-identity-changed',source:'app-health-hosted',createdAt:profile.updatedAt});
    return profile;
  });}
  createCheck(input){return (input.status??'running')==='running'&&input.trigger!=='imported'&&!input.importBatchId?this.journalStart('check',()=>{
    const digest=brandIdentity(this.getProfile(input.projectId));
    return super.createCheck({...input,source:'app-health-hosted',sourceStatus:digest?`brand-identity:${digest}`:null});
  }):super.createCheck(input);}
  apiModelPanelObservations(projectId){
    const digest=brandIdentity(this.getProfile(projectId));if(!digest)return [];
    return super.apiModelPanelObservations(projectId,{brandDigest:digest,allowLegacy:!this.database.prepare("SELECT id FROM evidence_history WHERE project_id=? AND source='app-health-hosted' AND action='brand-identity-changed' LIMIT 1").get(projectId)});
  }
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
  constructor({store,database,transaction,env={},allowed,catalog,now=()=>Date.now(),fetchImpl=fetch}){
    this.env=env;this.aiBudget=new HostedBrandAiBudget(database,transaction,now);
    this.store=store;this.allowed=allowed;this.catalog=catalog;this.now=now;this.fetchImpl=fetchImpl;
    this.database=database;
    this.jobs=new DurableJobs(database,transaction,{now,leaseMs:10*minute,maxBatchAttempts:2});
    database.exec('CREATE TABLE IF NOT EXISTS _cloud_brand_occurrences(scope TEXT NOT NULL,project_id TEXT NOT NULL,last_started INTEGER NOT NULL,PRIMARY KEY(scope,project_id))');
  }
  timestamp(){return new Date(this.now()).toISOString();}
  checkSource(profile){const source=hostedBrandCheckSource(profile,this.env,this.aiBudget);if(!source.ready)return source;const count=this.store.listPrompts(profile.projectId).length;return count>16?{ready:false,reason:'Saved prompts exceed the hosted limit of 16.'}:source;}
  digest(projectId,scope){const profile=this.store.getProfile(projectId);return scope==='api'?snapshotDigest({profile,prompts:this.store.listPrompts(projectId)}):profileDigest(profile);}
  sourceOptions(project,projectId,scope,trigger,digest){
    const assertCurrent=()=>{const latest=this.store.getProfile(projectId);if(this.digest(projectId,scope)!==digest||trigger==='scheduled'&&!latest?.schedule)throw new BrandEvidenceError('Brand collection policy changed',409);};
    const now=()=>this.timestamp(),authorizeWebsite=value=>approvedBrandWebsite(value,project),collectorFactory=()=>hostedBrandCollector(project,{fetchImpl:this.fetchImpl,assertCurrent,now,allowed:this.allowed});
    return {now,collectorFactory,assertCurrent,authorizeWebsite,sourceResolver:profile=>scope==='brief'?hostedBrandCheckSource(profile,this.env,this.aiBudget):this.checkSource(profile),ask:hostedBrandAsk(this.env,this.aiBudget,{allowed:this.allowed,assertCurrent})};
  }
  async acquire(projectId,scope,trigger,expectedDigest,work){
    if(!await this.allowed())throw new BrandEvidenceError('Hosted brand collection unavailable; previous evidence retained',503);
    this.store.recoverHostedRuns(this.timestamp());
    const projects=await this.catalog(),project=projects.find(row=>row.id===projectId&&activeProject(row)),profile=this.store.getProfile(projectId);
    if(!project||scope!=='brief'&&!profile)throw new BrandEvidenceError('Current project and brand profile required',404);
    const digest=this.digest(projectId,scope);
    if(expectedDigest&&expectedDigest!==digest||trigger==='scheduled'&&!scheduleOpen(profile,this.now()))throw new BrandEvidenceError('Brand collection policy changed',409);
    const current=this.#active;
    if(current){
      if(scope!=='brief'&&current.projectId===projectId&&current.scope===scope&&current.digest===digest)return current.promise;
      throw new BrandEvidenceError('Another hosted brand refresh is running; retry shortly',409);
    }
    const options=this.sourceOptions(project,projectId,scope,trigger,digest);
    const promise=Promise.resolve().then(()=>work(options,project)).finally(()=>{this.#active=null;});
    this.#active={projectId,scope,digest,promise};return promise;
  }
  refresh(projectId,scope,trigger='manual',expectedDigest=null){
    if(!['community','api'].includes(scope))throw new BrandEvidenceError('Unsupported hosted brand scope');
    return this.acquire(projectId,scope,trigger,expectedDigest,async options=>{
      if(scope==='api'){
        let toleratedGatewayError=false;
        const stopOnError=error=>{
          if(toleratedGatewayError)return true;
          if(error?.code!=='HOSTED_AI_UNAVAILABLE')return false;
          if(error.statusCode===502&&this.aiBudget.available()){
            toleratedGatewayError=true;
            return false; // Keep the failed observation; run only untouched prompts.
          }
          return true;
        };
        return {projectId,api:await runApiModelCheck({store:this.store,projectId,trigger,env:this.env,...options,maxPrompts:16,stopOnError})};
      }
      options.assertCurrent();const community=await collectCommunityEvidence({store:this.store,projectId,...options});
      options.assertCurrent();const website=await collectWebsiteEvidence({store:this.store,projectId,...options});
      return {projectId,community,website};
    });
  }
  brief(projectId,url){
    return this.acquire(projectId,'brief','manual',null,async(options,project)=>{
      const approved=approvedBrandWebsite(url,project);
      return prepareCommunityBrief({store:this.store,projectId,url:approved.href,env:this.env,...options});
    });
  }
  async step(setRecovery){
    if(!await this.allowed())return null;
    if(this.#active)return this.now()+minute;
    this.store.recoverHostedRuns(this.timestamp());
    const projects=await this.catalog(),current=new Set(projects.filter(activeProject).map(row=>row.id));
    let claimed=this.jobs.claim();
    if(claimed?.exhausted)return this.now()+minute;
    if(!claimed){
      const due=[...dueCommunityProjects(this.store,{now:this.timestamp()}).map(projectId=>({projectId,scope:'community'})),...dueProjects(this.store,{now:this.timestamp()}).map(projectId=>({projectId,scope:'api'}))].filter(row=>current.has(row.projectId));
      for(const {projectId,scope} of due){
        const profile=this.store.getProfile(projectId);if(!profile?.schedule)continue;
        if(scope==='api'&&(!this.checkSource(profile).ready||!this.store.listPrompts(projectId).length||this.store.listPrompts(projectId).length>16))continue;
        const previous=this.database.prepare('SELECT last_started FROM _cloud_brand_occurrences WHERE scope=? AND project_id=?').get(scope,projectId);
        const cadence=profile.schedule==='daily'?23*hour:6*24*hour;
        if(previous&&this.now()-previous.last_started<cadence)continue;
        const digest=this.digest(projectId,scope),started=this.now(),input={family:`brand-${scope}`,projectId,scope,profileDigest:digest};
        const job=this.jobs.start(input,`brand:${scope}:${projectId}:${started}`,()=>this.database.prepare('INSERT INTO _cloud_brand_occurrences VALUES(?,?,?) ON CONFLICT(scope,project_id) DO UPDATE SET last_started=excluded.last_started').run(scope,projectId,started));
        if(job.phase==='queued'||job.phase==='running'){claimed=this.jobs.claim();if(claimed)break;}
      }
    }
    if(!claimed||claimed.exhausted)return this.now()+hour;
    const {job,token}=claimed;
    await setRecovery(this.now()+10*minute);
    try{
      const profile=this.store.getProfile(job.projectId);
      if(!current.has(job.projectId)||!scheduleOpen(profile,this.now())||this.digest(job.projectId,job.scope)!==job.profileDigest){this.jobs.finish(job.runId,token,{state:'failed',summary:'Owner brand policy changed'});return this.now()+minute;}
      const result=await this.refresh(job.projectId,job.scope,'scheduled',job.profileDigest);
      const statuses=job.scope==='api'?[result.api?.status]:[result.community?.status,result.website?.status];
      const complete=statuses.every(status=>['completed','skipped'].includes(status))&&statuses.includes('completed');
      this.jobs.finish(job.runId,token,{state:complete?'succeeded':'failed',summary:complete?'Hosted brand evidence collected':statuses.every(status=>status==='skipped')?'No eligible public sources configured':'One or more public sources unavailable; previous evidence retained'});
    }catch(error){
      try{if(error.statusCode===409||error.statusCode===404)this.jobs.finish(job.runId,token,{state:'failed',summary:'Owner brand policy changed; previous evidence retained'});
      else this.jobs.advance(job.runId,token,job.progress??{},{state:'queued',summary:'Hosted brand collection interrupted; bounded retry pending'});}catch{/* An expired lease cannot advance the job. */}
    }
    return this.now()+minute;
  }
}
