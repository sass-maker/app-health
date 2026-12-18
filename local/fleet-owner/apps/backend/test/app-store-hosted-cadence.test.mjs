import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { generateKeyPair,exportJWK,SignJWT } from 'jose';
import { AUTOMATIC_CELL_LIMIT } from '../cloudflare/app-store-cadence.mjs';
import { commitWorkspace } from '../../web/src/features/app-store/persistence.ts';
import { WorkspaceStore } from '../../web/src/features/app-store/storage.ts';
import { validateWorkspace, appleSearchUrl, backupBytes, BACKUP_LIMIT } from '../../web/src/features/app-store/domain.ts';

const packageRoot=fileURLToPath(new URL('../../../',import.meta.url));
const ownerStoreId='production-app-store-fixture',origin='https://fixture.example',issuer='https://fixture.cloudflareaccess.com';
const seedDigest='1'.repeat(64),activationDigest='2'.repeat(64),date=now=>new Date(now).toISOString();
const app={id:'123',name:'Synthetic Notes',developer:'Fixture',url:'https://apps.apple.com/us/app/id123',description:'Private draft basis',genre:'Productivity',rating:0,ratings:0,price:'Free',version:'1'};

async function harness(){
  const root=await mkdtemp(join(tmpdir(),'app-store-hosted-cadence-'));
  const bundle=join(root,'worker.mjs');
  await build({absWorkingDir:packageRoot,entryPoints:['apps/backend/test/fixtures/cloudflare/worker.mjs'],bundle:true,format:'esm',platform:'neutral',target:'es2024',outfile:bundle,external:['cloudflare:workers','node:*'],loader:{'.sql':'text'},conditions:['workerd','worker','browser']});
  const keys=await generateKeyPair('RS256'),jwk=await exportJWK(keys.publicKey);jwk.kid='fixture';
  const auth=await new SignJWT({email:'owner@fixture.example'}).setProtectedHeader({alg:'RS256',kid:'fixture'}).setSubject('owner').setIssuer(issuer).setAudience('fixture').setIssuedAt().setExpirationTime('10m').sign(keys.privateKey);
  const requests=[];let upstreamFailure=false,hold=null;
  const options={modules:true,modulesRoot:root,scriptPath:bundle,compatibilityDate:'2026-07-30',compatibilityFlags:['nodejs_compat'],
    durableObjects:{DASHBOARD:{className:'DashboardState',useSQLite:true},BRAND:{className:'BrandState',useSQLite:true},APP_STORE:{className:'AppStoreState',useSQLite:true}},durableObjectsPersist:join(root,'objects'),r2Buckets:['EVIDENCE'],r2Persist:join(root,'r2'),
    bindings:{OWNER_STORE_ID:ownerStoreId,SITE_HEALTH_PUBLIC_ORIGIN:origin,SITE_HEALTH_WRITER_ROLE:'active',SITE_HEALTH_PRODUCTION_SEED_DIGEST:seedDigest,SITE_HEALTH_PRODUCTION_ACTIVATION_DIGEST:activationDigest,ACCESS_TEAM_DOMAIN:issuer,ACCESS_AUD:'fixture',ACCESS_OWNER_EMAIL:'owner@fixture.example'},
    serviceBindings:{ASSETS:async()=>new Response('Not found',{status:404})},outboundService:async request=>{
      if(request.url===issuer+'/cdn-cgi/access/certs')return Response.json({keys:[jwk]});
      const url=new URL(request.url);assert.equal(url.origin,'https://itunes.apple.com');assert.equal(url.pathname,'/search');requests.push(url.searchParams.get('term'));
      if(hold){const paused=hold;paused.started();await paused.release;hold=null;}
      if(upstreamFailure)return Response.json({error:'synthetic unavailable'},typeof upstreamFailure==='object'?upstreamFailure:{status:503});
      return Response.json({resultCount:1,results:[{wrapperType:'software',kind:'software',trackId:123,trackName:'Synthetic Notes',artistName:'Fixture',trackViewUrl:app.url,description:'Public metadata',userRatingCount:0,averageUserRating:0}]});
    }};
  let mf=new Miniflare(options),clock=Date.now()+60000;
  const rpc=async(binding,method,...args)=>{const result=await mf.dispatchFetch('http://localhost/__test',{method:'POST',body:JSON.stringify({binding,name:ownerStoreId,method,args})});const body=await result.json();assert.ok(result.ok,body.error);return body.result;};
  await rpc('DASHBOARD','test','metadata',{key:'cloud:runtime',value:{ownerStoreId,productionSeedDigest:seedDigest,productionActivationDigest:activationDigest,productionActivationRevision:2,revision:2,collectors:{},externalCollectors:false}});
  const clockAt=async value=>{clock=value;await rpc('APP_STORE','setCadenceClock',value);};await clockAt(clock);
  const request=(path,init={})=>mf.dispatchFetch(origin+path,{...init,headers:{'cf-access-jwt-assertion':auth,...init.headers}});
  const read=async()=>{const response=await request('/v1/owner-workspaces/app-store');assert.equal(response.status,200);const {revision,raw}=await response.json();return {revision,data:raw?JSON.parse(raw):null};};
  const write=async(data,expectedRevision)=>{const response=await request('/v1/owner-workspaces/app-store',{method:'PUT',headers:{origin,'content-type':'application/json'},body:JSON.stringify({raw:JSON.stringify(data),expectedRevision})});assert.equal(response.status,200);return response.json();};
  return {rpc,read,write,requests,request,clockAt,get clock(){return clock;},fail(value){upstreamFailure=value;},schedule:async()=>{const result=await mf.dispatchFetch('http://localhost/__test-scheduled');assert.equal(result.status,204);},pause:()=>{let started,release;const waiting=new Promise(resolve=>{started=resolve;});hold={started,release:new Promise(resolve=>{release=resolve;})};return {waiting,release};},restart:async role=>{await mf.dispose();mf=new Miniflare({...options,bindings:{...options.bindings,...(role?{SITE_HEALTH_WRITER_ROLE:role}:{})}});await clockAt(clock);},close:()=>mf.dispose()};
}

