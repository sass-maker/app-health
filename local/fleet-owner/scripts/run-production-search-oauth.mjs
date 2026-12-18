#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync,realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const tokenEndpoint='https://oauth2.googleapis.com/token';
const readonlyScope='https://www.googleapis.com/auth/webmasters.readonly';
const credentialNames=[
  'FLEET_PRODUCTION_GOOGLE_OAUTH_CLIENT_ID',
  'FLEET_PRODUCTION_GOOGLE_OAUTH_CLIENT_SECRET',
  'FLEET_PRODUCTION_GOOGLE_OAUTH_REFRESH_TOKEN',
];
const responseLimit=32*1024;

function credential(env,name){
  const value=env[name];
  if(typeof value!=='string'||value.length<1||value.length>8192||/\s|[\u0000-\u001f\u007f]/u.test(value))throw new Error('Production OAuth credentials are unavailable');
  return value;
}

async function tokenDocument(response){
  if(!response.ok||!response.body||Number(response.headers.get('content-length'))>responseLimit){
    await response.body?.cancel().catch(()=>{});
    throw new Error('Production OAuth refresh failed');
  }
  const reader=response.body.getReader(),chunks=[];
  let length=0;
  try{
    for(;;){
      const {done,value}=await reader.read();
      if(done)break;
      length+=value.byteLength;
      if(length>responseLimit)throw new Error('OAuth token response exceeds its bound');
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,length)));
  }catch{
    await reader.cancel().catch(()=>{});
    throw new Error('Production OAuth returned an invalid token response');
  }finally{reader.releaseLock();}
}

export async function refreshSearchConsoleToken(env,fetchImpl=fetch){
  const [client_id,client_secret,refresh_token]=credentialNames.map(name=>credential(env,name));
  const response=await fetchImpl(tokenEndpoint,{
    method:'POST',redirect:'error',signal:AbortSignal.timeout(15_000),
    headers:{'content-type':'application/x-www-form-urlencoded',accept:'application/json'},
    body:new URLSearchParams({client_id,client_secret,refresh_token,grant_type:'refresh_token',scope:readonlyScope}),
  });
  const value=await tokenDocument(response);
  if(typeof value?.access_token!=='string'||value.access_token.length>8192||!/^[-A-Za-z0-9._~+/]+=*$/.test(value.access_token)
    ||typeof value.token_type!=='string'||value.token_type.toLowerCase()!=='bearer'
    ||!Number.isSafeInteger(value.expires_in)||value.expires_in<60
    ||typeof value.scope!=='string'||value.scope.trim()!==readonlyScope){
    throw new Error('Production OAuth token did not qualify for read-only collection');
  }
  return value.access_token;
}

export async function runProductionSearchOAuth(args,env,{fetchImpl=fetch,run=spawnSync}={}){
  if(env.FLEET_GOOGLE_AUTH_MODE!=='oauth'||!/^production-[a-z0-9-]{1,100}$/.test(env.FLEET_STAGE_ID??'')
    ||!env.SEARCH_CONSOLE_QUOTA_PROJECT||args.length!==2||args.some(value=>typeof value!=='string'||!value)){
    throw new Error('Production OAuth collection is not configured');
  }
  const accessToken=await refreshSearchConsoleToken(env,fetchImpl);
  // The existing read-only collector consumes only an ephemeral access token.
  // Do not put the token in a command argument, file, GitHub output, or log.
  const childEnv={...env,SEARCH_CONSOLE_ACCESS_TOKEN:accessToken};
  for(const name of credentialNames)delete childEnv[name];
  delete childEnv.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  delete childEnv.ACTIONS_ID_TOKEN_REQUEST_URL;
  const collector=fileURLToPath(new URL('./run-staging-collector.mjs',import.meta.url));
  const result=run(process.execPath,[collector,'search',...args],{env:childEnv,stdio:'inherit'});
  if(result.error||!Number.isInteger(result.status))throw new Error('Production Search Console collector failed to execute');
  return result.status;
}

if(process.argv[1]&&existsSync(process.argv[1])&&realpathSync(process.argv[1])===fileURLToPath(import.meta.url)){
  try{process.exitCode=await runProductionSearchOAuth(process.argv.slice(2),process.env);}
  catch{console.error('Production Search Console OAuth collection could not start.');process.exitCode=1;}
}
