import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPair,SignJWT } from 'jose';
import { validateUiSourceManifest,qualifyUiSourceBatch,mergeUiSourceFeed,reconcileUiSourceFeed,qualifyUiSourceFeed,overlayUiSource,hostedUiCoverage,uiSourceManifestFormat,uiSourceBatchFormat,uiSourceLimit,uiSourceStoredLimit } from '../cloudflare/ui-source-feed.mjs';
import { collectorAudience,verifyCollectorToken } from '../cloudflare/github-performance-exchange.mjs';
import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { repositoryMetadata,enforceDecodedSourceBudget } from '../../../scripts/run-hosted-ui-source.mjs';

const seedDigest='a'.repeat(64),catalogRevision='b'.repeat(64),collectorRevision='8b72e59c188e06f79c9e58f7057f6c149af1d1fe',sourceRevision='c'.repeat(40);
const now=new Date().toISOString(),at=new Date(Date.now()-60_000).toISOString(),earlier=new Date(Date.now()-120_000).toISOString();
const target={projectId:'fixture',repository:'synthetic-org/fixture',repositoryId:123,visibility:'public',sourcePrefix:'',excludePrefixes:[],externalSourceOmitted:true};
const catalog={catalogRevision,projects:[{id:'fixture',repositoryUrl:'https://github.com/synthetic-org/fixture',repositoryVisibility:'private',lifecycle:{status:'active'}},{id:'archived',repositoryUrl:'https://github.com/synthetic-org/archived',lifecycle:{status:'archived'}}]};
const rawManifest={format:uiSourceManifestFormat,stageId:'production-fixture',seedDigest,catalogRevision,collectorRevision,targets:[target]};
const manifest=validateUiSourceManifest(rawManifest,{identity:'production-fixture',seedDigest,catalog});
const success={projectId:'fixture',observedAt:earlier,status:'source-estimate',revision:'d'.repeat(40),scannedFiles:3,omittedFiles:1,documents:0,shared:2,eligible:3,surfaces:[{kind:'web',shared:2,eligible:3,files:2,tokenFiles:1,sharedBlocks:0}]};
const makeBatch=(rows,finishedAt=at,pageAudit=null)=>({format:uiSourceBatchFormat,stageId:manifest.stageId,seedDigest,manifestDigest:snapshotDigest(manifest),sourceRevision,finishedAt,rows,pageAudit});
const pages=[['shell','Sidebar & shell','/*'],['projects','Projects','/projects'],['project','Product detail','/projects/[slug]'],['domains','Domains','/domains'],['performance','Performance','/performance'],['search','Web SEO','/search'],['app-store','App Store SEO','/search/app-store'],['awareness','AI awareness','/ai-awareness'],['readiness','Readiness & history','/readiness']];
const file='apps/web/src/pages/projects/[slug].astro';
const pageAudit={schemaVersion:'site-health-ui-pages.v1',sourceRevision,collectorRevision,method:'reachable-control-call-sites.v2',observedAt:earlier,files:[{path:file,sha256:'e'.repeat(64),shared:1,bespoke:1,unresolved:0,controls:{shared:[{line:1,name:'Button'}],bespoke:[{line:2,name:'button'}],unresolved:[]},sharedBlocks:[]}],pages:pages.map(([id,label,route])=>({id,label,route,files:[file]})),runtimeSamples:[],limits:[]};

