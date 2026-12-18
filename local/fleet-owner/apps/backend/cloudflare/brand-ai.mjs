import { boundedBrandResponse } from './brand-http.mjs';

const dailyLimit=200,day=86_400_000;
const gatewayUrl='https://fleet-gateway.internal/v1/chat/completions';
const unavailable=(message,statusCode=503)=>Object.assign(Error(message),{statusCode,code:'HOSTED_AI_UNAVAILABLE',unattempted:true});
export class HostedBrandAiBudget {
  constructor(database,transaction,now=Date.now){
    this.database=database;this.transaction=transaction;this.now=now;
    database.exec('CREATE TABLE IF NOT EXISTS _cloud_brand_ai_budget(day TEXT PRIMARY KEY,calls INTEGER NOT NULL,blocked_until INTEGER NOT NULL)');
  }
  date(){return new Date(this.now()).toISOString().slice(0,10);}
  state(){const current=this.database.prepare('SELECT calls FROM _cloud_brand_ai_budget WHERE day=?').get(this.date());const pause=this.database.prepare('SELECT MAX(blocked_until) AS until FROM _cloud_brand_ai_budget').get();return {calls:current?.calls??0,blocked_until:pause?.until??0};}
  available(){const state=this.state();return state.calls<dailyLimit&&state.blocked_until<=this.now();}
  reserve(){
    return this.transaction(()=>{
      const date=this.date(),state=this.state();if(state.calls>=dailyLimit||state.blocked_until>this.now())throw unavailable('Hosted AI allowance or cooldown active');
      this.database.prepare('INSERT INTO _cloud_brand_ai_budget VALUES(?,1,0) ON CONFLICT(day) DO UPDATE SET calls=calls+1').run(date);
      // Only current and previous UTC day are required for the daily budget.
      this.database.prepare('DELETE FROM _cloud_brand_ai_budget WHERE day<?').run(new Date(this.now()-day).toISOString().slice(0,10));
      return true;
    });
  }
  block(retryAfter){
    const supplied=Number(retryAfter),delay=Number.isFinite(supplied)&&supplied>0?Math.min(day,supplied*1000):3_600_000;
    this.database.prepare('INSERT INTO _cloud_brand_ai_budget VALUES(?,0,?) ON CONFLICT(day) DO UPDATE SET blocked_until=MAX(blocked_until,excluded.blocked_until)').run(this.date(),this.now()+Math.max(60_000,delay));
  }
}
export function hostedBrandCheckSource(profile,env,budget){
  if(!profile?.brandName)return {ready:false,reason:'Save a brand profile before running AI checks.'};
  if(profile.provider?.mode==='custom-endpoint')return {ready:false,reason:'Custom endpoint is unavailable in the hosted owner workspace.'};
  if(typeof env.FREE_AI?.fetch!=='function')return {ready:false,reason:'Private App Health model gateway unavailable; saved evidence retained.'};
  if(!budget.available())return {ready:false,reason:'Hosted AI daily allowance or cooldown active; saved evidence retained.'};
  return {ready:true,provider:'free-ai',model:'auto',gateway:true};
}
function deadline(promise,signal){
  if(signal.aborted)return Promise.reject(new DOMException('Provider request timed out','AbortError'));
  let abort;
  const timeout=new Promise((_,reject)=>{abort=()=>reject(new DOMException('Provider request timed out','AbortError'));signal.addEventListener('abort',abort,{once:true});});
  return Promise.race([promise,timeout]).finally(()=>signal.removeEventListener('abort',abort));
}
export function hostedBrandAsk(env,budget,{allowed,assertCurrent}){
  return async(_source,promptText,_fetchImpl,{maxTokens=1024,systemPrompt=null,json=false,signal}={})=>{
    try{assertCurrent();if(!await allowed()||typeof env.FREE_AI?.fetch!=='function')throw unavailable('Private App Health model gateway unavailable');assertCurrent();}catch(error){error.unattempted=true;throw error;}
    if(typeof promptText!=='string'||promptText.length>160_000||systemPrompt!=null&&(typeof systemPrompt!=='string'||systemPrompt.length>8_000)||!Number.isInteger(maxTokens)||maxTokens<1||maxTokens>2400)throw unavailable('Hosted model request exceeds limit');
    const body=JSON.stringify({model:'auto',project_id:'app-health',messages:[...(systemPrompt?[{role:'system',content:systemPrompt}]:[]),{role:'user',content:promptText}],max_tokens:maxTokens,stream:false,...(json?{response_format:{type:'json_object'}}:{})});
    if(new TextEncoder().encode(body).length>512_000)throw unavailable('Hosted model request exceeds limit');
    const timer=signal?AbortSignal.any([signal,AbortSignal.timeout(30_000)]):AbortSignal.timeout(30_000);
    if(timer.aborted)throw unavailable('Hosted model request interrupted');
    budget.reserve();const started=Date.now();
    const request=new Request(gatewayUrl,{method:'POST',headers:{'content-type':'application/json','x-gateway-project-id':'app-health'},body,signal:timer});
    let response;
    try{response=await deadline(Promise.resolve(env.FREE_AI.fetch(request)).then(value=>{if(timer.aborted)void value.body?.cancel().catch(()=>{});return value;}),timer);}
    catch{throw Object.assign(Error('Private model request interrupted or unavailable'),{code:'HOSTED_AI_UNAVAILABLE'});}
    if(response.status===429){budget.block(response.headers.get('retry-after'));void response.body?.cancel().catch(()=>{});throw Object.assign(Error('Free AI provider allowance exhausted'),{statusCode:429,code:'HOSTED_AI_UNAVAILABLE'});}
    if(response.status!==200||response.redirected){void response.body?.cancel().catch(()=>{});throw Object.assign(Error('Private model gateway unavailable'),{statusCode:response.status,code:'HOSTED_AI_UNAVAILABLE'});}
    let bytes;try{bytes=await boundedBrandResponse(response,256_000,timer);}catch{throw Object.assign(Error('Private model response unavailable'),{code:'HOSTED_AI_UNAVAILABLE'});}
    assertCurrent();if(!await allowed())throw Object.assign(Error('Owner collection authorization changed'),{statusCode:409,code:'HOSTED_AI_UNAVAILABLE'});assertCurrent();
    const data=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));const answer=data?.choices?.[0]?.message?.content;
    if(typeof answer!=='string')throw Error('Invalid model answer');
    return {answer:answer.slice(0,8000),model:typeof data.model==='string'?data.model.slice(0,120):'auto',latencyMs:Date.now()-started};
  };
}