function project(id,clock,enabled=false){return {id,name:id,app,platform:'ios',countries:['us'],keywords:['notes','writing'],limit:20,cadenceHours:24,autoRefresh:false,hostedAutoRefresh:enabled,createdAt:date(clock-86400000),updatedAt:date(clock-86400000)};}
const workspace=(clock,enabled=false)=>validateWorkspace({version:1,projects:[project('enabled',clock,enabled),project('disabled',clock,false)],observations:[],attempts:[],drafts:[]});

test('hosted App Store cadence respects opt-in, shared cache, durable resume, manual changes and standby',async()=>{
  const f=await harness();
  try{
    await f.write(workspace(f.clock),0);
    await f.schedule();assert.ok(await f.rpc('APP_STORE','cadenceAlarm')>=f.clock);
    await f.rpc('APP_STORE','runCadenceAlarm');assert.equal(await f.rpc('APP_STORE','cadenceAlarm'),null);assert.equal(f.requests.length,0);
    const manual=await f.request('/v1/seo/app-store/search?term=notes&country=us&platform=ios&limit=20',{method:'POST',headers:{origin,'content-type':'application/json'},body:'{}'});
    assert.equal(manual.status,200);const manualCapture=await manual.json();assert.deepEqual(f.requests,['notes']);
    await f.write(workspace(f.clock,true),1);
    await f.rpc('APP_STORE','runCadenceAlarm');assert.ok(await f.rpc('APP_STORE','cadenceAlarm')>=f.clock+1000);
    const claimed=await f.read();assert.equal(claimed.revision,3);assert.equal(claimed.data.projects[0].lastRunAt,date(f.clock));
    const job=(await f.rpc('APP_STORE','cadenceState')).job;
    await f.rpc('APP_STORE','runCadenceStep');
    const first=await f.read();assert.equal(first.data.attempts.length,1);assert.equal(first.data.attempts[0].cache,'hit');assert.equal(first.data.attempts[0].observationId,manualCapture.observation.id);assert.deepEqual(f.requests,['notes']);
    // Simulate an interruption after the conditional R2 write, before checkpoint advance.
    const checkpoint=await f.rpc('APP_STORE','cadenceState');checkpoint.job={...job,pending:{attempt:first.data.attempts[0],observation:first.data.observations[0]}};
    await f.rpc('APP_STORE','restoreCadenceState',checkpoint);
    await f.restart();await f.clockAt(f.clock+4000);
    await f.rpc('APP_STORE','runCadenceStep');assert.equal((await f.read()).revision,first.revision);assert.deepEqual(f.requests,['notes']);
    // Owner's unrelated edit during the provider request is preserved at publication.
    const paused=f.pause(),processing=f.rpc('APP_STORE','runCadenceStep');await paused.waiting;
    const edited=await f.read();edited.data.projects[1].name='Owner updated name';await f.write(edited.data,edited.revision);
    paused.release();await processing;
    const completed=await f.read();assert.deepEqual(f.requests,['notes','writing']);assert.equal(completed.data.attempts.length,2);assert.equal(completed.data.projects[1].name,'Owner updated name');assert.equal((await f.rpc('APP_STORE','cadenceState')).job,null);
    assert.equal(await f.rpc('APP_STORE','runCadenceStep'),null);
    assert.equal(f.requests.length,2);
    // A due run is claimed, but an opt-out made by the owner stops the next fetch.
    await f.clockAt(f.clock+86401000);await f.rpc('APP_STORE','runCadenceStep');
    const current=await f.read();current.data.projects[0].hostedAutoRefresh=false;await f.write(current.data,current.revision);
    await f.rpc('APP_STORE','runCadenceStep');assert.equal(f.requests.length,2);
    assert.equal((await f.rpc('APP_STORE','cadenceState')).job,null);
    const beforeStandby=await f.read();await f.restart('production-standby');assert.equal(await f.rpc('APP_STORE','scheduleAutomaticResearch'),false);assert.equal(await f.rpc('APP_STORE','runCadenceStep'),null);assert.deepEqual(await f.read(),beforeStandby);
  }finally{await f.close();}
});

