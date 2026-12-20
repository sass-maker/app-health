import { geoProvider, geoProviderDefinition, geoProviderReceiptFamily } from './geo-provider-contract.mjs';
import { admitGeoProvider,reserveGeoProvider,persistGeoProvider,completeGeoProvider,readGeoProviderBatch,replayGeoProvider,geoProviderStatus,recoverGeoProvider } from './geo-provider-feed.mjs';
import { geoBatchLimit,readGeoPolicy,qualifyGeoBatch,reserveGeoBatch,persistGeoBatch,completeGeoBatch,geoImportStatus,readGeoBatch,replayAcceptedGeoBatch } from './geo-import.mjs';
import { admitSurfaceRun,prepareCohort,enrollCohort,dueFollowups,reserveFollowup,commitFollowup,hostedCohortSummaries,cohortDetails,overlayHostedCohorts } from './index-followups.mjs';
import { buildOperationsSnapshot } from '../../../../../scripts/lib/operations-normalize.mjs';
import { mcpHealthMetadataKey, mcpHealthPublication, mcpHealthRows, qualifyMcpHealth } from './mcp-health.mjs';
import { projectFleetMetricSummary } from '../../../scripts/readiness-summary.mjs';
import { isCurrentPortfolioProject as isCurrentBrandProject } from '../lib/dashboard-backend/domain-scope.mjs';
import { uiSourceMetadataKey,overlayUiSource,hostedUiCoverage,reconcileUiSourceFeed } from './ui-source-feed.mjs';
import { DurableObject } from 'cloudflare:workers';
import dashboardSchema from '../lib/dashboard-backend/migrations/001-initial.sql';
import brandSchema from '../lib/brand-evidence/schema.sql';
import { SqlDashboardStore } from '../lib/dashboard-backend/store-core.mjs';
import { HostedBrandEvidenceStore,HostedBrandCadence } from './brand-cadence.mjs';
import { apiModelObservations } from '../lib/dashboard-backend/api-model-evidence.mjs';
import { hostedWeeklyReport,refreshWeekly,refreshCampaigns,campaignOperationsEvidence } from './hosted-derived.mjs';
import { hostedSpendSnapshot,refreshHostedSpend } from './hosted-spend.mjs';
import { SqlAppStoreStore } from '../lib/app-store/store-core.mjs';
import { GrowthCycleStore } from '../lib/brand-evidence/growth-cycle.mjs';
import { createBrandEvidenceRoutes } from '../lib/brand-evidence/routes-core.mjs';
import { createAppStoreRoutes } from '../lib/app-store/routes.mjs';
import { HostedAppStoreCadence } from './app-store-cadence.mjs';
import { buildReadinessProjection, readinessObservations, saveReadiness } from '../lib/dashboard-backend/readiness.mjs';
import { localMcpArgs,mcpReadinessResult,mcpCollectionsResult,mcpDomainResult } from '../lib/dashboard-backend/mcp-read-projection.mjs';
import { outcomeProjection, OUTCOME_SOURCES } from '../lib/dashboard-backend/outcome-projection.mjs';
import { readRefreshReceipt, recordRefreshReceipt, buildEvidenceEnvelope } from '../lib/dashboard-backend/evidence-freshness.mjs';
import { exportStoreSnapshot, importStoreSnapshot,snapshotDigest,STORE_TABLES } from '../lib/store-snapshot.mjs';
import { durableSqlDatabase, durableTransaction } from './sql-adapter.mjs';
import { DurableJobs } from './jobs.mjs';
import { HTTP_FAMILIES,clarityRegistry,collectHttpBatch,currentCollectorProjects,cloudUsageEligible,readCloudUsageAuthority,prepareBatchPublication,commitBatchPublication,httpReadinessObservations,liveClarityProjection,httpClarityProjections } from './http-collectors.mjs';
import { CLOUD_USAGE_SOURCES } from '../lib/dashboard-backend/measurement-contract.mjs';
import { readEvidence } from './evidence.mjs';
import { jsonResponse, readJson, routeResponse } from './http.mjs';
import { hostedCollectorSeed, ownerEnvironment, productionSeedMatches, productionWriterActive, validDigest } from '../lib/hosted-owner-identity.mjs';
import { verifyProductionActivation } from './production-activation.mjs';
import { inventoryArtifactDigest,inventoryArtifactKey,writeInventoryArtifact,verifyInventoryReference } from './sitemap-inventory.mjs';
import { reserveInventory,completeInventory,pinInventory,acceptInventory,inventoryPruneCandidates,beginInventoryPrune,finishInventoryPrune } from './inventory-registry.mjs';
import { collectorFamilies,collectorFeedLimit, newerCollectorRecords, overlayStagingObservations, completePerformanceCoverage } from './staging-collector-feed.mjs';
const unavailable = message => { throw Object.assign(new Error(message), { statusCode: 503 }); };
const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }); };
function opsProductionLabels(snapshot){
  return {...snapshot,families:snapshot.families.map(family=>family.id==='collectors'?{...family,producer:'App Health production collectors',collector:'Private production evidence status'}:family),feeds:snapshot.feeds.map(feed=>feed.familyId==='collectors'?{...feed,name:feed.name.replace('Site Health','App Health production'),producer:'App Health production collectors',collector:'Private production evidence status'}:feed)};
}
class StoreState extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env); this.database = durableSqlDatabase(ctx.storage); this.transaction = durableTransaction(ctx.storage);
    this.database.exec('PRAGMA foreign_keys=ON');
  }
  async writerAvailable() {
    return this.env.SITE_HEALTH_WRITER_ROLE === 'active'
      && await this.env.DASHBOARD.getByName(this.env.OWNER_STORE_ID).writerAvailable();
  }
  async route(request, ...args) {
    try {
      if(!['GET','HEAD'].includes(request.method)&&!await this.writerAvailable())unavailable('Staging and read-only writes are disabled');
      return await this.handleRoute(request, ...args);
    }
    catch (error) { return jsonResponse(error.statusCode ?? (error.code ? 422 : 503), { error: error.statusCode && error.statusCode < 500 ? error.message : 'Site Health cloud operation unavailable', ...(error.code ? {code:error.code} : {}) }); }
  }
  exportSnapshot() { return this.transaction(() => exportStoreSnapshot(this.database, this.kind)); }
  importSnapshot(snapshot) { return importStoreSnapshot(this.database, this.transaction, snapshot, this.kind); }
}
export class DashboardState extends StoreState {
  #dashboardStore;
  #dashboardJobs;
  #startup;
  #rawTransaction;
  #derivedPending;
  #indexCatalog;
  constructor(ctx, env) {
    super(ctx, env); this.kind='dashboard';
    this.#rawTransaction=this.transaction;
    this.transaction=work=>{this.initializeDashboard();return this.#rawTransaction(work);};
  }
  // Ordinary dashboard, seed, and scheduler paths initialize on first use.
  // A named MCP read deliberately never reaches these initialization getters.
  initializeDashboard(){
    if(this.#dashboardStore)return;
    const store=new SqlDashboardStore({database:this.database,transaction:this.#rawTransaction,migrationSql:dashboardSchema});
    const jobs=new DurableJobs(this.database,this.#rawTransaction,{now:()=>Date.parse(this.now())});
    this.database.exec(`CREATE TABLE IF NOT EXISTS _cloud_publications (job_id TEXT NOT NULL,batch_id TEXT NOT NULL,digest TEXT NOT NULL,published_at TEXT NOT NULL,PRIMARY KEY(job_id,batch_id));
      CREATE TABLE IF NOT EXISTS _cloud_schedules (family TEXT PRIMARY KEY,next_due INTEGER NOT NULL,cadence INTEGER NOT NULL);`);
    this.#dashboardStore=store;
    this.#dashboardJobs=jobs;
    this.#startup=this.ctx.blockConcurrencyWhile(()=>this.scheduleJobs());
  }
  dashboardStore(){this.initializeDashboard();return this.#dashboardStore;}
  dashboardJobs(){this.initializeDashboard();return this.#dashboardJobs;}
  async route(request,...args){this.initializeDashboard();await this.#startup;return super.route(request,...args);}
  exportSnapshot(){this.initializeDashboard();return super.exportSnapshot();}
  importSnapshot(snapshot){this.initializeDashboard();return super.importSnapshot(snapshot);}
  readOnlyDashboardStore(){
    const names=new Set(this.database.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row=>row.name));
    if(!STORE_TABLES.dashboard.every(name=>names.has(name))||!this.database.prepare('SELECT version FROM schema_migrations WHERE version=1').get())return null;
    return new SqlDashboardStore({database:this.database,transaction:this.#rawTransaction,migrationSql:dashboardSchema,initialize:false});
  }
  ownerMcpRuntime(){const store=this.readOnlyDashboardStore();return store?.getMetadata('cloud:runtime')?.value??null;}
  now() { return new Date().toISOString(); }
  activeWriter() { return productionWriterActive(this.env, this.runtime()); }
  writerAvailable() { return this.activeWriter(); }
  runtime() { return this.dashboardStore().getMetadata('cloud:runtime')?.value ?? null; }
  stagingCollectorsEnabled(runtime) {
    return this.env.SITE_HEALTH_WRITER_ROLE === 'staging' && !!hostedCollectorSeed(this.env, runtime);
  }
  collectorPolicy(family, runtime) {
    if (this.activeWriter()) return runtime?.collectors?.[family];
    if (family === 'clarity' && this.stagingCollectorsEnabled(runtime) && runtime.clarityPolicy) {
      return { enabled: true, schedule: true };
    }
    return null;
  }
  inventoryRegistryAllowed(seedDigest){if(hostedCollectorSeed(this.env,this.runtime())!==seedDigest)fail('Inventory artifact exchange unavailable',403);}
  #inventoryPending=Promise.resolve();
  #inventoryOperation(operation){
    const current=this.#inventoryPending.catch(()=>{}).then(operation);
    this.#inventoryPending=current;return current;
  }
  #inventoryExchangeKey(seedDigest){return `collectors/${this.env.OWNER_STORE_ID}/${seedDigest}/sitemap-inventory.json`;}
  async #inventoryExchangeReferences(seedDigest){
    const object=await this.env.COLLECTOR_EXCHANGE.get(this.#inventoryExchangeKey(seedDigest));
    if(!object)return new Set();
    if(object.size>collectorFeedLimit)return new Set();
    let doc;try{doc=await object.json();}catch(error){if(error instanceof SyntaxError)return new Set();throw error;}
    if(doc?.stageId!==this.env.OWNER_STORE_ID||doc.seedDigest!==seedDigest||doc.family!=='sitemap-inventory'||!Array.isArray(doc.rows)
      ||object.customMetadata?.qualifiedDigest!==snapshotDigest(doc))return new Set();
    return new Set(doc.rows.map(row=>row.artifactDigest));
  }
  async #retireInventory(seedDigest,target,references){
    if(references.has(target.digest)||!this.transaction(()=>beginInventoryPrune(this.dashboardStore(),target,target.digest,this.now())))return;
    await this.env.EVIDENCE.delete(inventoryArtifactKey(this.env.OWNER_STORE_ID,seedDigest,target.digest));
    this.transaction(()=>finishInventoryPrune(this.dashboardStore(),target,target.digest));
  }
  publishInventoryArtifact(seedDigest,artifact){return this.#inventoryOperation(async()=>{
    this.inventoryRegistryAllowed(seedDigest);
    const digest=inventoryArtifactDigest(artifact);
    const candidates=inventoryPruneCandidates(this.dashboardStore(),this.now(),artifact);
    if(candidates.length){const references=await this.#inventoryExchangeReferences(seedDigest);for(const candidate of candidates)await this.#retireInventory(seedDigest,candidate,references);}
    this.transaction(()=>reserveInventory(this.dashboardStore(),artifact,digest,this.now()));
    await writeInventoryArtifact(this.env.EVIDENCE,artifact,this.env.OWNER_STORE_ID,seedDigest);
    this.transaction(()=>completeInventory(this.dashboardStore(),artifact,digest,this.now()));
    return digest;
  });}
  commitInventoryExchange(seedDigest,rows,encoded,etag){return this.#inventoryOperation(async()=>{
    this.inventoryRegistryAllowed(seedDigest);
    for(const row of rows)await verifyInventoryReference(this.env.EVIDENCE,this.env.OWNER_STORE_ID,seedDigest,row);
    this.transaction(()=>pinInventory(this.dashboardStore(),rows,this.now()));
    return !!await this.env.COLLECTOR_EXCHANGE.put(this.#inventoryExchangeKey(seedDigest),encoded,{
      onlyIf:etag?{etagMatches:etag}:{etagDoesNotMatch:'*'},customMetadata:{qualifiedDigest:snapshotDigest(JSON.parse(encoded))},
    });
  });}
  pruneInventoryArtifacts(seedDigest){return this.#inventoryOperation(async()=>{
    this.inventoryRegistryAllowed(seedDigest);
    const candidates=inventoryPruneCandidates(this.dashboardStore(),this.now());if(!candidates.length)return;
    const references=await this.#inventoryExchangeReferences(seedDigest);
    for(const candidate of candidates)await this.#retireInventory(seedDigest,candidate,references);
  });}
  applyUiSourceFeed(manifestDigest,feed){
    return this.transaction(()=>{
      const runtime=this.runtime(),seedDigest=hostedCollectorSeed(this.env,runtime);
      if(ownerEnvironment(this.env.OWNER_STORE_ID)!=='production'||!seedDigest||manifestDigest!==this.env.SITE_HEALTH_PRODUCTION_UI_TARGETS_DIGEST||feed.attempt?.seedDigest!==seedDigest||feed.attempt?.stageId!==this.env.OWNER_STORE_ID||feed.attempt?.manifestDigest!==manifestDigest)fail('UI source publication unavailable',403);
      const current=this.dashboardStore().getMetadata(uiSourceMetadataKey)?.value;
      if(current?.attempt?.manifestDigest===manifestDigest&&Date.parse(current.attempt.finishedAt)>=Date.parse(feed.attempt.finishedAt))return false;
      this.dashboardStore().setMetadata(uiSourceMetadataKey,reconcileUiSourceFeed(current,feed),{now:feed.attempt.finishedAt});return true;
    });
  }
  publishMcpHealth(seedDigest,input,identity){
    return this.transaction(()=>{
      const runtime=this.runtime();
      if(ownerEnvironment(this.env.OWNER_STORE_ID)!=='production'||hostedCollectorSeed(this.env,runtime)!==seedDigest||!validDigest(seedDigest))fail('MCP health publication unavailable',403);
      const receipt=qualifyMcpHealth(input,identity,this.now());
      const store=this.dashboardStore(),current=store.getMetadata(mcpHealthMetadataKey)?.value;
      const publication=mcpHealthPublication(current,receipt,seedDigest);
      if(publication.next)store.setMetadata(mcpHealthMetadataKey,publication.next,{now:receipt.checkedAt});
      return publication.state;
    });
  }
  async uiSourceProjection(runtime,projects,store=this.dashboardStore()){
    const baseline=(await readEvidence(this.env.EVIDENCE,runtime.uiLibrary,'ui-library')).payload;
    return overlayUiSource(baseline,store.getMetadata(uiSourceMetadataKey)?.value,this.env.SITE_HEALTH_PRODUCTION_UI_TARGETS_DIGEST,this.now(),projects);
  }
  collectorAttempt(seedDigest,family){
    if(hostedCollectorSeed(this.env,this.runtime())!==seedDigest||!collectorFamilies.includes(family))return null;
    return this.dashboardStore().getMetadata(`cloud:staging-attempt:${family}`)?.value??null;
  }
  applyStagingCollectorFeed(seedDigest, { family, records, targetCount, finishedAt, resultCount=Object.keys(records).length,attemptProjectId,fullAttempt,selectiveAttempts={},completedCoverage }) {
    return this.transaction(() => {
      const runtime = this.runtime();
      const expectedSeed = hostedCollectorSeed(this.env, runtime);
      if (!expectedSeed || expectedSeed !== seedDigest
        || !collectorFamilies.includes(family)) fail('Staging collection is unavailable', 403);
      const key = `cloud:staging-observations:${family}`;
      const attempt = `cloud:staging-attempt:${family}`;
      const previous = this.dashboardStore().getMetadata(attempt)?.value;
      const coverageKey='cloud:production-performance-coverage';
      const backfill=family==='performance'&&ownerEnvironment(this.env.OWNER_STORE_ID)==='production'&&previous===finishedAt&&!this.dashboardStore().getMetadata(coverageKey);
      if (previous && Date.parse(previous) >= Date.parse(finishedAt)&&!backfill) return false;
      const merged = newerCollectorRecords(this.dashboardStore().getMetadata(key)?.value ?? {}, records, family, this.now());
      if (merged) this.dashboardStore().setMetadata(key, merged, { now: finishedAt });
      if(family==='sitemap-inventory'){const accepted=merged??this.dashboardStore().getMetadata(key)?.value??{};
        acceptInventory(this.dashboardStore(),Object.entries(accepted).filter(([key])=>Object.hasOwn(records,key)).map(([,row])=>row));}
      this.dashboardStore().setMetadata(attempt, finishedAt, { now: finishedAt });
      const tier=ownerEnvironment(this.env.OWNER_STORE_ID);
      const label=tier==='production'?'Production':'Staging';
      const source=family==='sitemap-inventory'?'sitemap-inventory':OUTCOME_SOURCES[family];
      const fullKey='cloud:full-portfolio-attempt:performance';
      const productionPerformance=tier==='production'&&family==='performance';
      const fullRun=(at,count,qualifiedComplete=true,lastSuccessAt)=>({
        family:source,scope:'portfolio',runId:`${tier}-${family}-${Date.parse(at)}`,
        state: !targetCount?'unavailable':count<targetCount||!qualifiedComplete?'failed':'succeeded',
        startedAt:at,finishedAt:at,resultCount:count,
        ...(count<targetCount||!qualifiedComplete?{code:`${tier.toUpperCase()}_COLLECTION_INCOMPLETE`}:{}),
        summary:`${label} runner returned ${count} of ${targetCount} targets${count===targetCount&&!qualifiedComplete?'; complete same-window evidence is unverified':''}`,
        ...(lastSuccessAt?{lastSuccessAt}:{}),
      });
      if(productionPerformance){
        let original=this.dashboardStore().getMetadata(fullKey)?.value;
        const portfolio=readRefreshReceipt(this.dashboardStore(),source);
        const storedCoverage=this.dashboardStore().getMetadata(coverageKey)?.value;
        if(!original&&portfolio&&portfolio.runId===`production-performance-${Date.parse(portfolio.finishedAt)}`){
          original=portfolio;this.dashboardStore().setMetadata(fullKey,original,{now:finishedAt});
        }
        if(!attemptProjectId&&!fullAttempt){
          // Older full exchange objects prove membership only when the
          // actual count equals all retained canonical rows.
          fullAttempt={finishedAt,resultCount,readings:Object.keys(records).length===resultCount?Object.fromEntries(Object.entries(records).map(([id,row])=>[id,row.observedAt])):{}};
        }
        const qualifiedFull=completePerformanceCoverage({targetCount,fullAttempt});
        const priorSuccess=[completedCoverage?.completedAt,storedCoverage?.completedAt].filter(at=>fullAttempt&&Date.parse(at)<Date.parse(fullAttempt.finishedAt)).sort().at(-1);
        const requalifyLegacy=fullAttempt&&original?.finishedAt===fullAttempt.finishedAt&&!storedCoverage;
        if(!attemptProjectId||fullAttempt&&(!original||Date.parse(fullAttempt.finishedAt)>Date.parse(original.finishedAt)||requalifyLegacy)){
          const at=fullAttempt?.finishedAt??finishedAt,count=fullAttempt?.resultCount??resultCount;
          recordRefreshReceipt(this.dashboardStore(),fullRun(at,count,!!qualifiedFull,priorSuccess),{inheritSuccess:false});
          original=readRefreshReceipt(this.dashboardStore(),source);
          this.dashboardStore().setMetadata(fullKey,original,{now:finishedAt});
        }
        if(attemptProjectId&&!Object.hasOwn(selectiveAttempts,attemptProjectId))selectiveAttempts={...selectiveAttempts,[attemptProjectId]:{finishedAt,resultCount}};
        for(const [projectId,projectAttempt] of Object.entries(selectiveAttempts)){
          const old=readRefreshReceipt(this.dashboardStore(),source,{scope:'project',projectId});
          if(old&&Date.parse(old.finishedAt)>=Date.parse(projectAttempt.finishedAt))continue;
          const count=projectAttempt.resultCount,at=projectAttempt.finishedAt;
          recordRefreshReceipt(this.dashboardStore(),{
            family:source,scope:'project',projectId,runId:`production-performance-retry-${Date.parse(at)}`,
            label:'Selective Lighthouse retry',state:count===1?'succeeded':'failed',startedAt:at,finishedAt:at,resultCount:count,
            code:'PRODUCTION_COLLECTION_INCOMPLETE',summary:`Production selective retry returned ${count} of 1 target`,lastSuccessAt:projectAttempt.lastSuccessAt,
          });
        }
        const coverage=completePerformanceCoverage({targetCount,fullAttempt,selectiveAttempts});
        const historical=completedCoverage&&(!storedCoverage?.completedAt||Date.parse(completedCoverage.completedAt)>=Date.parse(storedCoverage.completedAt))?completedCoverage:storedCoverage;
        const latestCoverage=coverage&&(!historical?.completedAt||Date.parse(coverage.completedAt)>=Date.parse(historical.completedAt))?coverage:historical;
        this.dashboardStore().setMetadata(coverageKey,latestCoverage??{oldestObservedAt:null},{now:finishedAt});
        if(coverage?.recovered){
          const at=coverage.completedAt;
          recordRefreshReceipt(this.dashboardStore(),{family:source,scope:'portfolio',runId:`production-performance-recovered-${Date.parse(at)}`,
            label:`Recovered ${targetCount}/${targetCount} canonical targets via selective retry (1/1)`,
            state:'succeeded',startedAt:at,finishedAt:at,resultCount:1});
        }else if(attemptProjectId&&!(latestCoverage?.completedAt&&readRefreshReceipt(this.dashboardStore(),source)?.state==='succeeded'&&original?.runId?.startsWith('production-performance-'))){
          const fullSummary=original?`Latest full runner returned ${original.resultCount} of ${targetCount} targets.`:'No qualified full production attempt.';
          recordRefreshReceipt(this.dashboardStore(),{family:source,scope:'portfolio',runId:`production-performance-partial-retry-${Date.parse(finishedAt)}`,
            label:'Portfolio coverage remains incomplete',state:'failed',startedAt:finishedAt,finishedAt,resultCount,lastSuccessAt:latestCoverage?.completedAt,
            code:'PRODUCTION_COLLECTION_INCOMPLETE',summary:`${fullSummary} Selective retry returned ${resultCount} of 1 target; complete same-window coverage is unverified.`},{inheritSuccess:false});
        }
      }else recordRefreshReceipt(this.dashboardStore(),fullRun(finishedAt,resultCount));
      return true;
    });
  }
  publishStagingRuntime(manifest) {
    if (this.env.SITE_HEALTH_WRITER_ROLE !== 'staging'
      || !/^[a-f0-9]{64}$/.test(manifest?.stagingSeedDigest ?? '')
      || manifest.stagingSeedDigest !== this.env.SITE_HEALTH_STAGING_SEED_DIGEST) {
      fail('Staging seed publication is unavailable', 403);
    }
    return this.transaction(() => {
      const current = this.runtime();
      if (current?.stagingSeedDigest === manifest.stagingSeedDigest) return current.revision;
      if (current) fail('Runtime revision conflict', 409);
      this.dashboardStore().setMetadata('cloud:runtime', { ...manifest, revision: 1 });
      return 1;
    });
  }
  publishProductionRuntime(manifest) {
    if (this.env.SITE_HEALTH_WRITER_ROLE !== 'production-standby' || !productionSeedMatches(this.env, manifest)) {
      fail('Production seed publication is unavailable', 403);
    }
    return this.transaction(() => {
      const current = this.runtime();
      if (current?.ownerStoreId === manifest.ownerStoreId && current.productionSeedDigest === manifest.productionSeedDigest) return current.revision;
      if (current) fail('Runtime revision conflict', 409);
      this.dashboardStore().setMetadata('cloud:runtime', { ...manifest, revision: 1 });
      return 1;
    });
  }
  async publishProductionActivation(document) {
    const active = this.transaction(() => {
      const runtime = this.runtime();
      const activation = verifyProductionActivation(document, this.env, runtime);
      if (productionWriterActive(this.env, runtime)) return runtime.revision;
      if (runtime.revision !== activation.expectedRevision || runtime.productionActivationDigest) fail('Production runtime revision conflict', 409);
      const revision = runtime.revision + 1;
      this.dashboardStore().setMetadata('cloud:runtime', { ...runtime, revision,
        productionActivationRevision: revision, productionActivationDigest: activation.digest,
        collectors: activation.collectors, externalCollectors: activation.externalCollectors });
      return revision;
    });
    await this.scheduleJobs();
    return active;
  }
  recordJobReceipts(run) {
    const current=readRefreshReceipt(this.dashboardStore(),run.family,run);
    if(!current||(current.runId===run.runId&&current.state==='running'))recordRefreshReceipt(this.dashboardStore(),run);
    if(run.family==='clarity'&&['failed','unavailable'].includes(run.state)){
      for(const projectId of run.targets??[]){
        const target={scope:'project',projectId};
        const receipt=readRefreshReceipt(this.dashboardStore(),'clarity',target);
        if(receipt?.runId===run.runId&&receipt.state==='running')recordRefreshReceipt(this.dashboardStore(),{...run,...target,resultCount:0});
      }
    }
  }
  async configureRuntime(manifest, expectedRevision = 0) {
    // Internal RPC only. Publication needs explicit operator preparation; this
    // method never reads arbitrary R2 keys or native filesystem paths.
    if (ownerEnvironment(this.env.OWNER_STORE_ID) === 'production') fail('Production runtime needs verified activation', 403);
    const configured=this.transaction(() => {
      const previous = this.runtime();
      if ((previous?.revision ?? 0) !== expectedRevision) fail('Runtime revision conflict', 409);
      if (!manifest?.catalog || !manifest?.dashboard) fail('Catalog and dashboard evidence are required');
      const value = { ...manifest, revision: expectedRevision + 1 };
      this.dashboardStore().setMetadata('cloud:runtime', value); return value;
    });
    await this.scheduleJobs();return configured;
  }
  reserveHostedBrandPublication(seedDigest){
    return this.transaction(()=>{
      const runtime=this.runtime();
      if(!this.activeWriter()||runtime.productionSeedDigest!==seedDigest||this.env.SITE_HEALTH_PRODUCTION_BRAND_COLLECTIONS!=='1')unavailable('Hosted brand readings unavailable');
      const store=this.dashboardStore(),sequenceKey='cloud:brand-api-publication-seq';
      const revision=Math.max(store.getMetadata(sequenceKey)?.value??0,store.getMetadata('cloud:brand-api-readiness')?.value?.revision??0)+1;
      if(!Number.isSafeInteger(revision))unavailable('Hosted brand publication limit');
      store.setMetadata(sequenceKey,revision);return revision;
    });
  }
  async geoOwnerRoute(request,runtime,projects){
    const url=new URL(request.url),method=request.method,identity=this.env.OWNER_STORE_ID;
    const seedDigest=runtime.productionSeedDigest,policyDigest=this.env.SITE_HEALTH_PRODUCTION_GEO_POLICY_DIGEST;
    if(!productionSeedMatches(this.env,runtime))return jsonResponse(404,{error:'Root search import is not configured'});
    const store=this.dashboardStore();
    if(method==='GET'&&url.search){
      if(url.searchParams.size!==1||!url.searchParams.has('date'))return jsonResponse(400,{error:'Use one root search date'});
      const result=await readGeoBatch(this.env.EVIDENCE,store,identity,seedDigest,url.searchParams.get('date'));
      return jsonResponse(result?200:404,result??{error:'Root search batch not found'});
    }
    if(url.search||!['GET','POST'].includes(method))return jsonResponse(405,{error:'Use GET or POST'});
    if(method==='GET'){
      const policy=await readGeoPolicy(this.env.EVIDENCE,{identity,seedDigest,policyDigest,catalog:{projects}});
      return jsonResponse(200,geoImportStatus(store,policy,policyDigest));
    }
    if(!productionWriterActive(this.env,this.runtime()))unavailable('Root search import unavailable');
    const input=await readJson(request,geoBatchLimit);
    const replay=await replayAcceptedGeoBatch(this.env.EVIDENCE,store,identity,seedDigest,input);
    if(replay)return jsonResponse(200,replay);
    const policy=await readGeoPolicy(this.env.EVIDENCE,{identity,seedDigest,policyDigest,catalog:{projects}});
    const batch=qualifyGeoBatch(input,policy,policyDigest);
    const baseline=(await readEvidence(this.env.EVIDENCE,runtime.dashboard,'dashboard')).payload;
    const authorized=()=>productionWriterActive(this.env,this.runtime())&&this.runtime().productionSeedDigest===seedDigest&&this.runtime().catalog?.digest===runtime.catalog?.digest;
    const reservation=this.transaction(()=>{
      if(!authorized())unavailable('Root search import unavailable');
      return reserveGeoBatch(store,batch,policy,baseline,Date.parse(this.now()),projects);
    });
    if(reservation.existing){
      await readGeoBatch(this.env.EVIDENCE,store,identity,seedDigest,batch.date);
      return jsonResponse(200,{...reservation.existing,created:false});
    }
    await persistGeoBatch(this.env.EVIDENCE,reservation.batch,reservation.digest);
    const result=this.transaction(()=>{
      if(!authorized())unavailable('Root search import authorization changed; retry the original batch');
      return completeGeoBatch(store,reservation.batch,reservation,Date.parse(this.now()));
    });
    return jsonResponse(result.created?201:200,result);
  }
  async geoProviderExchange(seedDigest,runId,action,input){
    const runtime=this.runtime(),policyDigest=this.env.SITE_HEALTH_PRODUCTION_GEO_POLICY_DIGEST,identity=this.env.OWNER_STORE_ID;
    const source=geoProviderDefinition(this.env.SITE_HEALTH_PRODUCTION_GEO_PROVIDER).source;
    const authorized=()=>geoProviderDefinition(this.env.SITE_HEALTH_PRODUCTION_GEO_PROVIDER).source===source&&this.env.SITE_HEALTH_PRODUCTION_GEO_COLLECTIONS==='1'&&hostedCollectorSeed(this.env,this.runtime())===seedDigest&&ownerEnvironment(identity)==='production'&&this.runtime().catalog?.digest===runtime.catalog?.digest&&this.env.SITE_HEALTH_PRODUCTION_GEO_POLICY_DIGEST===policyDigest;
    if(!authorized())unavailable('GEO provider collection unavailable');
    const catalog=await this.indexCatalog(runtime);
    const policy=await readGeoPolicy(this.env.EVIDENCE,{identity,seedDigest,policyDigest,catalog});
    const store=this.dashboardStore(),now=Date.parse(this.now()),catalogDigest=runtime.catalog.digest;
    if(action==='targets'){
      await recoverGeoProvider(this.env.EVIDENCE,store,identity,seedDigest,policyDigest,catalogDigest,now,this.transaction,catalog.projects,authorized,source);
      return this.transaction(()=>{
        if(!authorized())unavailable('GEO provider authorization changed');
        return admitGeoProvider(store,policy,policyDigest,catalog.projects,catalogDigest,runId,now,source);
      });
    }
    if(action!=='observations')fail('Unknown GEO provider exchange',404);
    const reservation=this.transaction(()=>{
      if(!authorized())unavailable('GEO provider authorization changed');
      return reserveGeoProvider(store,input,runId,identity,seedDigest,policyDigest,catalogDigest,now,source);
    });
    if(reservation.existing)return replayGeoProvider(this.env.EVIDENCE,store,identity,seedDigest,input,reservation.existing);
    await persistGeoProvider(this.env.EVIDENCE,reservation.batch,reservation.digest);
    return this.transaction(()=>{
      if(!authorized())unavailable('GEO provider authorization changed');
      return completeGeoProvider(store,reservation.batch,reservation.digest,catalog.projects,Date.parse(this.now()));
    });
  }
  async geoProviderOwnerRoute(request,runtime){
    if(!productionSeedMatches(this.env,runtime))return jsonResponse(404,{error:'GEO provider unavailable'});
    if(request.method!=='GET')return jsonResponse(405,{error:'Use GET'});
    const url=new URL(request.url),store=this.dashboardStore(),identity=this.env.OWNER_STORE_ID,seedDigest=runtime.productionSeedDigest;
    const params=url.searchParams;
    if([...params.keys()].some(key=>!['source','date','seedDigest'].includes(key)||params.getAll(key).length!==1))return jsonResponse(400,{error:'Invalid GEO provider read parameters'});
    // Date-only links already published by FreeSerp must continue to resolve there.
    const source=params.get('source')??(params.has('date')?geoProvider:geoProviderDefinition(this.env.SITE_HEALTH_PRODUCTION_GEO_PROVIDER).source);
    geoProviderDefinition(source);
    if(!params.has('date')){
      if(params.has('seedDigest'))return jsonResponse(400,{error:'Historical seed requires an exact date'});
      return jsonResponse(200,geoProviderStatus(store,identity,seedDigest,source));
    }
    const requestedSeed=params.get('seedDigest')??seedDigest;
    if(!validDigest(requestedSeed))return jsonResponse(400,{error:'Invalid historical seed digest'});
    const batch=await readGeoProviderBatch(this.env.EVIDENCE,store,identity,requestedSeed,params.get('date'),source);
    return jsonResponse(batch?200:404,batch??{error:'GEO provider batch not found'});
  }
  indexFollowupsEnabled(runtime=this.runtime()){
    return ownerEnvironment(this.env.OWNER_STORE_ID)==='production'&&this.env.SITE_HEALTH_PRODUCTION_INDEX_FOLLOWUPS==='1'&&!!hostedCollectorSeed(this.env,runtime);
  }
  async indexCatalog(runtime){
    const digest=runtime.catalog?.digest;
    if(this.#indexCatalog?.digest!==digest){const value=(await readEvidence(this.env.EVIDENCE,runtime.catalog,'catalog')).payload;this.#indexCatalog={digest,value};}
    return this.#indexCatalog.value;
  }
  async indexFollowupExchange(seed,run,action,input){
    const runtime=this.runtime();if(!this.indexFollowupsEnabled(runtime)||runtime.productionSeedDigest!==seed||typeof run!=='string'||!/^\d{1,20}:\d{1,6}$/u.test(run))unavailable('Fixed cohort collection unavailable');
    const catalog=await this.indexCatalog(runtime);
    return this.transaction(()=>{
      if(!this.indexFollowupsEnabled()||this.runtime().productionSeedDigest!==seed)unavailable('Fixed cohort authorization changed');
      const store=this.dashboardStore(),now=Date.parse(this.now());
      if(action==='due')return dueFollowups(store,catalog,now);
      if(action==='admit-surface')return admitSurfaceRun(store,catalog,run,now);
      if(action==='reserve')return reserveFollowup(store,catalog,run,now);
      if(action==='observations')return commitFollowup(store,catalog,run,input,now);
      fail('Invalid fixed cohort operation');
    });
  }
  async registerIndexCohort(input){
    const runtime=this.runtime();if(!this.indexFollowupsEnabled(runtime))unavailable('Fixed cohort collection unavailable');
    const catalog=await this.indexCatalog(runtime),store=this.dashboardStore(),now=Date.parse(this.now());
    const baseline=(await readEvidence(this.env.EVIDENCE,runtime.dashboard,'dashboard')).payload;
    const historicalIds=new Set((baseline.outcomes?.indexCoverage??[]).flatMap(row=>(row.indexCoverage?.followups??[]).map(cohort=>cohort.id)).filter(id=>typeof id==='string'));
    if(historicalIds.has(input?.id))fail('Fixed cohort ID already belongs to historical evidence',409);
    const prepared=await prepareCohort({env:this.env,runtime,catalog,store,input,now});
    return this.transaction(()=>{if(!this.indexFollowupsEnabled()||this.runtime().productionSeedDigest!==runtime.productionSeedDigest)unavailable('Fixed cohort authorization changed');const {cohort,created}=enrollCohort(store,prepared,catalog,Date.parse(this.now()),historicalIds.size);return {...hostedCohortSummaries(store,catalog).find(row=>row.id===cohort.id),created};});
  }
  async publishHostedBrandReadings(seedDigest,revision,rows){
    const runtime=this.runtime();
    if(!this.activeWriter()||runtime.productionSeedDigest!==seedDigest||this.env.SITE_HEALTH_PRODUCTION_BRAND_COLLECTIONS!=='1'||!Number.isSafeInteger(revision)||revision<1||!Array.isArray(rows)||rows.length>1280)unavailable('Hosted brand readings unavailable');
    const catalog=(await readEvidence(this.env.EVIDENCE,runtime.catalog,'catalog')).payload;
    const ids=new Set(catalog.projects.filter(isCurrentBrandProject).map(project=>project.id)),keys=new Set();
    for(const row of rows){const key=JSON.stringify([row.projectId,row.id]);if(!ids.has(row.projectId)||row.source!=='free-ai.api-model'||!/^api-model:(?:brand|category|problem|comparison|use-case)$/u.test(row.id)||keys.has(key)||row.value!==null&&(!Number.isFinite(row.value)||row.value<0||row.value>100||!Number.isFinite(Date.parse(row.observedAt))))fail('Invalid hosted brand aggregate');keys.add(key);}
    if(JSON.stringify(rows).length>1_000_000)fail('Hosted brand aggregate exceeds its bound');
    if(!this.activeWriter()||this.runtime().productionSeedDigest!==seedDigest)unavailable('Hosted brand readings unavailable');
    return this.transaction(()=>{
      const store=this.dashboardStore(),key='cloud:brand-api-readiness',previous=store.getMetadata(key)?.value;
      if(previous?.revision>=revision||store.getMetadata('cloud:brand-api-publication-seq')?.value!==revision)return false;
      const previousRows=Array.isArray(previous)?previous:previous?.rows??[],prior=new Map(previousRows.map(row=>[JSON.stringify([row.projectId,row.id]),row]));
      const merged=rows.map(row=>{const retained=prior.get(JSON.stringify([row.projectId,row.id]));return row.value==null&&retained?.value!=null?{...row,status:'retained',gap:`${row.gap??''} Last-known ${retained.value} ${retained.unit??''} observed ${retained.observedAt??'at an unknown date'}.`.slice(0,1600)}:row.value==null&&retained?.status==='retained'?{...row,status:'retained',gap:retained.gap}:row;});
      store.setMetadata(key,{revision,rows:merged});return true;
    });
  }
  brandReadings(store,projects,seeded){
    const publication=store.getMetadata('cloud:brand-api-readiness')?.value,stored=Array.isArray(publication)?publication:publication?.rows;
    if(!Array.isArray(stored))return seeded;
    const allowed=new Set(projects.map(project=>project.id)),key=row=>JSON.stringify([row.projectId,row.source,row.id]);
    const rows=new Map(seeded.map(row=>[key(row),row]));
    for(const fresh of stored.filter(row=>allowed.has(row.projectId))){const identity=key(fresh),prior=rows.get(identity);
      if(prior?.value!=null&&fresh.value==null&&fresh.status!=='retained')rows.set(identity,{...fresh,status:'retained',gap:`${fresh.gap??''} Last-known ${prior.value} ${prior.unit??''} observed ${prior.observedAt??'at an unknown date'}.`.slice(0,1600)});
      else if(prior?.value!=null&&fresh.value!=null&&Date.parse(prior.observedAt)>Date.parse(fresh.observedAt))rows.set(identity,{...prior,status:'retained'});
      else rows.set(identity,fresh);
    }
    return [...rows.values()];
  }
  async scheduleHostedDerived(){
    if(this.#derivedPending)return this.#derivedPending;
    if(!this.activeWriter())return false;
    const runtime=this.runtime(),store=this.dashboardStore();
    const authorized=()=>this.activeWriter()&&this.runtime().productionSeedDigest===runtime.productionSeedDigest;
    const operation=async()=>{
      if(!this.env.SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST&&!this.env.SITE_HEALTH_PRODUCTION_WEEKLY_IMPORT_DIGEST)return false;
      const catalog=(await readEvidence(this.env.EVIDENCE,runtime.catalog,'catalog')).payload,now=this.now();
      if(this.env.SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST){try{await refreshCampaigns({env:this.env,runtime,catalog,store,now,authorized});}catch{console.warn('Hosted campaign evidence unavailable; previous evidence retained');}}
      if(this.env.SITE_HEALTH_PRODUCTION_WEEKLY_IMPORT_DIGEST){try{await refreshWeekly({env:this.env,runtime,store,now:this.now(),authorized,projection:async()=>{
        const response=await this.handleRoute(new Request('https://dashboard.internal/v1/readiness'),runtime,catalog.projects,catalog.collections);
        if(!response.ok)unavailable('Current readiness unavailable');return response.json();
      }});}catch{console.warn('Hosted weekly review unavailable; previous report retained');}}
      return true;
    };
    this.#derivedPending=operation().finally(()=>{this.#derivedPending=null;});return this.#derivedPending;
  }
  async scheduleHostedSpend(){
    if(!this.activeWriter()||ownerEnvironment(this.env.OWNER_STORE_ID)!=='production')return false;
    const seedDigest=this.runtime().productionSeedDigest;
    const authorized=()=>this.activeWriter()&&this.runtime().productionSeedDigest===seedDigest;
    return refreshHostedSpend({binding:this.env.ANALYTICS_SQL,store:this.dashboardStore(),seedDigest,now:this.now(),clock:()=>this.now(),authorized});
  }
  // Named owner MCP binding only. Inputs cannot select a store, a route, or
  // persistence mode. This method never runs collectors or writes checkpoints.
  async ownerMcpRead(tool,input){
    const store=this.readOnlyDashboardStore(),runtime=store?.getMetadata('cloud:runtime')?.value;
    if(ownerEnvironment(this.env.OWNER_STORE_ID)!=='production'||!productionWriterActive(this.env,runtime))unavailable('Fleet owner MCP production runtime unavailable');
    if(!input||typeof input!=='object'||Array.isArray(input)||Object.values(input).some(value=>!['string','number'].includes(typeof value)))fail('Invalid MCP read arguments');
    const url=new URL('https://mcp.sassmaker.com/fleet-owner/mcp');
    url.searchParams.set('tool',tool);
    for(const [key,value] of Object.entries(input))url.searchParams.append(key,String(value));
    const args=localMcpArgs(url),at=this.now();
    const catalog=(await readEvidence(this.env.EVIDENCE,runtime.catalog,'catalog')).payload;
    if(!Array.isArray(catalog.projects)||!Array.isArray(catalog.collections))unavailable('Fleet owner catalog unavailable');
    if(args.tool==='list_project_collections')return mcpCollectionsResult(catalog.collections,args);
    const baseline=(await readEvidence(this.env.EVIDENCE,runtime.dashboard,'dashboard')).payload;
    const payload=overlayStagingObservations(store,baseline,at,this.env.SITE_HEALTH_PRODUCTION_GEO_POLICY_DIGEST,catalog.projects,this.env.SITE_HEALTH_PRODUCTION_GEO_PROVIDER);
    if(args.tool==='list_domain_outcomes'){
      const receipt=readRefreshReceipt(store,'drank');
      return mcpDomainResult(outcomeProjection(payload,'domains',{receipt,now:at}),receipt,args,at);
    }
    const projections=store.rebuildProjections({projects:catalog.projects,persistCheckpoint:false,now:at});
    const current=projections.projects.filter(project=>['active','primary'].includes(project.lifecycle?.status));
    const selected=args.tool==='get_project_readiness'?current.filter(project=>project.id===args.projectId):current;
    const full=await this.readOnlyReadiness(store,runtime,payload,projections,selected,at);
    return mcpReadinessResult(full,args);
  }
  async readOnlyReadiness(store,runtime,payload,projections,selected,at){
    let clarityByProject=payload.clarityByProject??{};
    if(runtime.clarityPolicy){try{clarityByProject={...clarityByProject,...await httpClarityProjections(store,this.env.EVIDENCE,selected,runtime,at)};}catch{/* Retained seed remains available. */}}
    const httpEvidence=await httpReadinessObservations(store,this.env.EVIDENCE,selected,payload.readinessObservations??[],false);
    return buildReadinessProjection({...projections,projects:selected,
      uiCoverage:runtime.uiLibrary?await this.uiSourceProjection(runtime,selected,store):null,coverageProvider:hostedUiCoverage,
      generatedAt:at,observations:[...readinessObservations(selected,payload,clarityByProject),...this.brandReadings(store,selected,httpEvidence)]});
  }
  async fleetMetricSummary(catalogIds){
    const store=this.readOnlyDashboardStore(),runtime=store?.getMetadata('cloud:runtime')?.value;
    if(ownerEnvironment(this.env.OWNER_STORE_ID)!=='production'||!productionWriterActive(this.env,runtime))unavailable('Fleet production metric read unavailable');
    if(!Array.isArray(catalogIds)||catalogIds.length>60||new Set(catalogIds).size!==catalogIds.length||catalogIds.some(id=>typeof id!=='string'||!/^[a-z0-9][a-z0-9-]{0,99}$/u.test(id)))fail('Invalid active catalog IDs');
    const at=this.now(),catalog=(await readEvidence(this.env.EVIDENCE,runtime.catalog,'catalog')).payload,baseline=(await readEvidence(this.env.EVIDENCE,runtime.dashboard,'dashboard')).payload;
    const payload=overlayStagingObservations(store,baseline,at,this.env.SITE_HEALTH_PRODUCTION_GEO_POLICY_DIGEST,catalog.projects,this.env.SITE_HEALTH_PRODUCTION_GEO_PROVIDER),projections=store.rebuildProjections({projects:catalog.projects,persistCheckpoint:false,now:at});
    const selected=projections.projects.filter(project=>isCurrentBrandProject(project)&&catalogIds.includes(project.id));
    const readiness=await this.readOnlyReadiness(store,runtime,payload,projections,selected,at);
    if(!productionWriterActive(this.env,store.getMetadata('cloud:runtime')?.value))unavailable('Fleet production metric read unavailable');
    return {...projectFleetMetricSummary(readiness,catalogIds),source:'fleet-cloud'};
  }
  async fleetOperations(requested){
    const store=this.readOnlyDashboardStore(),runtime=store?.getMetadata('cloud:runtime')?.value;
    if(ownerEnvironment(this.env.OWNER_STORE_ID)!=='production'||!productionWriterActive(this.env,runtime))unavailable('Fleet production operations unavailable');
    if(!Array.isArray(requested)||requested.length>60||new Set(requested.map(row=>row?.id)).size!==requested.length||requested.some(row=>typeof row?.id!=='string'||!/^[a-z0-9][a-z0-9-]{0,99}$/u.test(row.id)||typeof row.kind!=='string'||!/^[a-z][a-z0-9-]{0,59}$/u.test(row.kind)))fail('Invalid operations catalog');
    const at=this.now(),catalog=(await readEvidence(this.env.EVIDENCE,runtime.catalog,'catalog')).payload,baseline=(await readEvidence(this.env.EVIDENCE,runtime.dashboard,'dashboard')).payload;
    const current=catalog.projects.filter(isCurrentBrandProject),requestedKinds=new Map(requested.map(row=>[row.id,row.kind]));
    if(current.length!==requested.length||current.some(row=>!requestedKinds.has(row.id)))unavailable('Fleet production catalog membership differs');
    const payload=overlayStagingObservations(store,baseline,at,this.env.SITE_HEALTH_PRODUCTION_GEO_POLICY_DIGEST,catalog.projects,this.env.SITE_HEALTH_PRODUCTION_GEO_PROVIDER),projections=store.rebuildProjections({projects:catalog.projects,persistCheckpoint:false,now:at});
    const selected=projections.projects.filter(project=>requestedKinds.has(project.id));
    const readiness=await this.readOnlyReadiness(store,runtime,payload,projections,selected,at);
    const productionCoverage=store.getMetadata('cloud:production-performance-coverage');
    const coverageObservedAt=productionCoverage?(productionCoverage.value?.oldestObservedAt??null):store.getMetadata('cloud:staging-attempt:performance')?null:undefined;
    const sources=Object.fromEntries(Object.entries(OUTCOME_SOURCES).map(([family,source])=>{
      const receipt=readRefreshReceipt(store,source==='geo'?geoProviderReceiptFamily(payload.hostedGeo?.source):source);
      const outcome=outcomeProjection(payload,family,{receipt,now:at,latestPeriod:family==='search',coverageObservedAt:family==='performance'?coverageObservedAt:undefined}).source;
      return [source,{...outcome,refreshState:outcome.refreshState??(['failed','unavailable'].includes(receipt?.state)?receipt.state:'idle')}];
    }));
    const inventoryReceipt=readRefreshReceipt(store,'sitemap-inventory');sources['sitemap-inventory']={...buildEvidenceEnvelope({family:'sitemap-inventory',rows:(payload.outcomes?.indexCoverage??[]).flatMap(row=>row.indexCoverage?.hostedInventory?[{...row.indexCoverage.hostedInventory,provenance:'public-probe'}]:[]),receipt:inventoryReceipt,now:at}),refreshState:['failed','unavailable'].includes(inventoryReceipt?.state)?inventoryReceipt.state:'idle'};
    for(const family of HTTP_FAMILIES){
      const receipt=readRefreshReceipt(store,family),source=family==='clarity'?'clarity':family==='usage'?'app-health.browser-report':'app-health.provider-revenue';
      const candidates=readiness.projects.flatMap(project=>project.evidence).filter(row=>row.source===source||(family==='usage'&&CLOUD_USAGE_SOURCES[row.projectId]===row.source));
      const rows=candidates.filter(row=>row.value!=null&&['current','stale','retained'].includes(row.measurement.state));
      const latestSuccess=Date.parse(receipt?.lastSuccessAt??''),attemptAt=Date.parse(receipt?.lastAttemptAt??''),nowMs=Date.parse(at);
      const successfulEmptyRevenue=family==='provider-revenue'&&rows.length===0&&receipt?.state==='succeeded'
        &&latestSuccess>=attemptAt&&latestSuccess<=nowMs&&nowMs-latestSuccess<=86400000
        &&candidates.length===selected.length&&new Set(candidates.map(row=>row.projectId)).size===selected.length&&candidates.some(row=>row.status==='empty')
        &&candidates.every(row=>row.value===null&&['empty','unmapped'].includes(row.status));
      sources[family]={...buildEvidenceEnvelope({family:family==='clarity'?'clarity':'usage',rows,receipt,now:at}),
        ...(successfulEmptyRevenue?{state:'unavailable',refreshState:'succeeded',noQualifiedSources:true}:
          {refreshState:['failed','unavailable'].includes(receipt?.state)?receipt.state:'idle'})};
    }
    const ui=runtime.uiLibrary?(await this.uiSourceProjection(runtime,selected,store)).hostedSource:null;
    if(ui)sources['ui-source']={state:ui.resultCount===ui.targetCount&&ui.pageAudit?(Date.parse(at)-Date.parse(ui.finishedAt)<=7*86400000?'fresh':'stale'):'failed',cadence:'weekly',observedAt:ui.finishedAt,resultCount:ui.resultCount};
    const campaign=store.getMetadata('campaign-reconciliation:portfolio')?.value??payload.campaigns;
    const campaignAttempt=store.getMetadata('cloud:campaign-attempt')?.value;
    if(campaign||campaignAttempt)sources.campaigns=campaignOperationsEvidence(campaign,campaignAttempt,at);
    const weekly=store.getMetadata('cloud:weekly-review-latest')?.value;if(weekly)sources['weekly-review']={state:Date.parse(at)-Date.parse(weekly.generatedAt)<=3_600_000?'fresh':'stale',cadence:'hourly',observedAt:weekly.generatedAt,resultCount:current.length};
    if(!productionWriterActive(this.env,store.getMetadata('cloud:runtime')?.value))unavailable('Fleet production operations unavailable');
    for(const source of Object.values(sources)){if(source.failure)source.failure={message:typeof source.failure.code==='string'&&/^[A-Z0-9_-]{1,80}$/u.test(source.failure.code)?source.failure.code:'Collector evidence unavailable'};}
    const mcpHealth=store.getMetadata(mcpHealthMetadataKey)?.value;
    const operations=buildOperationsSnapshot({catalog:{projects:current.map(project=>({id:project.id,name:project.name,lifecycle:project.lifecycle,purpose:{audience:project.audience},classification:{kind:requestedKinds.get(project.id)}}))},siteHealth:{evidence:{generatedAt:at,sources},readiness},mcpHealth:mcpHealthRows(mcpHealth?.seedDigest===runtime.productionSeedDigest?mcpHealth.receipt:null,current.map(({id})=>id),at),now:at});
    return opsProductionLabels(operations);
  }
  async handleRoute(request, runtime, projects, collections = []) {
    const url = new URL(request.url), method = request.method;
    if (method === 'GET' && url.pathname === '/health') {
      let projection = 'unavailable';
      try { await readEvidence(this.env.EVIDENCE,runtime?.dashboard,'dashboard'); projection='available'; } catch {}
      return jsonResponse(200, { ok: true, service: 'site-health-backend', database: 'available', projection, brandEvidence: 'native-v2', hosting: 'cloudflare' });
    }
    if(url.pathname==='/v1/geo-observatory')return this.geoOwnerRoute(request,runtime,projects);
    if(url.pathname==='/v1/geo-observatory/provider')return this.geoProviderOwnerRoute(request,runtime);
    if(url.pathname==='/v1/index-followups'){
      if(!productionSeedMatches(this.env,runtime))unavailable('Fixed cohort collection unavailable');
      if(method==='POST'){const result=await this.registerIndexCohort(await readJson(request,128*1024));return jsonResponse(result.created?202:200,result);}
      if(method==='GET'){const catalog=await this.indexCatalog(runtime),id=url.searchParams.get('id'),store=this.dashboardStore();if(id){const result=cohortDetails(store,id);return jsonResponse(result?200:404,result??{error:'Fixed cohort not found'});}return jsonResponse(200,{enabled:this.indexFollowupsEnabled(runtime),cohorts:hostedCohortSummaries(store,catalog)});}
      fail('Method not allowed',405);
    }
    const runMatch = url.pathname.match(/^\/v1\/metric-runs\/([^/]+)(?:\/(cancel))?$/);
    if (runMatch) {
      const id = decodeURIComponent(runMatch[1]);
      if (method === 'GET' && !runMatch[2]) { const run = this.dashboardJobs().get(id); return jsonResponse(run ? 200 : 404, run ?? { error: 'metric run not found' }); }
      if (method === 'POST' && runMatch[2]) {
        const run=this.transaction(()=>{
          const current=this.dashboardJobs().get(id);
          if(current?.state!=='running')return current;
          const cancelled=this.dashboardJobs().cancel(id);
          this.recordJobReceipts({...cancelled,state:'failed',code:'REFRESH_CANCELLED',summary:'Collection cancelled; previous evidence retained'});
          return cancelled;
        });
        await this.scheduleJobs();return jsonResponse(run?200:404,run??{error:'metric run not found'});
      }
    }
    if (method === 'POST' && url.pathname === '/v1/metric-runs') {
      const input = await readJson(request);
      if (HTTP_FAMILIES.includes(input.family)) {
        const job=await this.enqueueHttp(input,runtime,projects,request.headers.get('idempotency-key'));await this.scheduleJobs();return jsonResponse(202,job);
      }
      if (!Object.values(OUTCOME_SOURCES).includes(input.family) && !['clarity','usage'].includes(input.family)) fail('Unsupported evidence family');
      if (!['project','portfolio'].includes(input.scope ?? 'project')) fail('Invalid refresh scope');
      if ((input.scope ?? 'project') === 'project' && !projects.some(p => p.id === input.projectId)) fail('project not found', 404);
      const capability = runtime?.collectors?.[input.family];
      if (!capability?.enabled || !this.env.COLLECTOR) unavailable(capability?.reason ?? 'Cloud collector is not configured; existing evidence retained');
      const job = this.dashboardJobs().start({ family: input.family, scope: input.scope ?? 'project', projectId: input.projectId ?? '' }, request.headers.get('idempotency-key'));
      await this.scheduleJobs(); return jsonResponse(202, job);
    }
    if (method==='POST' && url.pathname==='/v1/prefill') {
      if(!this.activeWriter())unavailable('Staging and read-only collectors are disabled');
      const sources=[];
      for(const family of HTTP_FAMILIES){
        if(!runtime?.collectors?.[family]?.enabled){sources.push({family,state:'unavailable',reason:'Collector policy is not enabled'});continue;}
        try{sources.push(await this.enqueueHttp({family,scope:'portfolio'},runtime,projects));}catch{sources.push({family,state:'unavailable',reason:'Collector prerequisites unavailable'});}
      }
      const campaigns=this.env.SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST?'queued':'unavailable';
      if(campaigns==='queued')this.dashboardStore().setMetadata('cloud:campaign-request',this.now());
      await this.scheduleJobs();return jsonResponse(202,{schemaVersion:'site-health.prefill.v1',startedAt:this.now(),sources,campaigns,capabilities:'cloud-http'});
    }
    if(method==='GET'&&url.pathname==='/v1/weekly-review'){
      if(ownerEnvironment(this.env.OWNER_STORE_ID)!=='production'||!productionSeedMatches(this.env,runtime)||!this.env.SITE_HEALTH_PRODUCTION_WEEKLY_IMPORT_DIGEST)unavailable('Hosted weekly review unavailable');
      const report=await hostedWeeklyReport(this.env,runtime,this.dashboardStore(),url.searchParams.get('week'));return jsonResponse(report?200:404,report??{error:'Weekly review not found'});
    }
    if((method==='GET'&&url.pathname==='/v1/spend')||(method==='POST'&&url.pathname==='/v1/spend/refresh')){
      if(method==='POST'){
        if(!this.activeWriter()||ownerEnvironment(this.env.OWNER_STORE_ID)!=='production'||!this.env.ANALYTICS_SQL)unavailable('Hosted spend analytics unavailable');
        const input=await readJson(request,1024,{requireBody:true});
        if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).length)fail('Refresh accepts an empty JSON object');
        await this.scheduleHostedSpend();
      }
      const baseline=(await readEvidence(this.env.EVIDENCE,runtime.spend,'spend')).payload;
      return jsonResponse(200,hostedSpendSnapshot({store:this.dashboardStore(),baseline,seedDigest:runtime.productionSeedDigest,now:this.now(),bindingAvailable:typeof this.env.ANALYTICS_SQL?.query==='function'}));
    }
    const projections = this.dashboardStore().rebuildProjections({projects,persistCheckpoint:this.activeWriter()});
    const readiness = url.pathname.match(/^\/v1\/readiness\/([^/]+)$/);
    if (method === 'PUT' && readiness) return jsonResponse(200, saveReadiness(this.dashboardStore(), decodeURIComponent(readiness[1]), await readJson(request, 28*1024), this.now(), projects));
    if (method === 'POST' && url.pathname === '/v1/projections/rebuild') return jsonResponse(200, projections);
    if (method !== 'GET') return jsonResponse(404, { error: 'route not found' });
    if (url.pathname === '/v1/projects') return jsonResponse(200, projections.projects);
    if (url.pathname === '/v1/project-collections') return jsonResponse(200, collections);
    const clarity = url.pathname.match(/^\/v1\/projects\/([^/]+)\/clarity$/);
    if (clarity) { const id = decodeURIComponent(clarity[1]); if (!projects.some(p => p.id === id)) fail('project not found',404); return jsonResponse(200, await liveClarityProjection(this.dashboardStore(),this.env.EVIDENCE,id,runtime,this.now())); }
    if (url.pathname === '/v1/ui-library') {
      const ui = await this.uiSourceProjection(runtime,projects);
      return jsonResponse(200, url.searchParams.get('summary') === '1' ? { siteHealth: ui.siteHealth ? { total: ui.siteHealth.total, current: ui.siteHealth.current, stale: ui.siteHealth.stale } : null } : ui);
    }
    if (url.pathname === '/v1/capabilities') return jsonResponse(200, (await readEvidence(this.env.EVIDENCE, runtime.capabilities, 'capabilities')).payload);
    const baseline = (await readEvidence(this.env.EVIDENCE, runtime?.dashboard, 'dashboard')).payload;
    let payload = runtime.stagingSeedDigest || runtime.productionSeedDigest ? overlayStagingObservations(this.dashboardStore(), baseline, this.now(),this.env.SITE_HEALTH_PRODUCTION_GEO_POLICY_DIGEST,projects,this.env.SITE_HEALTH_PRODUCTION_GEO_PROVIDER) : baseline;
    if(runtime.productionSeedDigest&&url.pathname==='/v1/outcomes/search')payload=overlayHostedCohorts(payload,this.dashboardStore(),await this.indexCatalog(runtime),this.indexFollowupsEnabled(runtime));
    let clarityByProject=payload.clarityByProject??{};
    if(url.pathname==='/v1/readiness'&&runtime.clarityPolicy){try{clarityByProject={...clarityByProject,...await httpClarityProjections(this.dashboardStore(),this.env.EVIDENCE,projections.projects,runtime,this.now())};}catch{}}
    const httpEvidence=url.pathname==='/v1/readiness'?await httpReadinessObservations(this.dashboardStore(),this.env.EVIDENCE,projections.projects,payload.readinessObservations??[],this.activeWriter()):[];
    if (url.pathname === '/v1/readiness') return jsonResponse(200, buildReadinessProjection({ ...projections,
      uiCoverage: runtime?.uiLibrary ? await this.uiSourceProjection(runtime,projections.projects) : null,coverageProvider:hostedUiCoverage,
      generatedAt: this.now(), observations: [...readinessObservations(projections.projects, payload, clarityByProject), ...this.brandReadings(this.dashboardStore(),projections.projects,httpEvidence)] }));
    const inventoryReceipt=readRefreshReceipt(this.dashboardStore(),'sitemap-inventory');
    const inventorySource=()=>buildEvidenceEnvelope({family:'sitemap-inventory',rows:(payload.outcomes?.indexCoverage??[]).flatMap(row=>row.indexCoverage?.hostedInventory?[{...row.indexCoverage.hostedInventory,provenance:'public-probe'}]:[]),receipt:inventoryReceipt,now:this.now()});
    const productionCoverage=runtime.productionSeedDigest?this.dashboardStore().getMetadata('cloud:production-performance-coverage'):null;
    const performanceCoverageAt=productionCoverage?(productionCoverage.value?.oldestObservedAt??null):runtime.productionSeedDigest&&this.dashboardStore().getMetadata('cloud:staging-attempt:performance')?null:undefined;
    const outcome = url.pathname.match(/^\/v1\/outcomes\/(domains|search|seo-audit|geo-awareness|ai-awareness|performance)$/);
    if (outcome) {const result=outcomeProjection(payload, outcome[1], {
      receipt: readRefreshReceipt(this.dashboardStore(), outcome[1]==='geo-awareness'?geoProviderReceiptFamily(payload.hostedGeo?.source):OUTCOME_SOURCES[outcome[1]]), now: this.now(),
      latestPeriod: !!(runtime.stagingSeedDigest || runtime.productionSeedDigest) && outcome[1] === 'search',
      coverageObservedAt:outcome[1]==='performance'?performanceCoverageAt:undefined,
    });if(outcome[1]==='search')result.inventorySource=inventorySource();return jsonResponse(200,result);}
    if (url.pathname === '/v1/evidence-status') return jsonResponse(200, { schemaVersion: 'site-health.evidence-status.v1', generatedAt: this.now(),
      sources:{...Object.fromEntries(Object.entries(OUTCOME_SOURCES).map(([family,source]) => [source, outcomeProjection(payload, family, {
        receipt: readRefreshReceipt(this.dashboardStore(),source==='geo'?geoProviderReceiptFamily(payload.hostedGeo?.source):source), now: this.now(), latestPeriod: !!(runtime.stagingSeedDigest || runtime.productionSeedDigest) && family === 'search',
        coverageObservedAt:family==='performance'?performanceCoverageAt:undefined,
      }).source])),'sitemap-inventory':inventorySource()},
      campaigns: this.dashboardStore().getMetadata('campaign-reconciliation:portfolio')?.value??payload.campaigns??null, weeklyReview:this.dashboardStore().getMetadata('cloud:weekly-review-latest')?.value??null, capabilities: runtime.collectors ?? {} });
    return jsonResponse(404, { error: 'route not found' });
  }
  async enqueueHttp(input,runtime,projects,requestKey=null) {
    if(!HTTP_FAMILIES.includes(input.family)||!this.collectorPolicy(input.family,runtime)?.enabled)unavailable('HTTP collector is not enabled');
    const scope=input.scope??'project';if(!['project','portfolio'].includes(scope))fail('Invalid refresh scope');
    let targets=currentCollectorProjects(projects).filter(project=>scope==='portfolio'||project.id===input.projectId);
    if(input.family==='clarity'){
      const registry=await clarityRegistry(this.env.EVIDENCE,runtime);
      targets=targets.filter(project=>registry.get(project.id)?.wired);
      if(!targets.some(project=>this.env[`CLARITY_API_TOKEN_${project.id.toUpperCase().replace(/[^A-Z0-9]/g,'_')}`]))unavailable('Clarity token bindings unavailable');
    }else if(!this.env.APP_HEALTH_READ_TOKEN&&!cloudUsageEligible(this.env,input.family,targets,readCloudUsageAuthority(this.dashboardStore())))unavailable('App Health read token binding unavailable');
    if(!targets.length)fail('No eligible current collector targets',404);
    if(targets.length>256)fail('Collector target bound exceeded');
    return this.dashboardJobs().start({family:input.family,scope,projectId:scope==='project'?input.projectId:'',targets:targets.map(project=>project.id),catalog:runtime.catalog,clarityPolicy:runtime.clarityPolicy??null,generation:runtime.revision},requestKey,run=>{recordRefreshReceipt(this.dashboardStore(),run);if(input.family==='clarity')for(const project of targets)recordRefreshReceipt(this.dashboardStore(),{...run,scope:'project',projectId:project.id});});
  }
  async scheduleJobs() {
    const runtime=this.runtime(),now=Date.parse(this.now());
    if(!this.activeWriter()&&!this.stagingCollectorsEnabled(runtime)){await this.ctx.storage.deleteAlarm();return;}
    for(const family of HTTP_FAMILIES){
      const policy=this.collectorPolicy(family,runtime);
      if(!policy?.enabled||policy.schedule!==true){this.database.prepare('DELETE FROM _cloud_schedules WHERE family=?').run(family);continue;}
      const cadence=family==='clarity'?3*86400000:86400000;
      const receipt=readRefreshReceipt(this.dashboardStore(),family),last=Date.parse(receipt?.lastAttemptAt??'');
      const initial=receipt?.state==='succeeded'&&Number.isFinite(last)?Math.max(now,last+cadence):now;
      this.database.prepare('INSERT INTO _cloud_schedules(family,next_due,cadence) VALUES (?,?,?) ON CONFLICT(family) DO UPDATE SET cadence=excluded.cadence').run(family,initial,cadence);
    }
    const due=this.database.prepare('SELECT MIN(next_due) AS at FROM _cloud_schedules').get().at;
    const candidates=[this.dashboardJobs().nextAlarm(),due].filter(value=>value!==null);
    if(!candidates.length)await this.ctx.storage.deleteAlarm();else await this.ctx.storage.setAlarm(Math.min(...candidates));
  }
  async queueScheduled(runtime) {
    const due=this.database.prepare('SELECT * FROM _cloud_schedules WHERE next_due<=? ORDER BY family').all(Date.parse(this.now()));
    if(!due.length)return;
    let catalog;
    try{catalog=(await readEvidence(this.env.EVIDENCE,runtime.catalog,'catalog')).payload;}catch{
      for(const entry of due){recordRefreshReceipt(this.dashboardStore(),{family:entry.family,scope:'portfolio',runId:`scheduled:${entry.family}:${entry.next_due}`,state:'unavailable',startedAt:this.now(),finishedAt:this.now(),code:'SCHEDULE_REFERENCE_UNAVAILABLE',summary:'Scheduled catalog reference unavailable; previous observations retained'});this.database.prepare('UPDATE _cloud_schedules SET next_due=? WHERE family=? AND next_due=?').run(Date.parse(this.now())+entry.cadence,entry.family,entry.next_due);}
      return;
    }
    for(const entry of due){
      try {
        await this.enqueueHttp({family:entry.family,scope:'portfolio'},runtime,catalog.projects,`scheduled:${entry.family}:${entry.next_due}`);
      } catch {
        const receipt = { family: entry.family, scope: 'portfolio', runId: `scheduled:${entry.family}:${entry.next_due}`,
          state: 'unavailable', startedAt: this.now(), finishedAt: this.now(), code: 'SCHEDULE_PREREQUISITES_UNAVAILABLE',
          summary: 'Scheduled collector prerequisites unavailable; previous observations retained' };
        recordRefreshReceipt(this.dashboardStore(), receipt);
        if (entry.family === 'clarity' && this.stagingCollectorsEnabled(runtime)) {
          let registry;
          try { registry = await clarityRegistry(this.env.EVIDENCE, runtime); } catch { /* Policy unavailable. */ }
          for (const project of currentCollectorProjects(catalog.projects).filter(project => registry?.get(project.id)?.wired).slice(0, 256)) {
            recordRefreshReceipt(this.dashboardStore(), { ...receipt, scope: 'project', projectId: project.id });
          }
        }
      }
      this.database.prepare('UPDATE _cloud_schedules SET next_due=? WHERE family=? AND next_due=?').run(Date.parse(this.now())+entry.cadence,entry.family,entry.next_due);
    }
  }
  async alarm() {
    this.initializeDashboard();await this.#startup;
    const runtime=this.runtime();
    if(!this.activeWriter()&&!this.stagingCollectorsEnabled(runtime)){await this.ctx.storage.deleteAlarm();return;}
    try{await this.queueScheduled(runtime);}catch{await this.ctx.storage.setAlarm(Date.parse(this.now())+60000);return;}
    const claimed=this.dashboardJobs().claim(exhausted=>this.recordJobReceipts({...exhausted,code:'REFRESH_RETRY_EXHAUSTED'}));if(claimed?.exhausted){await this.scheduleJobs();return;}if(!claimed){await this.scheduleJobs();return;}
    await this.scheduleJobs();
    const {job,token}=claimed;
    try{
      if(!HTTP_FAMILIES.includes(job.family)||(!this.activeWriter()&&job.family!=='clarity'))unavailable('Collector executor is not qualified');
      const catalog=(await readEvidence(this.env.EVIDENCE,job.catalog,'catalog')).payload;
      const completed=job.progress?.completed??0,ids=job.targets.slice(completed,completed+(job.family==='clarity'?1:4));
      const projects=ids.map(id=>catalog.projects.find(project=>project.id===id));
      if(projects.some(project=>!project))throw new Error('Pinned collector catalog target missing');
      const registry=job.family==='clarity'?await clarityRegistry(this.env.EVIDENCE,job):null;
      const usageAuthority=job.family==='usage'?readCloudUsageAuthority(this.dashboardStore()):[];
      const tokenlessUsagePortfolio=job.scope==='portfolio'
        &&cloudUsageEligible(this.env,job.family,catalog.projects.filter(project=>job.targets.includes(project.id)),usageAuthority);
      const batch=await collectHttpBatch({family:job.family,projects,env:this.env,registry,now:()=>this.now(),tokenlessUsagePortfolio,usageAuthority});
      let finished;
      for(let attempt=0;attempt<3;attempt++){
        const publication=await prepareBatchPublication({store:this.dashboardStore(),bucket:this.env.EVIDENCE,job,batch,now:this.now()});
        const failures=job.family==='clarity'?publication.rows.filter(row=>row.error).length:publication.failures;
        const progress={completed:completed+ids.length,failed:(job.progress?.failed??0)+failures,total:job.targets.length};
        const terminal=progress.completed>=progress.total,state=terminal?(progress.failed?'failed':'succeeded'):'queued';
        const summary=`${job.family}: ${progress.completed}/${progress.total} targets checked; ${progress.failed} failed. Previous valid observations retained on failure.`;
        try{
          finished=this.dashboardJobs().publish(job.runId,token,progress,{state,summary},current=>{
            commitBatchPublication({store:this.dashboardStore(),database:this.database,job:current,publication,now:this.now()});
            this.recordJobReceipts({...job,state:terminal?state:'running',finishedAt:terminal?this.now():null,summary,resultCount:progress.completed-progress.failed});
          });break;
        }catch(error){if(error.code!=='PUBLICATION_REVISION_CONFLICT'||attempt===2)throw error;}
      }
    }catch(error){
      try{
        const state=error.statusCode===503?'unavailable':'failed',summary='HTTP collection/publication unavailable; previous qualified evidence retained';
        this.dashboardJobs().publish(job.runId,token,job.progress??{},{state,summary},current=>{
          this.recordJobReceipts({...current,state,summary,finishedAt:this.now()});
        });
      }catch{ /* Cancelled/expired leases cannot advance evidence or receipts. */ }
    }
    await this.scheduleJobs();
  }

}
export class BrandState extends StoreState {
  #brandAlarmRunning=false;
  #brandPublication=Promise.resolve();
  constructor(ctx, env) {
    super(ctx, env); this.kind='brand';
    this.store = new HostedBrandEvidenceStore({ database:this.database, transaction:this.transaction, schemaSql:brandSchema });
    this.growth = new GrowthCycleStore(this.store);
    this.brandCadence=new HostedBrandCadence({store:this.store,database:this.database,transaction:this.transaction,env:this.env,allowed:()=>this.hostedBrandAllowed(),catalog:()=>this.hostedBrandCatalog(),now:()=>this.brandNow()});
  }
  brandNow(){return Date.now();}
  async hostedBrandWriter(){return ownerEnvironment(this.env.OWNER_STORE_ID)==='production'&&await this.writerAvailable();}
  async hostedBrandAllowed(){return this.env.SITE_HEALTH_PRODUCTION_BRAND_COLLECTIONS==='1'&&await this.hostedBrandWriter();}
  async hostedBrandCatalog(){
    const runtime=await this.env.DASHBOARD.getByName(this.env.OWNER_STORE_ID).runtime();
    if(!productionWriterActive(this.env,runtime))unavailable('Hosted brand collection unavailable');
    const catalog=(await readEvidence(this.env.EVIDENCE,runtime.catalog,'catalog')).payload;
    if(!Array.isArray(catalog.projects))unavailable('Hosted brand catalog unavailable');
    return catalog.projects;
  }
  publishBrandReadings(){
    const operation=this.#brandPublication.catch(()=>{}).then(()=>this.#publishBrandReadings());
    this.#brandPublication=operation;return operation;
  }
  async #publishBrandReadings(){
    try{
      if(!await this.hostedBrandAllowed())return;
      const dashboard=this.env.DASHBOARD.getByName(this.env.OWNER_STORE_ID),runtime=await dashboard.runtime(),projects=(await this.hostedBrandCatalog()).filter(isCurrentBrandProject);
      const revision=await dashboard.reserveHostedBrandPublication(runtime.productionSeedDigest);
      const rows=apiModelObservations(projects,this.store).map(row=>{const last=this.store.lastCheck(row.projectId);return last&&['failed','partial','interrupted'].includes(last.status)&&row.value!=null&&Date.parse(row.observedAt)<Date.parse(last.startedAt)?{...row,status:'retained'}:row;});
      await dashboard.publishHostedBrandReadings(runtime.productionSeedDigest,revision,rows);
    }catch{console.warn('Hosted brand readiness publication will retry');}
  }
  async scheduleHostedBrand(){
    if(!await this.hostedBrandWriter())return false;
    this.store.recoverHostedRuns(new Date(this.brandNow()).toISOString());
    if(this.env.SITE_HEALTH_PRODUCTION_BRAND_COLLECTIONS!=='1')return false;
    if(await this.ctx.storage.getAlarm()===null)await this.ctx.storage.setAlarm(this.brandNow()+1000);
    return true;
  }
  async alarm(){
    if(this.#brandAlarmRunning)return;
    this.#brandAlarmRunning=true;
    try{
      if(!await this.hostedBrandWriter()){await this.ctx.storage.deleteAlarm();return;}
      this.store.recoverHostedRuns(new Date(this.brandNow()).toISOString());
      if(this.env.SITE_HEALTH_PRODUCTION_BRAND_COLLECTIONS!=='1'){await this.ctx.storage.deleteAlarm();return;}
      await this.ctx.storage.setAlarm(this.brandNow()+60_000);
      const next=await this.brandCadence.step(at=>this.ctx.storage.setAlarm(at));
      await this.publishBrandReadings();
      if(next===null)await this.ctx.storage.deleteAlarm();else await this.ctx.storage.setAlarm(next);
    }catch{console.warn('Hosted brand collection will retry');await this.ctx.storage.setAlarm(this.brandNow()+300_000);}
    finally{this.#brandAlarmRunning=false;}
  }
  async handleRoute(request, projects) {
    const url = new URL(request.url), method = request.method;
    const writer=await this.hostedBrandWriter();if(writer)this.store.recoverHostedRuns(new Date(this.brandNow()).toISOString());
    const enabled=writer&&this.env.SITE_HEALTH_PRODUCTION_BRAND_COLLECTIONS==='1';
    const routes = createBrandEvidenceRoutes({ store:this.store, env:this.env,
      checkReadiness: (profile,project)=>enabled&&project&&isCurrentBrandProject(project)?this.brandCadence.checkSource(profile):{ready:false,reason:'Hosted AI checks unavailable; saved evidence retained'},
      communityReadiness:(profile,project)=>Boolean(enabled&&profile&&project&&isCurrentBrandProject(project)),
      scheduleDescription: enabled?'Public community, website and available API model checks run on each saved daily or weekly production schedule.':'Hosted brand collection disabled; saved evidence retained.',
      refreshBrandEvidence: async ({projectId,scope,trigger})=>{const result=await this.brandCadence.refresh(projectId,scope,trigger);if(scope==='api')await this.publishBrandReadings();return result;},
      prepareCommunityBrief: ({projectId,url})=>this.brandCadence.brief(projectId,url),
    });
    const result=await routeResponse((response,helpers) => method === 'GET'
      ? routes.read(url,projects,response,helpers.json)
      : routes.mutate(url,method,request,projects,response,helpers),request) ?? jsonResponse(404,{error:'route not found'});
    if(enabled&&result.ok&&method!=='GET'&&/\/brand-evidence\/(?:profile|prompts(?:\/[^/]+\/remove)?|community-brief)$/u.test(url.pathname))await this.publishBrandReadings();
    return result;
  }
}
export class AppStoreState extends StoreState {
  constructor(ctx,env) {
    super(ctx,env); this.kind='app-store'; this.store = new SqlAppStoreStore({ database:this.database, transaction:this.transaction });
    this.cadence=new HostedAppStoreCadence({database:this.database,store:this.store,env,allowed:()=>this.automaticResearchAllowed(),now:()=>this.cadenceNow()});
  }
  cadenceNow(){return Date.now();}
  async automaticResearchAllowed(){return ownerEnvironment(this.env.OWNER_STORE_ID)==='production'&&await this.writerAvailable();}
  async scheduleAutomaticResearch(){
    if(!await this.automaticResearchAllowed())return false;
    if(await this.ctx.storage.getAlarm()===null)await this.ctx.storage.setAlarm(this.cadenceNow()+1000);
    return true;
  }
  #cadenceRunning=false;
  async alarm(){
    if(this.#cadenceRunning)return;
    this.#cadenceRunning=true;
    try{
      if(!await this.automaticResearchAllowed()){await this.ctx.storage.deleteAlarm();return;}
      // Install a recovery alarm before awaiting a provider or R2 operation.
      await this.ctx.storage.setAlarm(this.cadenceNow()+60_000);
      const next=await this.cadence.step();
      if(next===null)await this.ctx.storage.deleteAlarm();else await this.ctx.storage.setAlarm(next);
    }catch{console.warn('App Store automatic research will retry');await this.ctx.storage.setAlarm(this.cadenceNow()+300_000);}
    finally{this.#cadenceRunning=false;}
  }
  async handleRoute(request) {
    const routes = createAppStoreRoutes({ store:this.store, env:this.env,automaticResearchStatus:this.env.SITE_HEALTH_WRITER_ROLE==='active'&&new URL(request.url).pathname.endsWith('/status')?this.cadence.status():undefined });
    return await routeResponse((response,helpers) => routes.handle(new URL(request.url),request.method,request,response,helpers),request) ?? jsonResponse(404,{error:'route not found'});
  }
}
