import { FLEET_SOCIAL_USAGE_PROVIDER, INTERNAL_USAGE_SOURCES } from '../lib/dashboard-backend/measurement-contract.mjs';

export const fleetSocialUsageSource=INTERNAL_USAGE_SOURCES['fleet-social'];
const day=86_400_000,clockTolerance=300_000;
const reasons=new Set(['measured','no-retained-evidence','disabled','source-unavailable','scan-limit-exceeded']);
const fields='actionEvents,count,format,gap,observedAt,reason,sampled,source,status,unit,window,windowEnd,windowStart';
const canonicalTime=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;
const count=value=>Number.isSafeInteger(value)&&value>=0;

function qualifiedAggregate(row,now) {
  if(!row||typeof row!=='object'||Array.isArray(row)||Object.keys(row).sort().join(',')!==fields
    ||row.format!=='app-health.fleet-social.aggregate.v1'||row.source!==fleetSocialUsageSource||row.unit!=='users'||row.sampled!==false
    ||!reasons.has(row.reason)||!['available','unavailable'].includes(row.status)
    ||typeof row.gap!=='string'||row.gap.length<1||row.gap.length>1600
    ||![row.observedAt,row.windowStart,row.windowEnd].every(canonicalTime)||row.observedAt!==row.windowEnd
    ||row.window!==`${row.windowStart} to ${row.windowEnd}`||Date.parse(row.windowEnd)-Date.parse(row.windowStart)!==30*day
    ||!canonicalTime(now)||Math.abs(Date.parse(row.observedAt)-Date.parse(now))>clockTolerance)
    throw Error('Invalid Fleet Social usage aggregate');
  if(row.status==='available'){
    if(row.reason!=='measured'||!count(row.count)||row.count<1||!count(row.actionEvents)||row.actionEvents<row.count)
      throw Error('Invalid measured Fleet Social usage aggregate');
  }else if(row.reason==='measured'||row.count!==null||(row.reason==='no-retained-evidence'?row.actionEvents!==0:row.actionEvents!==null)){
    throw Error('Invalid unavailable Fleet Social usage aggregate');
  }
  return row;
}

const failures={
  'no-retained-evidence':'No retained Fleet Social ledger evidence in the current window; activity is unknown.',
  'disabled':'Fleet Social production usage is disabled.',
  'source-unavailable':'Fleet Social production ledger unavailable.',
  'scan-limit-exceeded':'Fleet Social ledger exceeded its qualified aggregate scan limit.',
};
export function failedFleetSocialUsage(reason,now) {
  return {source:fleetSocialUsageSource,providerSource:FLEET_SOCIAL_USAGE_PROVIDER,status:'failed',count:null,unit:'users',actionEvents:null,
    observedAt:null,lastAttemptAt:now,gap:failures[reason]??failures['source-unavailable']};
}

export async function collectFleetSocialUsage(binding,now) {
  let timer;
  try {
    if(typeof binding?.read!=='function')return failedFleetSocialUsage('source-unavailable',now());
    const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Fleet Social usage deadline')),10_000);});
    const result=qualifiedAggregate(await Promise.race([binding.read(),deadline]),now());
    if(result.reason==='no-retained-evidence')return {source:fleetSocialUsageSource,providerSource:FLEET_SOCIAL_USAGE_PROVIDER,status:'empty',count:null,unit:'users',
      actionEvents:null,observedAt:result.observedAt,window:result.window,sampled:false,gap:failures[result.reason]};
    if(result.status!=='available')return failedFleetSocialUsage(result.reason,now());
    return {source:fleetSocialUsageSource,providerSource:FLEET_SOCIAL_USAGE_PROVIDER,status:'available',count:result.count,unit:'users',
      actionEvents:result.actionEvents,observedAt:result.observedAt,window:result.window,sampled:false,gap:result.gap};
  }catch{return failedFleetSocialUsage('source-unavailable',now());}
  finally{clearTimeout(timer);}
}
