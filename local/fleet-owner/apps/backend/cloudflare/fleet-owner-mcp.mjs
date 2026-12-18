import { WorkerEntrypoint } from 'cloudflare:workers';
import { createRemoteJWKSet,jwtVerify } from 'jose';
import { handleMcpRpcMessage,protocolError,validRequestId } from '../lib/dashboard-backend/mcp-rpc.mjs';
import { ownerEnvironment,productionWriterActive } from '../lib/hosted-owner-identity.mjs';
import { jsonResponse } from './http.mjs';

const audience='https://mcp.sassmaker.com/fleet-owner/mcp';
const allowedScopes=new Set(['fleet-owner.read','openid','profile','email','offline_access']);
const methods=new Set(['initialize','notifications/initialized','ping','tools/list','tools/call']);
const requestLimit=256_000,responseLimit=1_000_000,tokenLimit=20_000;
const server={
  name:'app-health-fleet-owner',version:'1.0.0',local:false,
  instructions:'Read-only private App Health Fleet operator summaries. Owner notes, evidence details, credentials, paths and mutation controls are excluded.',
  errorMessage:'Fleet owner dashboard read failed.',
};
let keys;
const KEY_AVAILABILITY_ERRORS=new Set(['ERR_JWKS_TIMEOUT','ERR_JWKS_INVALID','ERR_JOSE_GENERIC']);
class Auth0KeysUnavailable extends Error{}

function configuration(env){
  if(typeof env.AUTH0_ISSUER!=='string'||typeof env.AUTH0_OWNER_USER_ID!=='string'||!env.AUTH0_OWNER_USER_ID||env.AUTH0_OWNER_USER_ID.length>256)return null;
  try{
    const url=new URL(env.AUTH0_ISSUER);
    if(url.protocol!=='https:'||!/^([a-z0-9-]+\.)+auth0\.com$/u.test(url.hostname)||url.username||url.password||url.port||url.pathname!=='/'||url.search||url.hash)return null;
    return {issuer:url.href,ownerId:env.AUTH0_OWNER_USER_ID};
  }catch{return null;}
}
function jwks(issuer){
  if(keys?.issuer!==issuer)keys={issuer,value:createRemoteJWKSet(new URL('.well-known/jwks.json',issuer),{timeoutDuration:5000,cooldownDuration:30_000,cacheMaxAge:10*60_000})};
  return keys.value;
}
function allowedAudience(value,issuer){
  if(typeof value==='string')return value===audience;
  return Array.isArray(value)&&value.length>=1&&value.length<=2&&new Set(value).size===value.length
    &&value.includes(audience)&&value.every(item=>item===audience||item===issuer+'userinfo');
}
function allowedScope(value){
  if(typeof value!=='string'||value.length>2048)return false;
  const scopes=value.trim().split(/ +/u);
  return scopes.includes('fleet-owner.read')&&scopes.every(scope=>allowedScopes.has(scope));
}
async function verifyOwner(request,config){
  const authorization=request.headers.get('authorization');
  if(!authorization||authorization.length>tokenLimit||!/^Bearer [A-Za-z0-9._-]+$/u.test(authorization))return false;
  try{
    const resolveKeys=async(...args)=>{try{return await jwks(config.issuer)(...args);}catch(error){if(error instanceof TypeError||KEY_AVAILABILITY_ERRORS.has(error?.code))throw new Auth0KeysUnavailable();throw error;}};
    const {payload}=await jwtVerify(authorization.slice(7),resolveKeys,{
      issuer:config.issuer,audience,algorithms:['RS256'],requiredClaims:['iss','aud','sub','iat','exp'],clockTolerance:60,
    });
    const now=Math.floor(Date.now()/1000);
    return payload.sub===config.ownerId&&allowedAudience(payload.aud,config.issuer)&&allowedScope(payload.scope)
      &&Number.isSafeInteger(payload.iat)&&Number.isSafeInteger(payload.exp)&&payload.iat<=now+60
      &&payload.exp>payload.iat&&payload.exp-payload.iat<=3660;
  }catch(error){if(error instanceof Auth0KeysUnavailable)throw error;return false;}
}
function beforeDeadline(operation,signal){
  if(signal.aborted)return Promise.reject(new Error('MCP request deadline exceeded'));
  let abort;
  const interrupted=new Promise((_,reject)=>{abort=()=>reject(new Error('MCP request deadline exceeded'));signal.addEventListener('abort',abort,{once:true});});
  const promise=Promise.resolve().then(()=>{if(signal.aborted)throw new Error('MCP request deadline exceeded');return operation();});
  return Promise.race([promise,interrupted]).finally(()=>signal.removeEventListener('abort',abort));
}
async function readRpcBody(request,signal){
  const declared=request.headers.get('content-length');
  if(declared&&(!/^\d+$/.test(declared)||Number(declared)>requestLimit)){void request.body?.cancel().catch(()=>{});throw Object.assign(new Error('Invalid request length'),{statusCode:413});}
  if(!request.body)throw Object.assign(new Error('Request body required'),{statusCode:400});
  const reader=request.body.getReader(),chunks=[];
  let length=0;
  try{
    for(;;){
      const {done,value}=await beforeDeadline(()=>reader.read(),signal);
      if(done)break;
      length+=value.byteLength;
      if(length>requestLimit)throw Object.assign(new Error('Request body exceeds limit'),{statusCode:413});
      chunks.push(value);
    }
    try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks,length)));}
    catch{throw Object.assign(new Error('Invalid JSON'),{statusCode:400});}
  }catch(error){void reader.cancel().catch(()=>{});throw error;}
  finally{reader.releaseLock();}
}
function reply(value){
  const body=JSON.stringify(value);
  if(new TextEncoder().encode(body).byteLength>responseLimit)return jsonResponse(503,{error:'Fleet owner MCP response unavailable'});
  return new Response(body,{status:200,headers:{'content-type':'application/json','cache-control':'private, no-store','x-content-type-options':'nosniff'}});
}