test('hosted App Store cadence retries bounded provider failures and waits after daily allowance exhaustion',async()=>{
  const f=await harness();
  try{
    await f.write(workspace(f.clock,true),0);await f.rpc('APP_STORE','runCadenceStep');f.fail(true);
    for(let index=0;index<3;index++){await f.rpc('APP_STORE','runCadenceStep');await f.clockAt(f.clock+6000);}
    const failed=await f.read();assert.equal(f.requests.length,3);assert.equal(failed.data.attempts.length,1);assert.equal(failed.data.attempts[0].status,'failure');
    const state=await f.rpc('APP_STORE','cadenceState');state.used=AUTOMATIC_CELL_LIMIT;await f.rpc('APP_STORE','restoreCadenceState',state);
    assert.ok(await f.rpc('APP_STORE','runCadenceStep')>f.clock);assert.equal(f.requests.length,3);
    f.fail(false);await f.clockAt(f.clock+86400000);await f.rpc('APP_STORE','runCadenceStep');
    const final=await f.read();assert.equal(final.data.attempts.length,2);assert.equal(final.data.attempts.at(-1).status,'success');assert.equal((await f.rpc('APP_STORE','cadenceState')).job,null);
  }finally{await f.close();}
});


test('a capture in flight cannot mutate a project which was disabled or deleted by the owner',async()=>{
  const f=await harness();
  try{
    await f.write(workspace(f.clock,true),0);await f.rpc('APP_STORE','runCadenceStep');
    const paused=f.pause(),processing=f.rpc('APP_STORE','runCadenceStep');
    await paused.waiting;
    const current=await f.read();current.data.projects=current.data.projects.filter(item=>item.id!=='enabled');await f.write(current.data,current.revision);
    const expected=await f.read();paused.release();await processing;
    assert.deepEqual(await f.read(),expected);assert.equal(f.requests.length,1);assert.equal((await f.rpc('APP_STORE','cadenceState')).job,null);
  }finally{await f.close();}
});