test('owner-qualified public visibility overrides stale seed metadata only for the exact active repository',()=>{
  assert.equal(manifest.targets.length,1);
  assert.throws(()=>validateUiSourceManifest({...rawManifest,targets:[{...target,repository:'other/fixture'}]},{identity:manifest.stageId,seedDigest,catalog}),/outside owner catalog/);
  assert.throws(()=>validateUiSourceManifest({...rawManifest,targets:[{...target,projectId:'archived',repository:'synthetic-org/archived'}]},{identity:manifest.stageId,seedDigest,catalog}),/outside owner catalog/);
  assert.throws(()=>validateUiSourceManifest({...rawManifest,targets:[{...target,sourcePrefix:'../other'}]}),/Invalid UI source target/);
  assert.throws(()=>validateUiSourceManifest({...rawManifest,targets:[{...target,repositoryId:0}]}),/Invalid UI source target/);
  assert.throws(()=>validateUiSourceManifest({...rawManifest,seedDigest:'0'.repeat(64)},{identity:manifest.stageId,seedDigest,catalog}),/identity mismatch/);
});
test('strict metrics and exact committed page evidence reject spoofed scopes; preserve genuine historic data after partial failure',()=>{
  const raw=makeBatch([success],at,pageAudit);
  const first=qualifyUiSourceBatch(raw,manifest,now,sourceRevision);
  assert.equal(first.pageAudit.total.percent,50);
  for(const changes of [{sourceRevision:'0'.repeat(40)},{rows:[{...success,shared:3}]},{rows:[{...success,status:'no-eligible-controls'}]},{rows:[{...success,surfaces:[{...success.surfaces[0],files:0,tokenFiles:0}]}]},{rows:[{...success,status:'no-eligible-controls',documents:1,scannedFiles:0,omittedFiles:0,shared:0,eligible:0,surfaces:[]}]},{rows:[]},{pageAudit:{...pageAudit,runtimeSamples:[{}]}},{pageAudit:{...pageAudit,files:[{...pageAudit.files[0],path:'apps/web/src/../../private'}]}}])assert.throws(()=>qualifyUiSourceBatch({...raw,...changes},manifest,now,sourceRevision));
  const state=mergeUiSourceFeed(null,first);
  assert.deepEqual(qualifyUiSourceFeed(state,manifest,now),state);
  const failure=qualifyUiSourceBatch(makeBatch([{projectId:'fixture',observedAt:now,status:'unavailable',reason:'public-source-unavailable'}],now,null),manifest,now,sourceRevision);
  const merged=mergeUiSourceFeed(state,failure);
  assert.equal(merged.retained[0].observedAt,earlier);
  assert.deepEqual(qualifyUiSourceFeed(merged,manifest,now),merged);
  const baseline={projects:[{id:'fixture',name:'Fixture',coverage:null},{id:'archived',name:'Archived',coverage:null}],siteHealth:null};
  const passed=overlayUiSource(baseline,state,snapshotDigest(manifest),now);
  assert.equal(hostedUiCoverage(passed,'fixture',Date.parse(now)).percent,66.7);
  assert.match(passed.projects[0].coverage.gap,/1 source files omitted.*Separate source checkout omitted/);
  const retained=overlayUiSource(baseline,merged,snapshotDigest(manifest),now);
  assert.equal(retained.projects[0].coverage.percent,66.7);assert.equal(retained.projects[0].coverage.observedAt,earlier);assert.equal(retained.projects[0].coverage.stale,true);
  assert.equal(retained.siteHealth.stale,true);assert.equal(retained.hostedSource.resultCount,0);assert.deepEqual(retained.projects[1],baseline.projects[1]);
  assert.throws(()=>mergeUiSourceFeed(merged,first),/older or conflicting/);
  const lostExchange=mergeUiSourceFeed(null,failure),recovered=reconcileUiSourceFeed(state,lostExchange);
  assert.equal(recovered.retained[0].observedAt,earlier);assert.equal(recovered.pageAudit.total.percent,50);
  assert.deepEqual(qualifyUiSourceFeed(recovered,manifest,now),recovered);
  const inconclusive=qualifyUiSourceBatch(makeBatch([{...success,status:'not-measured',observedAt:now,scannedFiles:1,omittedFiles:1,shared:0,eligible:0,surfaces:[]}],now),manifest,now,sourceRevision);
  const inconclusiveState=mergeUiSourceFeed(state,inconclusive);
  const inconclusiveView=overlayUiSource(baseline,inconclusiveState,snapshotDigest(manifest),now);
  assert.equal(inconclusiveView.hostedSource.resultCount,0);assert.equal(inconclusiveView.projects[0].coverage.percent,66.7);assert.equal(inconclusiveView.projects[0].coverage.stale,true);
  const legacy={schemaVersion:'ui-library-source-coverage.v1',observedAt:earlier,records:{fixture:{status:'source-estimate',revision:success.revision,shared:2,eligible:3,surfaces:[{kind:'web',shared:2,eligible:3,files:[{}]}]}}};
  const legacyBaseline={projects:[{id:'fixture',name:'Fixture',coverage:{status:'source-estimate',percent:99}}],coverage:legacy,siteHealth:{total:{percent:72},current:true,stale:false}};
  assert.equal(hostedUiCoverage(legacyBaseline,'fixture',Date.parse(now)).percent,66.7);
  assert.equal(overlayUiSource(legacyBaseline,lostExchange,snapshotDigest(manifest),now).projects[0].coverage.percent,66.7);
  assert.equal(overlayUiSource(legacyBaseline,lostExchange,snapshotDigest(manifest),now).siteHealth.total.percent,72);
  assert.equal(overlayUiSource(legacyBaseline,state,snapshotDigest(manifest),now).siteHealth.total.percent,50);
  const unavailableCompact={status:'not-measured',shared:0,eligible:0,surfaces:[],revision:success.revision,observedAt:at,stale:false};
  assert.equal(hostedUiCoverage({...legacyBaseline,projects:[{id:'fixture',coverage:unavailableCompact}]},'fixture',Date.parse(now)).percent,66.7);
  assert.equal(overlayUiSource({...legacyBaseline,coverage:null,projects:[{id:'fixture',coverage:unavailableCompact}]},merged,snapshotDigest(manifest),now).projects[0].coverage.percent,66.7);
  const directory=overlayUiSource({...legacyBaseline,projects:[]},null,null,now,[{id:'fixture',name:'Fixture',lifecycle:{status:'active'}}]);assert.equal(directory.projects[0].coverage.percent,66.7);
});
test('exact workflow SHA and audience restrict production source writes',async()=>{
  const {publicKey,privateKey}=await generateKeyPair('RS256'),origin='https://fixture.example',pathname='/_internal/fleet-collectors/ui-source/observations',epoch=Math.floor(Date.now()/1000);
  const claims={iss:'https://token.actions.githubusercontent.com',aud:collectorAudience(origin,'POST',pathname),sub:'repo:sass-maker/app-health:environment:fleet-production',repository:'sass-maker/app-health',repository_id:'1306418865',repository_owner:'sass-maker',repository_owner_id:'305889503',ref:'refs/heads/main',ref_type:'branch',environment:'fleet-production',event_name:'schedule',runner_environment:'github-hosted',workflow_ref:'sass-maker/app-health/.github/workflows/fleet-production-ui-source.yml@refs/heads/main',sha:sourceRevision,iat:epoch,nbf:epoch-600,exp:epoch+300,jti:'synthetic-jti'};
  const verify=async overrides=>verifyCollectorToken(await new SignJWT({...claims,...overrides}).setProtectedHeader({alg:'RS256'}).sign(privateKey),{origin,method:'POST',pathname,identity:manifest.stageId,family:'ui-source'},async()=>publicKey);
  assert.equal(await verify({}),sourceRevision);
  for(const overrides of [{sha:undefined},{sha:'invalid'},{workflow_ref:'sass-maker/app-health/.github/workflows/fleet-production-performance.yml@refs/heads/main'},{repository_id:'1'},{environment:'fleet-staging'},{aud:collectorAudience(origin,'GET',pathname)}])assert.equal(await verify(overrides),false);
});
test('public source preflight pins immutable main and rechecks identity before fetching',async()=>{
  const response={private:false,visibility:'public',id:target.repositoryId,full_name:target.repository,default_branch:'main',size:100};
  const ref={ref:'refs/heads/main',object:{type:'commit',sha:sourceRevision}};
  let identities=0;
  const request=async(url,options)=>{assert.equal(options.redirect,'error');if(url.endsWith('/git/ref/heads/main'))return Response.json(ref);assert.equal(url,'https://api.github.com/repos/synthetic-org/fixture');identities++;return Response.json(response);};
  assert.deepEqual(await repositoryMetadata(target,request,''),{sizeKiB:100,revision:sourceRevision});assert.equal(identities,2);
  for(const changes of [{private:true},{visibility:'private'},{id:999},{full_name:'other/fixture'},{default_branch:'develop'},{size:1024*1024}])await assert.rejects(repositoryMetadata(target,async()=>Response.json({...response,...changes}),''));
  identities=0;
  await assert.rejects(repositoryMetadata(target,async url=>Response.json(url.endsWith('/git/ref/heads/main')?ref:++identities===1?response:{...response,id:999}),''));
});
test('decoded source budget counts repeated paths despite shared packed blob identity',()=>{
  const oid='a'.repeat(40),entries=Array.from({length:100},(_,index)=>`100644 blob ${oid}\tsrc/${index}.tsx`).join('\0')+'\0';
  assert.throws(()=>enforceDecodedSourceBudget(entries,Array.from({length:100},()=> 'blob 1048576').join('\n'),target),/Hosted source scan unavailable/);
  assert.equal(enforceDecodedSourceBudget(entries,Array.from({length:100},()=> 'blob 1024').join('\n'),target),102400);
});