// Only explicit named service bindings can invoke this RPC. The default Worker
// fetch handler remains gated by its separate Cloudflare Access owner boundary.
export class FleetOwnerMcp extends WorkerEntrypoint {
  async handle(request){
    const env=this.env;
    if(!(request instanceof Request)||request.url!==audience||request.method!=='POST')return jsonResponse(404,{error:'route not found'});
    if(request.headers.get('content-type')?.split(';')[0].trim().toLowerCase()!=='application/json')return jsonResponse(415,{error:'JSON request required'});
    const config=configuration(env);
    if(!config||ownerEnvironment(env.OWNER_STORE_ID)!=='production'||env.SITE_HEALTH_WRITER_ROLE!=='active')return jsonResponse(503,{error:'Fleet owner MCP unavailable'});
    const signal=AbortSignal.any([request.signal,AbortSignal.timeout(10_000)]);
    try{
      if(!await beforeDeadline(()=>verifyOwner(request,config),signal))return jsonResponse(401,{error:'Owner authorization required'});
      const dashboard=env.DASHBOARD.getByName(env.OWNER_STORE_ID);
      const runtime=await beforeDeadline(()=>dashboard.ownerMcpRuntime(),signal);
      if(!productionWriterActive(env,runtime))return jsonResponse(503,{error:'Fleet owner MCP unavailable'});
      let message;
      try{message=await readRpcBody(request,signal);}catch(error){if(error?.statusCode===400)return reply(protocolError(null,-32700,'Parse error.'));throw error;}
      if(!message||typeof message!=='object'||Array.isArray(message)||message.jsonrpc!=='2.0')return reply(protocolError(null,-32600,'Invalid JSON-RPC request.'));
      const hasId=Object.hasOwn(message,'id'),id=hasId&&validRequestId(message.id)?message.id:null;
      if(!hasId){
        if(message.method==='notifications/initialized'&&(!Object.hasOwn(message,'params')||message.params&&typeof message.params==='object'&&!Array.isArray(message.params)))return new Response(null,{status:202,headers:{'cache-control':'private, no-store'}});
        return reply(protocolError(null,-32600,'Invalid JSON-RPC notification.'));
      }
      if(!validRequestId(message.id))return reply(protocolError(null,-32600,'Invalid JSON-RPC id.'));
      if(!methods.has(message.method))return reply(protocolError(id,-32601,'Method not found.'));
      const result=await beforeDeadline(()=>handleMcpRpcMessage(message,async(tool,args)=>{
        // The shared protocol has already validated every argument. Omit the
        // optional undefined values instead of sending them across the RPC.
        const input=Object.fromEntries(Object.entries(args).filter(([,value])=>value!==undefined));
        if(signal.aborted)throw new Error('MCP request deadline exceeded');
        return beforeDeadline(()=>dashboard.ownerMcpRead(tool,input),signal);
      },{signal},server),signal);
      if(signal.aborted)return jsonResponse(503,{error:'Fleet owner MCP unavailable'});
      return reply(result);
    }catch(error){
      return jsonResponse(error?.statusCode===413?413:error?.statusCode===400?400:503,{error:'Fleet owner MCP request unavailable'});
    }
  }
}