test('legacy browser consent does not activate hosted collection and malformed hosted fields are rejected',async()=>{
  const f=await harness();
  try{
    const legacy=workspace(f.clock);delete legacy.projects[0].hostedAutoRefresh;legacy.projects[0].autoRefresh=true;
    await f.write(legacy,0);
    assert.equal(await f.rpc('APP_STORE','runCadenceStep'),null);assert.equal(f.requests.length,0);
    for(const patch of [{cadenceHours:[24]},{lastRunAt:false},{hostedAutoRefresh:'true'}]){
      const candidate=workspace(f.clock,true);Object.assign(candidate.projects[0],patch);
      const response=await f.request('/v1/owner-workspaces/app-store',{method:'PUT',headers:{origin,'content-type':'application/json'},body:JSON.stringify({raw:JSON.stringify(candidate),expectedRevision:1})});
      assert.equal(response.status,400);
    }
    assert.equal((await f.read()).revision,1);assert.equal(f.requests.length,0);
    const oversized=workspace(f.clock,true);oversized.projects[0].keywords=Array.from({length:31},(_,i)=>'term'+i);oversized.projects[0].countries=['us','gb'];
    await f.write(oversized,1);assert.equal(await f.rpc('APP_STORE','runCadenceStep'),null);assert.equal(f.requests.length,0);
  }finally{await f.close();}
});

test('a stale hosted browser can explicitly opt out after a scheduler claim',async t=>{
  const f=await harness(),client=new WorkspaceStore(null,true);
  const nativeFetch=globalThis.fetch;
  try{
    await f.write(workspace(f.clock,true),0);
    t.mock.method(globalThis,'fetch',async(resource,init)=>typeof resource==='string'&&resource.startsWith('/api/dashboard/v1/owner-workspaces/')?f.request(resource.replace('/api/dashboard',''),{...init,headers:{origin,...init?.headers}}):nativeFetch(resource,init));
    const initial=await client.read();await f.rpc('APP_STORE','runCadenceStep');
    const optedOut=await commitWorkspace(client,initial,data=>({...data,projects:data.projects.map(p=>p.id==='enabled'?{...p,hostedAutoRefresh:false}:p)}),{retryHostedConflicts:true});
    assert.equal(optedOut.revision,3);assert.equal(optedOut.data.projects[0].hostedAutoRefresh,false);
    assert.equal(optedOut.data.projects[0].lastRunAt,date(f.clock));
    await f.rpc('APP_STORE','runCadenceStep');assert.equal(f.requests.length,0);
  }finally{client.close();await f.close();}
});

test('shared pacing waits do not use provider retries and long Retry-After is honored across cells',async()=>{
  const f=await harness();
  try{
    await f.write(workspace(f.clock,true),0);await f.rpc('APP_STORE','runCadenceStep');
    const manual=await f.request('/v1/seo/app-store/search?term=manual&country=us&platform=ios&limit=20',{method:'POST',headers:{origin,'content-type':'application/json'},body:'{}'});assert.equal(manual.status,200);
    assert.ok(await f.rpc('APP_STORE','runCadenceStep')>=f.clock+3334);
    assert.equal((await f.rpc('APP_STORE','cadenceState')).job.tries,0);assert.deepEqual(f.requests,['manual']);
    await f.clockAt(f.clock+4000);f.fail({status:429,headers:{'Retry-After':'120'}});
    assert.equal(await f.rpc('APP_STORE','runCadenceStep'),f.clock+120000);assert.equal(f.requests.length,2);
    await f.clockAt(f.clock+60000);assert.equal(await f.rpc('APP_STORE','runCadenceStep'),f.clock+60000);assert.equal(f.requests.length,2);
    await f.clockAt(f.clock+60000);f.fail(false);await f.rpc('APP_STORE','runCadenceStep');assert.equal(f.requests.length,3);
    await f.clockAt(f.clock+4000);await f.rpc('APP_STORE','runCadenceStep');assert.equal(f.requests.length,4);
    assert.equal((await f.read()).data.attempts.filter(a=>a.status==='success').length,2);
  }finally{await f.close();}
});

