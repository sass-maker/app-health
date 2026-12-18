#!/usr/bin/env node
// Narrow curl-compatible transport for the pinned public SEO audit shell script.
// No provider credentials, arbitrary hosts, private DNS addresses or unbounded downloads.
import { Resolver } from 'node:dns/promises';
import { pathToFileURL } from 'node:url';
import https from 'node:https';
import { readFileSync, writeFileSync, realpathSync, existsSync } from 'node:fs';
import { isIP } from 'node:net';

const maxBytes=2*1024*1024,maxRequests=40,maxRedirects=5;
export function publicIpv4(ip){
  if(isIP(ip)!==4)return false;
  const [a,b,c]=ip.split('.').map(Number);
  return !(a===0||a===10||a===127||a>=224||a===100&&b>=64&&b<=127||a===169&&b===254||a===172&&b>=16&&b<=31
    ||a===192&&(b===168||b===0&&(c===0||c===2)||b===88&&c===99)||a===198&&(b===18||b===19||b===51&&c===100)||a===203&&b===0&&c===113);
}
export function allowedAuditUrl(url,configuredHost){
  const aliases=new Set([configuredHost,configuredHost?.startsWith('www.')?configuredHost.slice(4):`www.${configuredHost}`]);
  return typeof configuredHost==='string'&&url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&!isIP(url.hostname)&&aliases.has(url.hostname)&&url.href.length<=2048;
}
export async function runSeoCurl(args,env,{resolve4=host=>new Resolver({timeout:2000,tries:2}).resolve4(host),requestImpl=https.request,writeOutput=value=>process.stdout.write(value)}={}){
  const bodyMode=args[0]==='-fsSL'&&args[1]==='--max-time'&&args.length===4;
  const statusMode=['-sL','-s'].includes(args[0])&&args[1]==='-o'&&args[2]==='/dev/null'&&args[3]==='-w'
    &&['%{http_code}','%{url_effective}'].includes(args[4])&&args[5]==='--max-time'&&args.length===8;
  if(!bodyMode&&!statusMode)return 2;
  const seconds=Number(args[bodyMode?2:6]);
  if(!Number.isFinite(seconds)||seconds<=0||seconds>30)return 2;
  const deadline=Date.now()+Math.min(seconds,15)*1000;
  const configuredHost=env.FLEET_SEO_AUDIT_HOST;
  const counter=env.FLEET_SEO_AUDIT_COUNTER;
  const responses=env.FLEET_SEO_AUDIT_RESPONSES;
  const limited=env.FLEET_SEO_AUDIT_LIMIT;
  const markLimit=()=>{try{writeFileSync(limited,'1');}catch{/* Runner treats missing marker as unavailable. */}};
  const allowed=url=>allowedAuditUrl(url,configuredHost);
  function takeRequest(){const count=Number(readFileSync(counter,'utf8'));if(!Number.isSafeInteger(count)||count<0||count>=maxRequests){markLimit();throw new Error('Request bound');}writeFileSync(counter,String(count+1));}
  function countResponse(){const count=Number(readFileSync(responses,'utf8'));if(!Number.isSafeInteger(count)||count<0)throw new Error('Response counter invalid');writeFileSync(responses,String(count+1));}
  async function request(url){
    if(!allowed(url)){markLimit();throw new Error('Target host refused');}
    takeRequest();
    const addresses=await resolve4(url.hostname);
    if(addresses.length===0||addresses.some(address=>!publicIpv4(address))){markLimit();throw new Error('Public DNS required');}
    const remaining=deadline-Date.now();if(remaining<=0){markLimit();throw new Error('Request timed out');}
    return new Promise((resolve,reject)=>{
      const req=requestImpl(url,{family:4,agent:false,headers:{'user-agent':'Fleet public SEO audit'},lookup:(_host,opts,callback)=>{
        if(opts.all)callback(null,[{address:addresses[0],family:4}]);else callback(null,addresses[0],4);
      }},res=>{
        const status=res.statusCode,location=res.headers.location;
        if(args[0].includes('L')&&status>=300&&status<400&&location){resolve({status,location,body:Buffer.alloc(0)});res.destroy();return;}
        const chunks=[];let size=0;
        res.on('data',chunk=>{size+=chunk.length;if(size>maxBytes){markLimit();res.destroy(new Error('Response bound'));}else if(bodyMode)chunks.push(chunk);});
        res.on('end',()=>resolve({status,location,body:Buffer.concat(chunks)}));
        res.on('aborted',()=>reject(new Error('Incomplete response')));res.on('error',reject);
      });
      const timer=setTimeout(()=>{markLimit();req.destroy(new Error('Request timed out'));},remaining);
      req.on('close',()=>clearTimeout(timer));req.on('error',reject);req.end();
    });
  }
  try{
    let url=new URL(args.at(-1));if(!allowed(url)){markLimit();throw new Error('Unapproved URL');}
    for(let redirects=0;redirects<=maxRedirects;redirects++){
      const result=await request(url);
      if(args[0].includes('L')&&result.status>=300&&result.status<400&&result.location){
        const next=new URL(result.location,url);
        if(!allowed(next)){
          if(statusMode&&args[4]==='%{url_effective}'){markLimit();writeOutput(next.href);return 0;}
          markLimit();throw new Error('Cross-host redirect');
        }
        if(redirects===maxRedirects){markLimit();throw new Error('Redirect bound');}url=next;continue;
      }
      countResponse();
      if(bodyMode){if(result.status>=400||result.body.length===0){if(result.status<400)markLimit();return 22;}writeOutput(result.body);}
      else writeOutput(args[4]==='%{http_code}'?String(result.status):url.href);
      return 0;
    }
  }catch{markLimit();if(statusMode&&args[4]==='%{http_code}')writeOutput('000');return 1;}
  markLimit();return 1;
}
if(process.argv[1]&&existsSync(process.argv[1])&&import.meta.url===pathToFileURL(realpathSync(process.argv[1])).href)process.exitCode=await runSeoCurl(process.argv.slice(2),process.env);
