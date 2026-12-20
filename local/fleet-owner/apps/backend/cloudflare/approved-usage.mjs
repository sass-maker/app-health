import { CLOUD_USAGE_SOURCES, DADDYRAD_USAGE_PROVIDER, FLEET_MAIL_USAGE_PROVIDER } from '../lib/dashboard-backend/measurement-contract.mjs';
const day=86_400_000,clockTolerance=300_000;
const baseFields='actionEvents,count,format,observedAt,reason,sampled,source,status,unit,window,windowEnd,windowStart'.split(',');
const count=value=>Number.isSafeInteger(value)&&value>=0;
const canonicalTime=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
const configurations={
  'daddyrad':{format:'app-health.daddyrad.native-aggregate.v1',unit:'sessions',providerSource:DADDYRAD_USAGE_PROVIDER,
    reasons:['measured','no-retained-evidence','not-enabled','source-unavailable','sampled'],
    summary:'Foreground native sessions; no content, events or people are inferred.'},
  'domain-inbox':{format:'app-health.fleet-mail.aggregate.v1',unit:'users',providerSource:FLEET_MAIL_USAGE_PROVIDER,
    reasons:['measured','no-retained-evidence','source-unavailable'],
    summary:'One owner account with retained explicit web or MCP commands; QA and automation may be included. Mail content is excluded.'},
};
export function failedApprovedUsage(id,now) {
  const config=configurations[id];
  return {source:CLOUD_USAGE_SOURCES[id],providerSource:config.providerSource,status:'failed',count:null,unit:config.unit,
    actionEvents:null,observedAt:null,lastAttemptAt:now,gap:'Qualified production usage source unavailable.'};
}
function checkResult(id,row,now) {
  const config=configurations[id],mail=id==='domain-inbox';
  const fields=[...baseFields,...(mail?['gap','webActionEvents','mcpActionEvents']:[])].sort().join(',');
  if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).sort().join(',')!==fields
    ||row.format!==config.format||row.source!==CLOUD_USAGE_SOURCES[id]||row.unit!==config.unit||row.sampled!==(id==='daddyrad'&&row.reason==='sampled'&&row.status==='unavailable')
    ||!config.reasons.includes(row.reason)||!['available','unavailable'].includes(row.status)
    ||![row.observedAt,row.windowStart,row.windowEnd].every(canonicalTime)||row.observedAt!==row.windowEnd
    ||row.window!==`${row.windowStart} to ${row.windowEnd}`||
      (mail?Date.parse(row.windowStart)!==Math.floor(Date.parse(row.windowEnd)/day)*day-29*day:Date.parse(row.windowEnd)-Date.parse(row.windowStart)!==30*day)
    ||!canonicalTime(now)||Math.abs(Date.parse(row.observedAt)-Date.parse(now))>clockTolerance
    ||(mail&&(typeof row.gap!=='string'||row.gap.length>1600)))throw Error('Invalid approved usage aggregate');
  if(row.status==='available'){
    if(row.reason!=='measured'||!count(row.count)||row.count<1||
      (mail?(row.count!==1||!count(row.webActionEvents)||!count(row.mcpActionEvents)||!count(row.actionEvents)
        ||row.actionEvents<1||row.webActionEvents+row.mcpActionEvents!==row.actionEvents):row.actionEvents!==null))
      throw Error('Invalid measured usage aggregate');
  }else if(row.reason==='measured'||row.count!==null||
    (mail?(row.reason==='no-retained-evidence'?[row.actionEvents,row.webActionEvents,row.mcpActionEvents].some(value=>value!==0):
      [row.actionEvents,row.webActionEvents,row.mcpActionEvents].some(value=>value!==null)):row.actionEvents!==null))
    throw Error('Invalid unavailable usage aggregate');
  return row;
}
export async function collectApprovedUsage(id,binding,now) {
  const config=configurations[id];let timer;
  try{
    if(typeof binding?.read!=='function')return failedApprovedUsage(id,now());
    const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Usage aggregate deadline')),10_000);});
    const row=checkResult(id,await Promise.race([binding.read(),deadline]),now());
    if(row.reason==='no-retained-evidence')return {source:CLOUD_USAGE_SOURCES[id],providerSource:config.providerSource,
      status:'empty',count:null,unit:config.unit,actionEvents:null,observedAt:row.observedAt,window:row.window,sampled:false,
      gap:'The production source was checked and contains no retained usage evidence in the current window.'};
    if(row.status!=='available')return failedApprovedUsage(id,now());
    return {source:CLOUD_USAGE_SOURCES[id],providerSource:config.providerSource,status:'available',count:row.count,unit:config.unit,
      actionEvents:row.actionEvents,observedAt:row.observedAt,window:row.window,sampled:false,
      gap:config.summary+(id==='domain-inbox'?` Web commands: ${row.webActionEvents}; MCP commands: ${row.mcpActionEvents}.`:'')};
  }catch{return failedApprovedUsage(id,now());}
  finally{clearTimeout(timer);}
}