test('stored exchange admits a bounded page audit larger than half the upload budget',()=>{
  const files=Array.from({length:400},(_,index)=>({...pageAudit.files[0],path:`apps/web/src/pages/file-${index}.tsx`,shared:12,controls:{shared:Array.from({length:12},(_,line)=>({line:line+1,name:'Button'.repeat(8)})),bespoke:[{line:20,name:'button'}],unresolved:[]}}));
  const big=qualifyUiSourceBatch(makeBatch([success],at,{...pageAudit,files,pages:pageAudit.pages.map(page=>({...page,files:files.slice(0,10).map(file=>file.path)}))}),manifest,now,sourceRevision);
  const upload=Buffer.byteLength(JSON.stringify(big)),state=mergeUiSourceFeed(null,big),stored=Buffer.byteLength(JSON.stringify(state));
  assert.ok(upload<uiSourceLimit&&stored>uiSourceLimit&&stored<uiSourceStoredLimit);assert.deepEqual(qualifyUiSourceFeed(state,manifest,now),state);assert.deepEqual(reconcileUiSourceFeed(null,state),state);
});

test('older v1 feeds with inconclusive retained rows preserve qualified siblings and page audit',()=>{
  const another={...target,projectId:'another',repository:'synthetic-org/another',repositoryId:124};
  const policy=validateUiSourceManifest({...rawManifest,targets:[target,another]});
  const empty={projectId:'another',observedAt:earlier,status:'not-measured',revision:success.revision,shared:0,eligible:0,scannedFiles:1,omittedFiles:1,documents:0,surfaces:[]};
  const attempt=qualifyUiSourceBatch({...makeBatch([success,empty],at,pageAudit),manifestDigest:snapshotDigest(policy)},policy,now,sourceRevision);
  const good=mergeUiSourceFeed(null,attempt);
  const previous=qualifyUiSourceFeed({...good,retained:[...good.retained,attempt.rows[1]]},policy,now);
  assert.equal(previous.retained.length,1);assert.equal(previous.pageAudit.total.percent,50);
  const failed=qualifyUiSourceBatch({...makeBatch([target,another].map(row=>({projectId:row.projectId,status:'unavailable',reason:'public-source-unavailable',observedAt:now})),now),manifestDigest:snapshotDigest(policy)},policy,now,sourceRevision);
  const retained=mergeUiSourceFeed(previous,failed);assert.equal(retained.retained.length,1);assert.equal(retained.pageAudit.total.percent,50);
});