test('conflicting imported observations and retained cache hits become visible failures without wedging later cells',async()=>{
  const f=await harness();
  try{
    const manual=await f.request('/v1/seo/app-store/search?term=notes&country=us&platform=ios&limit=20',{method:'POST',headers:{origin,'content-type':'application/json'},body:'{}'});
    const {observation}=await manual.json();assert.ok(observation);
    const conflict=workspace(f.clock,true),key={...observation.key,term:'other'};
    conflict.observations=[{...observation,key,sourceUrl:appleSearchUrl(key)}];await f.write(conflict,0);await f.rpc('APP_STORE','runCadenceStep');
    await f.rpc('APP_STORE','runCadenceStep');let failed=await f.read();assert.equal(failed.data.attempts[0].status,'failure');assert.equal(failed.data.observations[0].key.term,'other');
    await f.clockAt(f.clock+4000);await f.rpc('APP_STORE','runCadenceStep');assert.equal((await f.read()).data.attempts.at(-1).status,'success');
    // A full imported history with fresher observations trims the genuine cached capture.
    const current=await f.read(),next=workspace(f.clock,true);
    next.observations=Array.from({length:120},(_,index)=>({...observation,id:'retained-'+index,fetchedAt:date(f.clock+1000+index)}));
    await f.write(next,current.revision);await f.rpc('APP_STORE','runCadenceStep');
    await f.rpc('APP_STORE','runCadenceStep');failed=await f.read();
    assert.equal(failed.data.attempts[0].status,'failure');assert.match(failed.data.attempts[0].message,/retained history/);
    assert.equal(failed.data.observations.length,120);
    assert.equal((await f.rpc('APP_STORE','cadenceState')).job.index,1);
  }finally{await f.close();}
});

function fullBackup(clock,limit,measure,character,bytesPerCharacter){
  const data=workspace(clock,true),key={term:'notes',country:'us',platform:'ios',limit:20};
  data.observations=Array.from({length:120},(_,index)=>({id:'large-'+index,key,sourceUrl:appleSearchUrl(key),fetchedAt:date(clock-1000),apps:Array.from({length:3},(_,i)=>({...app,id:String(i+1),description:''}))}));
  const apps=data.observations.flatMap(observation=>observation.apps);
  const extra=limit-measure(data)-1,length=Math.floor(extra/(apps.length*bytesPerCharacter));
  for(const item of apps)item.description=character.repeat(length);
  const rest=limit-measure(data)-1;
  apps[0].description+='a'.repeat(rest);
  assert.equal(measure(data),limit-1);
  return data;
}

test('oversized scheduler metadata pauses without destroying a valid near-limit backup',async()=>{
  const f=await harness();
  try{
    const data=fullBackup(f.clock,BACKUP_LIMIT,backupBytes,'界',3);
    await f.write(data,0);
    const before=await f.read();assert.equal(before.revision,1);
    await f.rpc('APP_STORE','runCadenceStep');assert.equal((await f.rpc('APP_STORE','cadenceState')).blockedRevision,1);
    assert.equal(await f.rpc('APP_STORE','runCadenceStep'),null);
    assert.equal(f.requests.length,0);
    const status=await f.request('/v1/seo/app-store/status');assert.equal((await status.json()).automaticResearch.state,'blocked');
    assert.equal((await f.read()).revision,before.revision);
    assert.equal(backupBytes((await f.read()).data),BACKUP_LIMIT-1);
    await f.write(workspace(f.clock,true),1);
    await f.rpc('APP_STORE','runCadenceStep');assert.equal((await f.read()).revision,3);
    await f.rpc('APP_STORE','runCadenceStep');assert.equal(f.requests.length,1);
  }finally{await f.close();}
});

