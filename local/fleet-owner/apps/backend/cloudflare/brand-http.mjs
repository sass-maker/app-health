const byteLimit=2_000_000,requestLimit=16;
const clean=(value,limit)=>typeof value==='string'?value.replace(/\s+/gu,' ').trim().slice(0,limit):'';
const parseHttps=(value,{canonical=false}={})=>{
  const url=new URL(value);
  if(canonical)url.hash='';
  if(url.protocol!=='https:'||url.username||url.password||url.port||url.hash||url.href.length>12_000)throw Error('Approved public HTTPS source required');
  return url;
};
export function publicHostname(host){
  return /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/iu.test(host)&&!/(?:^|\.)(?:localhost|local|internal|invalid|example|test|onion|lan|home\.arpa)$/iu.test(host);
}
export function approvedBrandWebsite(value,project){
  const url=parseHttps(value,{canonical:true});
  let primary;try{primary=parseHttps(project?.websiteUrl,{canonical:true});}catch{throw Error('No approved canonical public website');}
  // The deployed global fetch API also blocks private/reserved DNS targets.
  // Reject IP literals and private/local hostnames before any fetch.
  if(!publicHostname(url.hostname)||/%(?:2f|5c|00|2e|25)/iu.test(url.pathname))throw Error('Website is outside the approved public project surface');
  let approved=primary.origin===url.origin&&publicHostname(primary.hostname)?primary:null;
  // A declared secondary hostname is an exact owner-approved origin. Never
  // widen a primary path-scoped website to its whole domain via the aliases.
  if(!approved&&url.origin!==primary.origin)for(const value of project.domains??[]){
    if(typeof value!=='string')continue;
    try{const alias=parseHttps(value.includes('://')?value:`https://${value}`,{canonical:true});if(publicHostname(alias.hostname)&&alias.origin===url.origin){approved=alias;break;}}catch{/* Ignore malformed catalog aliases. */}
  }
  if(!approved||url.search!==approved.search)throw Error('Website is outside the approved public project surface');
  const prefix=approved.pathname.replace(/\/$/u,'');
  if(prefix&&url.pathname!==prefix&&!url.pathname.startsWith(prefix+'/'))throw Error('Website is outside the approved project surface');
  return url;
}
function approvedCommunity(value){
  const url=parseHttps(value),path=url.pathname;
  if(url.origin==='https://hn.algolia.com'&&path==='/api/v1/search_by_date')return url;
  if(url.origin==='https://www.reddit.com'&&(/^\/(?:r\/[A-Za-z0-9_+]{2,160}\/)?search\.json$/u.test(path)||/^\/r\/[A-Za-z0-9_]{2,30}\/(?:about\.json|about\/rules\.json|new\.json)$/u.test(path)))return url;
  if(url.origin==='https://reddit-insights.highsignal.app'&&(path==='/api/snapshots/catalog'&&!url.search||/^\/api\/snapshots\/\d{4}-\d{2}-\d{2}\/[A-Za-z0-9_]{2,30}$/u.test(path)&&/^[a-f0-9]{12}$/i.test(url.searchParams.get('v')??'')&&url.searchParams.size===1))return url;
  throw Error('Community source is outside the approved collector endpoints');
}
function blocked(response){return Object.assign(Error('Public source unavailable'),{code:'upstream_blocked',status:response.status});}
export async function boundedBrandResponse(response,limit=byteLimit,signal){
  const declared=response.headers.get('content-length');
  if(declared&&(!/^\d+$/u.test(declared)||Number(declared)>limit)){void response.body?.cancel().catch(()=>{});throw Error('Source body exceeds limit');}
  if(!response.body)throw Error('Source body unavailable');
  const reader=response.body.getReader(),chunks=[];let bytes=0;
  const abort=()=>void reader.cancel().catch(()=>{});signal?.addEventListener('abort',abort,{once:true});
  try{if(signal?.aborted)throw new DOMException('Source timed out','AbortError');for(;;){const {value,done}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>limit)throw Error('Source body exceeds limit');chunks.push(value);}if(signal?.aborted)throw new DOMException('Source timed out','AbortError');}
  catch(error){void reader.cancel().catch(()=>{});throw error;}finally{signal?.removeEventListener('abort',abort);reader.releaseLock();}
  return new Uint8Array(Buffer.concat(chunks,bytes));
}
async function extractWebsite(body,base){
  let title='',description='',canonicalUrl=null,visible='',excluded=0,heading=null;
  const headings=[];
  const html=new HTMLRewriter()
    .on('script,style,noscript,template,svg',{element(element){excluded++;element.onEndTag(()=>{excluded=Math.max(0,excluded-1);});}})
    .on('title',{text(chunk){if(title.length<1000)title+=chunk.text;}})
    .on('meta[name="description"]',{element(element){if(!description)description=clean(element.getAttribute('content'),1000);}})
    .on('link[rel="canonical"]',{element(element){try{const url=new URL(element.getAttribute('href'),base);if(url.protocol==='https:'&&!url.username&&!url.password)canonicalUrl=url.href.slice(0,2000);}catch{}}})
    .on('h1,h2,h3',{element(element){heading={level:Number(element.tagName.slice(1)),text:''};const current=heading;element.onEndTag(()=>{if(current.text.trim()&&headings.length<20)headings.push({level:current.level,text:clean(current.text,500)});if(heading===current)heading=null;});},text(chunk){if(heading&&!excluded&&heading.text.length<1000)heading.text+=chunk.text;}})
    .on('body',{text(chunk){if(!excluded&&visible.length<64_000)visible+=' '+chunk.text;}});
  // The response stream is fully consumed for callbacks; no remote markup is rendered.
  const transformed=html.transform(new Response(body,{headers:{'content-type':'text/html; charset=utf-8'}}));
  await transformed.arrayBuffer();
  const text=clean(visible,64_000);
  if(!text)throw Error('No page evidence');
  return {title:clean(title,300),description,canonicalUrl,headings,text};
}
export function hostedBrandCollector(project,{fetchImpl=fetch,assertCurrent=()=>{},now=()=>new Date().toISOString(),allowed=async()=>true}={}){
  let requests=0,closed=false;
  const deadline=AbortSignal.timeout(150_000);
  return {
    async collect({url:value,extractor,transport}){
      if(closed||transport!=='http'||!['json','page'].includes(extractor)||requests>=requestLimit||deadline.aborted)throw Error('Source collection budget exhausted');
      assertCurrent();if(!await allowed())throw Error('Owner collection authorization changed');assertCurrent();
      const url=extractor==='page'?approvedBrandWebsite(value,project):approvedCommunity(value);
      const signal=AbortSignal.any([deadline,AbortSignal.timeout(10_000)]);
      const headers={accept:extractor==='json'?'application/json':'text/html,application/xhtml+xml','user-agent':'AppHealth/1.0 public source research'};
      let finalUrl=url,response;
      for(let redirects=0;;redirects++){
        if(finalUrl.origin==='https://www.reddit.com')throw Object.assign(Error('Reddit requires approved OAuth access'),{code:'upstream_blocked',providerPolicy:'approved-oauth-required'});
        assertCurrent();if(!await allowed()||signal.aborted||requests>=requestLimit)throw Error('Source collection budget exhausted or authorization changed');assertCurrent();
        requests++;response=await fetchImpl(finalUrl.href,{method:'GET',redirect:'manual',signal,headers});
        if(extractor!=='page'||![301,302,303,307,308].includes(response.status)||response.redirected)break;
        const location=response.headers.get('location');void response.body?.cancel().catch(()=>{});
        if(!location||redirects>=2)throw Error('Website redirect limit exceeded');
        finalUrl=approvedBrandWebsite(new URL(location,finalUrl).href,project);
      }
      if([401,403,429].includes(response.status)){void response.body?.cancel().catch(()=>{});throw blocked(response);}
      if(response.status!==200||response.redirected){void response.body?.cancel().catch(()=>{});throw Error('Public source unavailable or redirected');}
      const contentType=response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()??'';
      if(extractor==='json'&&!/^(?:application\/json|application\/[\w.+-]+\+json)$/u.test(contentType)||extractor==='page'&&!['text/html','application/xhtml+xml'].includes(contentType)){void response.body?.cancel().catch(()=>{});throw Error('Unexpected public source type');}
      const bytes=await boundedBrandResponse(response,byteLimit,signal);assertCurrent();if(!await allowed())throw Error('Owner collection authorization changed');assertCurrent();
      const data=extractor==='json'?JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)):await extractWebsite(bytes,finalUrl.href);
      const fetchedAt=now();return {sourceUrl:url.href,finalUrl:finalUrl.href,fetchedAt,checkedAt:fetchedAt,data};
    },
    async close(){closed=true;},
  };
}