test('newest inconclusive compact or legacy scan keeps the intermediate hosted reading stale in both views',()=>{
  const t1=new Date(Date.parse(earlier)-60_000).toISOString(),t2=earlier,t3=at;
  const attempt=qualifyUiSourceBatch(makeBatch([{...success,observedAt:t2}],t2),manifest,now,sourceRevision),state=mergeUiSourceFeed(null,attempt);
  const surface={kind:'web',shared:1,eligible:2,files:1,tokenFiles:0,sharedBlocks:0};
  const compact={status:'source-estimate',observedAt:t1,revision:success.revision,shared:1,eligible:2,surfaces:[surface]};
  const legacy={schemaVersion:'ui-library-source-coverage.v1',observedAt:t1,records:{fixture:{...compact,surfaces:[{...surface,files:[{}]}]}}};
  const inconclusive={status:'not-measured',observedAt:t3,revision:success.revision,shared:0,eligible:0,surfaces:[]};
  for(const baseline of [{projects:[{id:'fixture',coverage:compact}],coverage:{...legacy,observedAt:t3,records:{fixture:inconclusive}}},{projects:[{id:'fixture',coverage:inconclusive}],coverage:legacy}]){
    const view=overlayUiSource(baseline,state,snapshotDigest(manifest),now);assert.equal(view.projects[0].coverage.percent,66.7);assert.equal(view.projects[0].coverage.observedAt,t2);assert.equal(view.projects[0].coverage.stale,true);const ready=hostedUiCoverage(view,'fixture',Date.parse(now));assert.equal(ready.percent,66.7);assert.equal(ready.stale,true);
  }
});
