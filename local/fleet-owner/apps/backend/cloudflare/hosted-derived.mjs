import { snapshotDigest } from '../lib/store-snapshot.mjs';
import { isCurrentPortfolioProject } from '../lib/dashboard-backend/domain-scope.mjs';
import { buildWeeklyReview, weeklyReviewWeek } from '../lib/dashboard-backend/weekly-review-core.mjs';
import { validDigest } from '../lib/hosted-owner-identity.mjs';
import { boundedBrandResponse } from './brand-http.mjs';
import { publicMediumArticle, publicSubstackNote, substackNoteTarget } from './campaign-provider-evidence.mjs';

const day=86_400_000, hour=3_600_000, reportLimit=8*1024*1024;
const utcHour=value=>Math.floor(Date.parse(value)/hour);
const campaignKey='campaign-reconciliation:portfolio',attemptKey='cloud:campaign-attempt',weeklyKey='cloud:weekly-review-latest';
const id=value=>typeof value==='string'&&/^[a-z0-9][a-z0-9_.:-]{0,127}$/u.test(value);
const date=value=>typeof value==='string'&&Number.isFinite(Date.parse(value));
const unavailable=()=>Object.assign(Error('Hosted derived evidence unavailable'),{statusCode:503});
const origins={medium:'https://medium.com',reddit:'https://www.reddit.com',substack:'https://substack.com','dev.to':'https://dev.to','dev-browser':'https://dev.to',huggingface:'https://huggingface.co','high-signal':'https://highsignal.app'};
const nonPublicPath=/(?:\/(?:edit|drafts?|settings?|issues?|moderation|queue|submit|account|profile|login|sign-?in|new)(?:\/|$)|\/pull\/\d+(?:\/|$))/iu;
const campaignIdentity=row=>JSON.stringify([row.campaignId,row.itemKey]);
const sha256=async bytes=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),byte=>byte.toString(16).padStart(2,'0')).join('');
async function readObject(bucket,key,limit){
  const object=await bucket?.get(key);
  if(!object)return null;
  if(object.size>limit){void object.body?.cancel().catch(()=>{});throw unavailable();}
  const bytes=await object.arrayBuffer();
  if(bytes.byteLength!==object.size||bytes.byteLength>limit)throw unavailable();
  return {object,bytes,document:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes))};
}
function assertIdentity(env,runtime,manifest,format){
  if(manifest?.format!==format||manifest.stageId!==env.OWNER_STORE_ID||manifest.seedDigest!==runtime.productionSeedDigest)throw unavailable();
}
export async function campaignTargets(env,runtime,catalog,now){
  const digest=env.SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST;
  if(!validDigest(digest))throw unavailable();
  const key=`collectors/${env.OWNER_STORE_ID}/${runtime.productionSeedDigest}/campaign-targets-${digest}.json`;
  const entry=await readObject(env.COLLECTOR_TARGETS,key,256*1024);
  const manifest=entry?.document;
  assertIdentity(env,runtime,manifest,'app-health.production-campaign-targets.v1');
  if(snapshotDigest(manifest)!==digest||!validDigest(manifest.catalogRevision)||manifest.catalogRevision!==catalog.catalogRevision||!Array.isArray(manifest.targets)||!manifest.targets.length||manifest.targets.length>60)throw unavailable();
  const projects=new Map(catalog.projects.filter(isCurrentPortfolioProject).map(project=>[project.id,project]));
  const seen=new Set();
  return manifest.targets.map(row=>{
    const url=new URL(row.resultUrl),project=projects.get(row.projectId),identity=campaignIdentity(row),decodedPath=decodeURIComponent(url.pathname);
    if(!id(row.campaignId)||!id(row.itemKey)||!project||row.targetRoot!==project.domains?.[0]||typeof row.targetRoot!=='string'||typeof row.provider!=='string'||!Object.hasOwn(origins,row.provider)||url.origin!==origins[row.provider]
      ||url.username||url.password||url.search||url.hash||url.pathname==='/'||nonPublicPath.test(decodedPath)||/%(?:00|2e|2f|5c|25)/iu.test(url.pathname)||url.href!==row.resultUrl||url.href.length>2000
      ||row.provider==='substack'&&!/\/(?:note|p)\//iu.test(decodedPath)||!['queued','confirmed','published'].includes(row.originalOutcome)||!date(row.recordedAt)||Date.parse(row.recordedAt)>Date.parse(now)
      ||row.dueAt!==null&&(!date(row.dueAt)||Date.parse(row.dueAt)>Date.parse(now))||!date(row.approvalDecidedAt)||Date.parse(row.approvalDecidedAt)>Date.parse(row.recordedAt)
      ||!validDigest(row.manifestHash)||!validDigest(row.receiptDigest)||typeof row.itemIdentity!=='string'||!row.itemIdentity||row.itemIdentity.length>128||seen.has(identity))throw unavailable();
    seen.add(identity);
    return Object.fromEntries(['campaignId','itemKey','projectId','targetRoot','provider','originalOutcome','resultUrl','recordedAt','dueAt','manifestHash','itemIdentity','approvalDecidedAt','receiptDigest'].map(key=>[key,row[key]]));
  });
}
function safeLink(value,base){if(typeof value!=='string'||!value.trim())return null;try{const url=new URL(value,base);return url.protocol==='https:'&&!url.username&&!url.password&&!url.port?url:null;}catch{return null;}}
async function publicHuggingFaceCollection(candidate,now,fetchImpl,htmlHttpStatus){
  if(candidate.provider!=='huggingface')return null;
  const path=new URL(candidate.resultUrl).pathname;
  const collection=path.match(/^\/collections\/([a-zA-Z0-9_-]{1,96})\/([a-zA-Z0-9_-]{1,180})$/u);
  if(!collection)return null;
  try{
    const slug=collection.slice(1).join('/'),signal=AbortSignal.timeout(6000),metadataUrl=`https://huggingface.co/api/collections/${slug}`;
    const response=await fetchImpl(metadataUrl,{redirect:'manual',signal,headers:{accept:'application/json','user-agent':'AppHealth/1.0 public campaign metadata'}});
    if(response.status!==200||response.redirected||response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json'){
      void response.body?.cancel().catch(()=>{});return null;
    }
    const body=await boundedBrandResponse(response,256_000,signal);
    const metadata=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body));
    if(metadata?.slug!==slug||metadata.private!==false||!Array.isArray(metadata.items))return null;
    return {...candidate,state:'externally-verified',checkedAt:now,firstVerifiedAt:now,httpStatus:htmlHttpStatus,
      provenance:'provider-metadata',metadataSource:'huggingface-collection-api',metadataUrl,metadataHttpStatus:response.status};
  }catch{return null;}
}
async function probe(candidate,now,fetchImpl,rssCache){
  if(candidate.provider==='reddit')return {...candidate,state:'unavailable',checkedAt:now,failure:'REDDIT_OAUTH_REQUIRED'};
  try{
    const signal=AbortSignal.timeout(6000),response=await fetchImpl(candidate.resultUrl,{redirect:'manual',signal,headers:{accept:'text/html','user-agent':'AppHealth/1.0 public campaign evidence'}});
    if(response.status!==200||response.redirected||response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='text/html'){
      void response.body?.cancel().catch(()=>{});
      // The exact collection API can qualify the original public collection without following HTML redirects.
      if([301,302,303,307,308,401,403,429].includes(response.status)&&!response.redirected){
        const metadata=await publicHuggingFaceCollection(candidate,now,fetchImpl,response.status);
        if(metadata)return metadata;
        if([403,429].includes(response.status)){
          const providerEvidence=await publicMediumArticle(candidate,now,fetchImpl,response.status,rssCache);
          if(providerEvidence)return providerEvidence;
        }
      }
      return {...candidate,state:[401,403,429].includes(response.status)||response.status>=500?'unavailable':'not-verified',checkedAt:now,httpStatus:response.status};
    }
    const body=await boundedBrandResponse(response,256_000,signal);
    const document=new TextDecoder('utf-8',{fatal:true}).decode(body);
    if(!document.trim())throw unavailable();
    let canonical=null,followState='not-observed',indexable=!/\b(?:noindex|none)\b/iu.test(response.headers.get('x-robots-tag')??'');
    const rewritten=new HTMLRewriter().on('link',{element(element){
      if(!canonical&&element.getAttribute('rel')?.toLowerCase().split(/\s+/u).includes('canonical')){const url=safeLink(element.getAttribute('href'),candidate.resultUrl);if(url&&!url.search&&!url.hash&&url.href.length<=2000)canonical=url.href;}
    }}).on('meta',{element(element){if(['robots','googlebot'].includes(element.getAttribute('name')?.toLowerCase())&&/\b(?:noindex|none)\b/iu.test(element.getAttribute('content')??''))indexable=false;}})
      .on('a[href]',{element(element){const url=safeLink(element.getAttribute('href'),candidate.resultUrl);if(url&&(url.hostname===candidate.targetRoot||url.hostname.endsWith('.'+candidate.targetRoot))){const rel=element.getAttribute('rel')?.toLowerCase().split(/\s+/u)??[];if(!rel.some(value=>['nofollow','ugc','sponsored'].includes(value)))followState='follow';else if(followState!=='follow')followState='nofollow';}}});
    await rewritten.transform(new Response(body,{headers:{'content-type':'text/html; charset=utf-8'}})).arrayBuffer();
    return {...candidate,state:'externally-verified',checkedAt:now,firstVerifiedAt:now,httpStatus:200,finalUrl:candidate.resultUrl,canonical,indexable,followState};
  }catch{return {...candidate,state:'unavailable',checkedAt:now,failure:'PROBE_FAILED'};}
}
const verifiedReceiptFields=['checkedAt','firstVerifiedAt','httpStatus','finalUrl','canonical','indexable','followState','provenance','metadataSource','metadataUrl','metadataHttpStatus','metadataId','publishedAt'];
const htmlReceiptFields=['checkedAt','firstVerifiedAt','httpStatus','finalUrl','canonical','indexable','followState'];
const receiptFields=(row,fields)=>Object.fromEntries(fields.filter(key=>row[key]!==undefined).map(key=>[key,row[key]]));
function matchingPrior(prior,row){
  return prior?.resultUrl===row.resultUrl&&prior.projectId===row.projectId&&(!prior.receiptDigest||prior.receiptDigest===row.receiptDigest);
}
function retainCampaignHistory(row,prior){
  const verified=prior.state==='externally-verified'?prior:prior.lastVerified;
  if(verified){
    if(row.state==='externally-verified')row.firstVerifiedAt=verified.firstVerifiedAt??verified.checkedAt;
    else row.lastVerified=receiptFields(verified,verifiedReceiptFields);
  }
  if(!substackNoteTarget(row))return;
  const html=[prior.lastHtmlVerified,verified].find(proof=>proof?.httpStatus===200&&proof.finalUrl===row.resultUrl&&!proof.provenance&&date(proof.checkedAt));
  if(html)row.lastHtmlVerified=receiptFields(html,htmlReceiptFields);
}
function noteBudgetUntil(row){
  if(!row)return 0;
  return Math.max(date(row.checkedAt)?Date.parse(row.checkedAt)+day:0,date(row.providerDeferredUntil)?Date.parse(row.providerDeferredUntil):0);
}
function previousNoteBudgets(rows){
  const budgets=new Map();
  for(const row of rows){
    const note=substackNoteTarget(row);
    if(note)budgets.set(note.metadataUrl,Math.max(budgets.get(note.metadataUrl)??0,noteBudgetUntil(row)));
  }
  return budgets;
}
async function campaignProbe(candidate,prior,{now,at,fetchImpl,rssCache,noteCache,noteBudgets,uncertainUntil}){
  const note=substackNoteTarget(candidate);
  if(!note){
    if(candidate.provider==='substack'&&/^(?:\/@[^/]+)?\/note\//iu.test(decodeURIComponent(new URL(candidate.resultUrl).pathname)))
      return {...candidate,state:'unavailable',checkedAt:null,failure:'SUBSTACK_NOTE_TARGET_UNSUPPORTED'};
    return probe(candidate,now,fetchImpl,rssCache);
  }
  // Reuse a completed recent receipt verbatim, including its original timestamp.
  if(prior&&Object.entries(candidate).every(([key,value])=>prior[key]===value)&&noteBudgetUntil(prior)>at)return prior;
  const deferredUntil=Math.max(noteBudgets.get(note.metadataUrl)??0,uncertainUntil);
  if(deferredUntil>at)return {...candidate,state:'unavailable',checkedAt:null,metadataSource:'substack-note-embed',metadataUrl:note.metadataUrl,
    metadataHttpStatus:null,failure:'PROVIDER_RECHECK_DEFERRED',providerDeferredUntil:new Date(deferredUntil).toISOString()};
  return {...candidate,...await publicSubstackNote(candidate,note,now,fetchImpl,noteCache)};
}
export async function refreshCampaigns({env,runtime,catalog,store,now,fetchImpl=fetch,authorized=()=>true}){
  const digest=env.SITE_HEALTH_PRODUCTION_CAMPAIGN_TARGETS_DIGEST,previous=store.getMetadata(campaignKey)?.value;
  const last=store.getMetadata(attemptKey)?.value,at=Date.parse(now),same=last?.digest===digest;
  const requested=store.getMetadata('cloud:campaign-request')?.value;
  if(same&&at-Date.parse(last.lastAttemptAt)<15*60_000)return false;
  const forced=same&&date(requested)&&Date.parse(requested)>Date.parse(last.lastAttemptAt)&&at-Date.parse(last.lastAttemptAt)>=15*60_000;
  // An explicit full prefill must not be consumed by an interrupted Note-only pass.
  const retry=same&&last.state==='running'&&last.attempts<2&&at-Date.parse(last.lastAttemptAt)>=15*60_000&&!(forced&&last.noteOnly===true);
  const previousItems=previous?.items??[],priorByKey=new Map(previousItems.map(row=>[campaignIdentity(row),row])),items=[];
  const noteBudgets=previousNoteBudgets(previousItems);
  const dailyDue=!same||!date(last.cycleStartedAt)||at-Date.parse(last.cycleStartedAt)>=day;
  let noteOnly=retry&&last.noteOnly===true;
  if(!dailyDue&&!retry&&!forced){
    if(last.state!=='completed'||![...noteBudgets.values()].some(until=>until<=at))return false;
    noteOnly=true;
  }
  const targets=await campaignTargets(env,runtime,catalog,now);
  if(!authorized())return false;
  // Same-manifest Note-only work can reuse the complete other-provider receipts.
  // A missing prior row requires the existing full reconciliation path.
  if(noteOnly&&targets.some(row=>!substackNoteTarget(row)&&!matchingPrior(priorByKey.get(campaignIdentity(row)),row)))noteOnly=false;
  const attempt={digest,cycleStartedAt:retry||noteOnly?last.cycleStartedAt:now,lastAttemptAt:now,attempts:retry?last.attempts+1:1,state:'running',...(noteOnly?{noteOnly:true}:{})};
  store.setMetadata(attemptKey,attempt,{now});
  // An interrupted cycle may have reached any Note, and a changed manifest
  // may have removed then restored a recent Note receipt. Wait a full day
  // for uncertain identity attempts, without additional state writes.
  const uncertainUntil=last&&(!same||last.state==='running')&&date(last.lastAttemptAt)?Date.parse(last.lastAttemptAt)+day:0;
  const probeContext={now,at,fetchImpl,rssCache:new Map(),noteCache:new Map(),noteBudgets,uncertainUntil};
  for(let index=0;index<targets.length;index+=4){
    if(!authorized())return false;
    const batch=await Promise.all(targets.slice(index,index+4).map(row=>{
      const prior=priorByKey.get(campaignIdentity(row));
      return noteOnly&&!substackNoteTarget(row)?prior:campaignProbe(row,prior,probeContext);
    }));
    for(const row of batch){
      const prior=priorByKey.get(campaignIdentity(row));
      if(row!==prior&&matchingPrior(prior,row))retainCampaignHistory(row,prior);
      items.push(row);
    }
  }
  if(!authorized())return false;
  const counts={candidates:items.length,verified:items.filter(row=>row.state==='externally-verified').length,unavailable:items.filter(row=>row.state==='unavailable').length,notVerified:items.filter(row=>row.state==='not-verified').length};
  const value={schemaVersion:'site-health.campaign-reconciliation.v1',state:counts.unavailable?'partial':'succeeded',lastAttemptAt:now,lastSuccessAt:counts.unavailable?previous?.lastSuccessAt??null:now,counts,items};
  store.setMetadata(campaignKey,value,{now});store.setMetadata(attemptKey,{...attempt,state:'completed'},{now});return true;
}
export function campaignOperationsEvidence(campaign,attempt,now){
  if(!campaign&&!attempt)return null;
  const counts=campaign?.counts;
  const legacySuccess=campaign?.state==='succeeded'&&!date(campaign.lastAttemptAt)&&date(campaign.lastSuccessAt);
  const completedAt=date(campaign?.lastAttemptAt)?campaign.lastAttemptAt:legacySuccess?campaign.lastSuccessAt:null;
  const receiptTimes=(campaign?.items??[]).filter(row=>date(row.checkedAt)).map(row=>row.checkedAt);
  const observedAt=receiptTimes.length?receiptTimes.reduce((oldest,current)=>Date.parse(current)<Date.parse(oldest)?current:oldest):completedAt;
  const observed=Date.parse(observedAt??''),completed=Date.parse(completedAt??''),at=Date.parse(now);
  const fresh=Number.isFinite(observed)&&observed<=at+300000&&at-observed<=day;
  const base={cadence:'daily',observedAt,resultCount:Number.isSafeInteger(counts?.verified)&&counts.verified>=0?counts.verified:null};
  const valid=counts&&['candidates','verified','unavailable','notVerified'].every(key=>Number.isSafeInteger(counts[key])&&counts[key]>=0)
    &&counts.candidates===counts.verified+counts.unavailable+counts.notVerified&&counts.candidates<=60;
  const newerAttempt=attempt?.state==='running'&&date(attempt.lastAttemptAt)&&Date.parse(attempt.lastAttemptAt)<=at+300000&&(!Number.isFinite(completed)||Date.parse(attempt.lastAttemptAt)>completed);
  if(newerAttempt){
    const running=at-Date.parse(attempt.lastAttemptAt)<15*60_000;
    const hasPriorCoverage=valid&&counts.verified+counts.notVerified>0;
    return {...base,state:hasPriorCoverage?(fresh?'fresh':'stale'):'unavailable',refreshState:running?'running':'failed',
      ...(valid?{campaignCounts:counts}:{}),...(running?{}:{failure:{code:'CAMPAIGN_REFRESH_ABANDONED'}})};
  }
  if(legacySuccess&&!valid&&!fresh&&observed<=at)return {...base,state:'stale',refreshState:'idle'};
  if(!valid||!['partial','succeeded'].includes(campaign?.state)||counts.verified+counts.notVerified===0)
    return {...base,state:'unavailable',refreshState:'unavailable',...(valid?{campaignCounts:counts}:{})};
  const partial=counts.unavailable>0||counts.notVerified>0;
  return {...base,state:fresh?'fresh':'stale',refreshState:partial?'partial':'idle',campaignCounts:counts};
}
const weeklyPublishedKey=week=>`cloud:weekly-review-published:${week}`;
function weeklyPrefix(env,runtime){return `weekly-reviews/${env.OWNER_STORE_ID}/${runtime.productionSeedDigest}`;}
function weekDate(value){return typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/u.test(value)&&date(value)&&weeklyReviewWeek(value)===value;}
function qualifyReport(report,week){
  if(report?.schemaVersion!==1||report.week!==week||!date(report.generatedAt)||weeklyReviewWeek(report.generatedAt)!==week||!Array.isArray(report.projects)||report.projects.length>256||report.baseline!==null&&(!Array.isArray(report.baseline)||report.baseline.length>256)||!report.counts||report.projects.some(row=>!id(row.id)||!row.scores||!Array.isArray(row.evidence)))throw unavailable();
  return report;
}
async function weeklyImport(env,runtime){
  const digest=env.SITE_HEALTH_PRODUCTION_WEEKLY_IMPORT_DIGEST;
  if(!validDigest(digest))throw unavailable();
  const prefix=weeklyPrefix(env,runtime),entry=await readObject(env.EVIDENCE,`${prefix}/import-manifest-${digest}.json`,64*1024),manifest=entry?.document;
  assertIdentity(env,runtime,manifest,'app-health.production-weekly-import.v1');
  if(snapshotDigest(manifest)!==digest||!Array.isArray(manifest.reports)||!manifest.reports.length||manifest.reports.length>104)throw unavailable();
  const seen=new Set();
  for(const row of manifest.reports){if(!weekDate(row.week)||!validDigest(row.sha256)||!date(row.generatedAt)||weeklyReviewWeek(row.generatedAt)!==row.week||!Number.isSafeInteger(row.bytes)||row.bytes<1||row.bytes>reportLimit||row.key!==`${prefix}/imported/${row.week}-${row.sha256}.json`||seen.has(row.week))throw unavailable();seen.add(row.week);}
  const latest=manifest.reports.reduce((left,right)=>left.week>right.week?left:right);
  if(latest.week!==manifest.latestWeek||latest.sha256!==manifest.latestSha256)throw unavailable();return manifest;
}
async function readImported(env,row){const entry=await readObject(env.EVIDENCE,row.key,reportLimit);if(!entry||entry.bytes.byteLength!==row.bytes||await sha256(entry.bytes)!==row.sha256||entry.document.generatedAt!==row.generatedAt)throw unavailable();return qualifyReport(entry.document,row.week);}
async function readCurrent(env,runtime,week){
  const key=`${weeklyPrefix(env,runtime)}/current/${week}.json`,entry=await readObject(env.EVIDENCE,key,reportLimit);
  if(!entry)return null;
  if(await sha256(entry.bytes)!==entry.object.customMetadata?.sha256)throw unavailable();
  return {...entry,key,document:qualifyReport(entry.document,week)};
}
export async function hostedWeeklyReport(env,runtime,store,week=null){
  if(week!==null&&!weekDate(week))throw Object.assign(Error('Invalid weekly report date'),{statusCode:400});
  const latest=store.getMetadata(weeklyKey)?.value;
  if(week||latest?.week){const selected=week??latest.week,entry=await readCurrent(env,runtime,selected);if(entry)return entry.document;if(latest?.week===selected||store.getMetadata(weeklyPublishedKey(selected)))throw unavailable();}
  const manifest=await weeklyImport(env,runtime),row=manifest.reports.find(row=>row.week===(week??manifest.latestWeek));
  return row?readImported(env,row):null;
}
export async function refreshWeekly({env,runtime,store,now,projection,authorized=()=>true}){
  const week=weeklyReviewWeek(now),previousMeta=store.getMetadata(weeklyKey)?.value;
  const protectPrior=()=>{if(previousMeta?.week&&previousMeta.week!==week&&!store.getMetadata(weeklyPublishedKey(previousMeta.week)))store.setMetadata(weeklyPublishedKey(previousMeta.week),{generatedAt:previousMeta.generatedAt},{now});};
  // Admit one report per UTC hour despite scheduled-run timing jitter.
  if(previousMeta?.week===week&&utcHour(previousMeta.generatedAt)>=utcHour(now))return false;
  const current=await readCurrent(env,runtime,week);
  if(!current&&(previousMeta?.week===week||store.getMetadata(weeklyPublishedKey(week))))throw unavailable();
  if(current&&Date.parse(current.document.generatedAt)>Date.parse(now))throw unavailable();
  if(current&&utcHour(current.document.generatedAt)===utcHour(now)){if(authorized()){protectPrior();store.setMetadata(weeklyPublishedKey(week),{generatedAt:current.document.generatedAt},{now});store.setMetadata(weeklyKey,{week,generatedAt:current.document.generatedAt},{now});}return false;}
  const priorWeek=weeklyReviewWeek(Date.parse(week)-day);
  const prior=current?null:await readCurrent(env,runtime,priorWeek);
  if(!current&&!prior&&store.getMetadata(weeklyPublishedKey(priorWeek)))throw unavailable();
  const previous=current?.document??prior?.document??await hostedWeeklyReport(env,runtime,store);
  if(previous?.week>week)throw unavailable();
  const report=qualifyReport(buildWeeklyReview({projection:await projection(),previous,now}),week),body=new TextEncoder().encode(JSON.stringify(report));
  if(body.byteLength>reportLimit||!authorized())throw unavailable();
  protectPrior();
  if(prior&&!store.getMetadata(weeklyPublishedKey(priorWeek)))store.setMetadata(weeklyPublishedKey(priorWeek),{generatedAt:prior.document.generatedAt},{now});
  const key=`${weeklyPrefix(env,runtime)}/current/${week}.json`,digest=await sha256(body);
  if(!authorized())throw unavailable();
  const written=await env.EVIDENCE.put(key,body,{onlyIf:current?{etagMatches:current.object.etag}:{etagDoesNotMatch:'*'},customMetadata:{sha256:digest},httpMetadata:{contentType:'application/json'}});
  if(!written)throw unavailable();
  const verified=await readCurrent(env,runtime,week);
  if(verified?.object.customMetadata?.sha256!==digest||!authorized())throw unavailable();
  store.setMetadata(weeklyPublishedKey(week),{generatedAt:now},{now});store.setMetadata(weeklyKey,{week,generatedAt:now},{now});return true;
}