test('an excessive provider delay is bounded across restart, project replacement and day rollover',async()=>{
  const f=await harness();
  try{
    await f.write(workspace(f.clock,true),0);await f.rpc('APP_STORE','runCadenceStep');
    f.fail({status:429,headers:{'Retry-After':'315360000'}});
    const before=f.clock;await f.rpc('APP_STORE','runCadenceStep');
    const state=await f.rpc('APP_STORE','cadenceState');assert.equal(state.providerNotBefore,before+86400000);
    const current=await f.read();await f.write({...workspace(f.clock,false),projects:[project('replacement',f.clock,true)]},current.revision);
    await f.restart();await f.clockAt(before+60000);assert.equal(await f.rpc('APP_STORE','runCadenceStep'),before+86400000);
    assert.equal(f.requests.length,1);f.fail(false);await f.clockAt(before+86400001);
    await f.rpc('APP_STORE','runCadenceStep');await f.rpc('APP_STORE','runCadenceStep');await f.rpc('APP_STORE','runCadenceStep');
    assert.ok(f.requests.length>1);
  }finally{await f.close();}
});

test('a valid escaped-text cloud envelope near its limit pauses safely when claim metadata cannot fit',async()=>{
  const f=await harness();
  try{
    const envelopeBytes=data=>Buffer.byteLength(JSON.stringify({format:'app-health.owner-workspace.v1',ownerStoreId,kind:'app-store',revision:1,raw:JSON.stringify(validateWorkspace(data)),digest:'a'.repeat(64)}));
    const data=fullBackup(f.clock,16*1024*1024,envelopeBytes,'"',4);
    assert.ok(backupBytes(data)<BACKUP_LIMIT);
    await f.write(data,0);await f.rpc('APP_STORE','runCadenceStep');
    assert.equal((await f.rpc('APP_STORE','cadenceState')).blockedRevision,1);
    assert.equal(await f.rpc('APP_STORE','runCadenceStep'),null);
    assert.equal((await f.read()).revision,1);assert.equal(f.requests.length,0);
  }finally{await f.close();}
});

test('a conflicting observation removed during a CAS retry does not discard the genuine pending capture',async()=>{
  const f=await harness();
  try{
    const manual=await f.request('/v1/seo/app-store/search?term=notes&country=us&platform=ios&limit=20',{method:'POST',headers:{origin,'content-type':'application/json'},body:'{}'});
    const {observation}=await manual.json(),key={...observation.key,term:'other'};
    const conflict=workspace(f.clock,true);conflict.observations=[{...observation,key,sourceUrl:appleSearchUrl(key)}];
    await f.write(conflict,0);await f.rpc('APP_STORE','runCadenceStep');
    const claimed=await f.read();claimed.data.observations=[];
    await f.rpc('APP_STORE','raceCadencePublication',claimed.data);
    await f.rpc('APP_STORE','runCadenceStep');
    assert.equal((await f.rpc('APP_STORE','cadenceState')).job.pending.attempt.status,'success');
    assert.equal((await f.read()).data.attempts.length,0);
    await f.rpc('APP_STORE','runCadenceStep');
    const recovered=await f.read();
    assert.equal(recovered.data.attempts[0].status,'success');assert.equal(recovered.data.observations[0].id,observation.id);
    assert.deepEqual(f.requests,['notes']);
  }finally{await f.close();}
});
