#!/usr/bin/env node
import { appendFile } from 'node:fs/promises';
import { existsSync,realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inspectSearchConsoleUrl,selectSearchConsoleProperty } from '../apps/backend/lib/search-console.mjs';
import { safeCoverageUrl } from '../apps/backend/lib/search-index-scope.mjs';
import { refreshSearchConsoleToken } from './run-production-search-oauth.mjs';

const prefix='/_internal/fleet-collectors/index-followups';
async function json(response,limit=128*1024){
  if(!response.ok||!response.body||Number(response.headers.get('content-length'))>limit){void response.body?.cancel().catch(()=>{});throw Error(`Fixed cohort exchange unavailable (HTTP ${response.status})`);}
  const reader=response.body.getReader(),chunks=[];let bytes=0;
  try{for(;;){const {value,done}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>limit)throw Error('Fixed cohort response exceeds bound');chunks.push(value);}return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,bytes)));}
  catch(error){void reader.cancel().catch(()=>{});throw error;}finally{reader.releaseLock();}
}
function makeExchange(env,fetchImpl){
  const origin=new URL(env.FLEET_COLLECTOR_ORIGIN),tokenEndpoint=new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL);
  if(!/^production-[a-z0-9-]{1,100}$/u.test(env.FLEET_STAGE_ID??'')||origin.protocol!=='https:'||origin.origin!==env.FLEET_COLLECTOR_ORIGIN||tokenEndpoint.protocol!=='https:'||!tokenEndpoint.hostname.endsWith('.actions.githubusercontent.com')||tokenEndpoint.username||tokenEndpoint.password||!env.ACTIONS_ID_TOKEN_REQUEST_TOKEN)throw Error('Production fixed cohort exchange unavailable');
  const tokens=new Map();
  return async(action,input={})=>{
    const path=`${prefix}/${action}`,audience=`${origin.origin}${path}#POST`;
    let acquisition=tokens.get(action);
    if(!acquisition||acquisition.until<=Date.now()){
      const endpoint=new URL(tokenEndpoint);endpoint.searchParams.set('audience',audience);
      const token=(await json(await fetchImpl(endpoint,{redirect:'error',headers:{authorization:`Bearer ${env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`},signal:AbortSignal.timeout(20_000)}),32*1024)).value;
      if(typeof token!=='string'||token.length>16*1024||!/^[A-Za-z0-9._-]+$/u.test(token))throw Error('Invalid GitHub assertion');
      acquisition={token,until:Date.now()+4*60_000};tokens.set(action,acquisition);
    }
    return json(await fetchImpl(`${origin.origin}${path}`,{method:'POST',redirect:'error',signal:AbortSignal.timeout(30_000),headers:{authorization:`Bearer ${acquisition.token}`,'content-type':'application/json'},body:JSON.stringify(input)}));
  };
}
function qualifyReservation(value){
  const url=value?.url,property=value?.property;
  if(typeof value?.id!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(value.id)||typeof url!=='string'||safeCoverageUrl(url)?.href!==url||typeof property!=='string'||!selectSearchConsoleProperty(url,[{siteUrl:property}])||!Number.isFinite(Date.parse(value.leaseExpiresAt))||Date.parse(value.leaseExpiresAt)<=Date.now())throw Error('Invalid fixed cohort reservation');
  return value;
}
function publicObservation(result){
  const reason=result.failureReason??'';
  const failure=result.state==='unavailable'?(/(?:429|quota)/iu.test(reason)?'QUOTA':/(?:401|insufficient.*(?:scope|authentication)|credential|oauth|unauthenticated|(?:invalid|expired).*token)/iu.test(reason)?'AUTH':/(?:403|permission)/iu.test(reason)?'PROPERTY':/auth/iu.test(reason)?'AUTH':'PROVIDER'):undefined;
  return {inspectedUrl:result.inspectedUrl,state:result.state,verdict:result.verdict??null,...Object.fromEntries(['coverageState','robotsTxtState','indexingState','pageFetchState'].filter(field=>typeof result[field]==='string').map(field=>[field,result[field].slice(0,500)])),...(failure?{failure}:{})};
}
export async function runProductionIndexFollowups(mode,env,{fetchImpl=fetch,inspect=inspectSearchConsoleUrl,refresh=refreshSearchConsoleToken,output=appendFile}={}){
  const exchange=makeExchange(env,fetchImpl);
  if(mode==='admit-surface'){if((await exchange('admit-surface')).accepted!==true)throw Error('Surface inspection budget unavailable');return {admitted:true};}
  if(mode==='due'){const result=await exchange('due');if(typeof result.due!=='boolean'||!env.GITHUB_OUTPUT)throw Error('Invalid fixed cohort due response');await output(env.GITHUB_OUTPUT,`due=${result.due}\n`);return {due:result.due};}
  if(mode!=='collect'||!env.SEARCH_CONSOLE_QUOTA_PROJECT)throw Error('Production URL inspection configuration unavailable');
  const accessToken=env.FLEET_GOOGLE_AUTH_MODE==='oauth'?await refresh(env,fetchImpl):env.FLEET_GOOGLE_AUTH_MODE==='wif'?env.SEARCH_CONSOLE_ACCESS_TOKEN:null;
  if(typeof accessToken!=='string'||!accessToken)throw Error('Production URL inspection authorization unavailable');
  let completed=0,unavailable=0;
  for(let attempted=0;attempted<100;attempted++){
    const response=await exchange('reserve');if(response.reservation===null)break;
    const reservation=qualifyReservation(response.reservation);
    const result=publicObservation(await inspect({inspectionUrl:reservation.url,siteUrl:reservation.property,accessToken,quotaProject:env.SEARCH_CONSOLE_QUOTA_PROJECT,fetchImpl,maxAttempts:1,requireQualifiedResult:true}));
    const accepted=await exchange('observations',{reservationId:reservation.id,result});
    if(accepted.accepted!==true)throw Error('Fixed cohort observation was not accepted');
    if(result.state==='unavailable'){unavailable++;if(result.failure!=='PROPERTY')break;}else completed++;
  }
  return {completed,unavailable};
}
if(process.argv[1]&&existsSync(process.argv[1])&&realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
  try{const result=await runProductionIndexFollowups(process.argv[2],process.env);console.log(JSON.stringify(result));if(result.unavailable)process.exitCode=1;}
  catch{console.error('Production fixed URL inspection could not complete. Previous results retained.');process.exitCode=1;}
}
