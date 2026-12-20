#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';

const [mode,file,receiptFile]=process.argv.slice(2);
const origin = process.env.FLEET_COLLECTOR_ORIGIN;
let originUrl;
try { originUrl = new URL(origin); } catch { throw new Error('Collector exchange requires an HTTPS origin'); }
if (!['targets','observations','artifacts'].includes(mode) || !file || originUrl.protocol !== 'https:' || originUrl.origin !== origin) {
  throw new Error('Collector exchange needs an exact HTTPS origin, mode and private file');
}
const family=process.env.FLEET_COLLECTOR_FAMILY??'performance';
if(!['performance','domains','search','seo-audit','sitemap-inventory','ui-source','geo'].includes(family))throw new Error('Unknown collector family');
if(mode==='artifacts'&&(family!=='sitemap-inventory'||!receiptFile))throw new Error('Inventory artifact publication needs a receipt file');
const method = mode === 'targets' ? 'GET' : 'POST';
const path = `/_internal/fleet-collectors/${family}/${mode}`;
const audience = `${origin}${path}#${method}`;
let tokenUrl;
try { tokenUrl = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL); } catch { throw new Error('GitHub OIDC token endpoint is unavailable'); }
if (tokenUrl.protocol !== 'https:' || !tokenUrl.hostname.endsWith('.actions.githubusercontent.com') || tokenUrl.username || tokenUrl.password) {
  throw new Error('GitHub OIDC token endpoint is unavailable');
}
tokenUrl.searchParams.set('audience', audience);
const tokenResponse = await fetch(tokenUrl, { redirect: 'error', headers: {
  authorization: `Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`,
}, signal: AbortSignal.timeout(30_000) });
if (!tokenResponse.ok) throw new Error('GitHub OIDC token acquisition failed');
const token = (await tokenResponse.json()).value;
if (typeof token !== 'string' || token.length > 16 * 1024) throw new Error('Invalid OIDC assertion');
const body=mode==='targets'?undefined:await readFile(file);
if(body&&body.length>(mode==='artifacts'?16*1024*1024:512*1024)) throw new Error('Collector observations exceed the upload limit');
const response = await fetch(`${origin}${path}`, { method, body, redirect: 'error', signal: AbortSignal.timeout(30_000), headers: {
  authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}),
} });
if (!response.ok) throw new Error(`Collector exchange failed (HTTP ${response.status})`);
if (mode === 'targets') {
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 256 * 1024) { await reader.cancel(); throw new Error('Collector targets exceed the download limit'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  await writeFile(file, Buffer.concat(chunks), { mode: 0o600, flag: 'wx' });
}

if(mode==='artifacts'){const receipt=await response.json();if(!/^[a-f0-9]{64}$/.test(receipt?.digest??''))throw new Error('Invalid artifact publication receipt');await writeFile(receiptFile,JSON.stringify(receipt),{mode:0o600,flag:'wx'});}

if(mode==='observations'&&family==='geo'){
  const receipt=await response.json();
  const requested=JSON.parse(body.toString('utf8'));
  if(!['freeserp-global','tavily-search','tavily-search-v2','tavily-search-v3'].includes(receipt?.source)||receipt.source!==requested.source||!(/^[a-f0-9]{64}$/u.test(receipt.digest))||receipt.expected!==44||!Number.isSafeInteger(receipt.observations)||receipt.observations<0||receipt.observations>44)throw Error('Invalid GEO publication receipt');
  if(receipt.source==='tavily-search-v3'&&(!Number.isSafeInteger(receipt.repositoryIdentityRequests)||receipt.repositoryIdentityRequests<0||receipt.repositoryIdentityRequests>22||receipt.repositoryIdentityRequests!==requested.observations.reduce((total,row)=>total+row.repositoryIdentityRequests,0)))throw Error('Invalid GEO repository identity receipt');
  console.log(`GEO provider publication accepted: ${receipt.observations}/${receipt.expected} qualified queries`);
  if(receipt.observations===0)process.exitCode=2;
}
