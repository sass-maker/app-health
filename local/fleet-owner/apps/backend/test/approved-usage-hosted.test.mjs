import assert from 'node:assert/strict';
import test from 'node:test';
import { collectApprovedUsage } from '../cloudflare/approved-usage.mjs';
import { collectHttpBatch, cloudUsageEligible, validateHttpSnapshot } from '../cloudflare/http-collectors.mjs';
import { mergeUsageSnapshots, usageObservations } from '../lib/dashboard-backend/usage-evidence-core.mjs';
const day=86_400_000;
const end='2026-12-20T08:00:00.000Z', now=()=>end;
const times=start=>({observedAt:end,windowStart:start,windowEnd:end,window:`${start} to ${end}`});
const native={format:'app-health.daddyrad.native-aggregate.v1',source:'daddyrad.native-sessions',unit:'sessions',
  ...times(new Date(Date.parse(end)-30*day).toISOString()),sampled:false,status:'available',reason:'measured',count:2,actionEvents:null};
const mail={format:'app-health.fleet-mail.aggregate.v1',source:'domain-inbox.owner-workflows',unit:'users',
  ...times(new Date(Math.floor(Date.parse(end)/day)*day-29*day).toISOString()),sampled:false,status:'available',reason:'measured',
  count:1,actionEvents:3,webActionEvents:2,mcpActionEvents:1,gap:'Owner command aggregate'};
const binding=row=>({read:async()=>row});
const projects=['daddyrad','domain-inbox'].map(id=>({id,name:id,lifecycle:{status:'active'},status:'active'}));

test('fixed provider reads preserve distinct session and owner workflow metrics',async()=>{
  let calls=0;
  const provider=row=>({read:async()=>{calls++;return row;}});
  const batch=await collectHttpBatch({family:'usage',projects,env:{OWNER_STORE_ID:'production-app-health',SITE_HEALTH_WRITER_ROLE:'active',
    APP_HEALTH_NATIVE_USAGE:provider(native),FLEET_MAIL_USAGE:provider(mail)},now,fetcher:async()=>{assert.fail('No browser token or HTTP request needed');}});
  assert.equal(calls,2);
  validateHttpSnapshot('usage',batch.snapshot);
  const rows=usageObservations(projects,batch.snapshot);
  const usage=rows.filter(row=>row.id==='monthly-local-proxy');
  assert.deepEqual(usage.map(row=>[row.projectId,row.value,row.unit,row.status]),[['daddyrad',2,'sessions','available'],['domain-inbox',1,'users','available']]);
  assert.equal(rows.find(row=>row.projectId==='daddyrad'&&row.id==='high-intent-events').value,null);
  assert.equal(rows.find(row=>row.projectId==='domain-inbox'&&row.id==='high-intent-events').value,3);
});
test('empty provider evidence is unknown; invalid scope, sample or window fail closed',async()=>{
  const emptyNative=await collectApprovedUsage('daddyrad',binding({...native,status:'unavailable',reason:'no-retained-evidence',count:null}),now);
  assert.deepEqual([emptyNative.status,emptyNative.count,emptyNative.actionEvents],['empty',null,null]);
  const emptyMail=await collectApprovedUsage('domain-inbox',binding({...mail,status:'unavailable',reason:'no-retained-evidence',count:null,actionEvents:0,webActionEvents:0,mcpActionEvents:0}),now);
  assert.deepEqual([emptyMail.status,emptyMail.count,emptyMail.actionEvents],['empty',null,null]);
  for(const [id,row] of [['daddyrad',{...native,source:'other'}],['daddyrad',{...native,sampled:true}],['domain-inbox',{...mail,actionEvents:2}],['domain-inbox',{...mail,...times(native.windowStart)}]]){
    const result=await collectApprovedUsage(id,binding(row),now);
    assert.equal(result.status,'failed');assert.equal(result.count,null);
  }
});
test('new production source supersedes browser or local evidence and a later failure retains only its own source',async()=>{
  const previous={schemaVersion:1,observedAt:end,records:{'domain-inbox':{source:'domain-inbox.local-workflows',count:99,status:'available',observedAt:end}}};
  const failed=await collectApprovedUsage('domain-inbox',null,now);
  assert.deepEqual(mergeUsageSnapshots({schemaVersion:1,observedAt:end,records:{'domain-inbox':failed}},previous).records['domain-inbox'],failed);
  const available=await collectApprovedUsage('domain-inbox',binding(mail),now);
  const measured=mergeUsageSnapshots({schemaVersion:1,observedAt:end,records:{'domain-inbox':available}},previous);
  assert.equal(measured.records['domain-inbox'].source,mail.source);
  const retained=mergeUsageSnapshots({schemaVersion:1,observedAt:end,records:{'domain-inbox':failed}},measured);
  assert.equal(retained.records['domain-inbox'].status,'retained');
  assert.equal(usageObservations(projects,retained).find(row=>row.projectId==='domain-inbox'&&row.id==='monthly-local-proxy').value,null);
});

test('removed authoritative bindings fail their own source rather than falling back to tokenless browser data',async()=>{
  const env={OWNER_STORE_ID:'production-app-health',SITE_HEALTH_WRITER_ROLE:'active'};
  for(const id of ['daddyrad','domain-inbox']){
    const project=projects.find(row=>row.id===id);
    assert.equal(cloudUsageEligible(env,'usage',[project],[id]),true);
    const batch=await collectHttpBatch({family:'usage',projects:[project],env,now,usageAuthority:[id],fetcher:async()=>assert.fail('No browser fallback')});
    assert.equal(batch.snapshot.records[id].status,'failed');
    assert.equal(batch.snapshot.records[id].source,id==='daddyrad'?native.source:mail.source);
  }
  const ordinary=[{id:'other',name:'Other',lifecycle:{status:'active'},status:'active'}];
  for(const bindingName of ['APP_HEALTH_NATIVE_USAGE','FLEET_MAIL_USAGE']){
    const id=bindingName==='APP_HEALTH_NATIVE_USAGE'?'daddyrad':'domain-inbox';
    const enabled={...env,[bindingName]:binding(id==='daddyrad'?native:mail)};
    const pinned=[...ordinary,projects.find(row=>row.id===id)];
    assert.equal(cloudUsageEligible(enabled,'usage',pinned),true);
    const first=await collectHttpBatch({family:'usage',projects:ordinary,env:enabled,now,tokenlessUsagePortfolio:true});
    assert.equal(first.snapshot.records.other.status,'failed');
    const second=await collectHttpBatch({family:'usage',projects:pinned.slice(1),env:enabled,now,tokenlessUsagePortfolio:true});
    assert.equal(second.snapshot.records[id].status,'available');
  }
});
