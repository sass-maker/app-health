const namespace='http://www.sitemaps.org/schemas/sitemap/0.9';
const xmlNamespace='http://www.w3.org/XML/1998/namespace';
const xmlnsNamespace='http://www.w3.org/2000/xmlns/';
const protocolElements=new Set(['urlset','sitemapindex','url','sitemap','loc']);
const predefined={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'"};
const syntax=()=>{throw new Error('Invalid sitemap XML');};
function decode(value){
  if(!value.includes('&'))return value;
  return value.replace(/&(?:#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);|&/g,token=>{
    if(token==='&')syntax();
    const entity=token.slice(1,-1);
    if(Object.hasOwn(predefined,entity))return predefined[entity];
    const point=entity.startsWith('#x')?Number.parseInt(entity.slice(2),16):Number.parseInt(entity.slice(1),10);
    if(!Number.isSafeInteger(point)||point>0x10ffff||point>=0xd800&&point<=0xdfff||point<32&&![9,10,13].includes(point)||[0xfffe,0xffff].includes(point))syntax();
    return String.fromCodePoint(point);
  });
}

// A single forward scan over a byte-bounded XML document. DTDs and external
// entities are refused. Only direct protocol entries contribute page URLs;
// extension descendants (image:loc, video:loc, etc.) are never page locations.
export function parseSitemapXml(xml,{signal,deadline=Infinity}={}){
  if(typeof xml!=='string'||/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/u.test(xml))syntax();
  const names=/[A-Za-z_][A-Za-z0-9_.-]*(?::[A-Za-z_][A-Za-z0-9_.-]*)?/y,whitespace=/[ \t\r\n]*/y;
  const stack=[],locations=[];
  let index=xml.charCodeAt(0)===0xfeff?1:0,root=null,rootClosed=false,tokens=0;
  const check=()=>{signal?.throwIfAborted();if(Date.now()>deadline)throw new Error('Sitemap parsing deadline exceeded');};
  const skip=()=>{whitespace.lastIndex=index;index+=whitespace.exec(xml)[0].length;};
  const name=()=>{names.lastIndex=index;const match=names.exec(xml);if(!match)syntax();index=names.lastIndex;return match[0];};
  const expanded=(qualified,ns,attribute=false)=>{
    const colon=qualified.indexOf(':');if(colon<0)return {local:qualified,uri:attribute?'':ns['']??''};
    const prefix=qualified.slice(0,colon),uri=ns[prefix];if(!uri)syntax();return {local:qualified.slice(colon+1),uri};
  };
  const append=(value,cdata=false)=>{
    if(!cdata&&value.includes(']]>'))syntax();
    const parent=stack.at(-1),text=cdata?value:decode(value);
    if(parent?.location){parent.text+=text;if(parent.text.length>4096)syntax();}
    else if(!parent||parent.root||parent.entry){if(text.trim())syntax();}
  };
  const close=qualified=>{
    const frame=stack.pop();if(!frame||frame.name!==qualified)syntax();
    if(frame.location){const text=frame.text.trim();if(!text||text.length>2048||/\s/u.test(text))syntax();const entry=stack.at(-1);if(entry.loc!==null)syntax();entry.loc=text;}
    if(frame.entry){if(frame.loc===null)syntax();locations.push(frame.loc);}
    if(frame.root)rootClosed=true;
  };
  check();
  while(index<xml.length){
    if(++tokens>500_000)throw new Error('Sitemap XML work limit exceeded');
    if(tokens%256===0)check();
    if(xml[index]!=='<'){const end=xml.indexOf('<',index);append(xml.slice(index,end<0?xml.length:end));index=end<0?xml.length:end;continue;}
    if(xml.startsWith('<!--',index)){const end=xml.indexOf('-->',index+4);if(end<0||xml.slice(index+4,end).includes('--'))syntax();index=end+3;continue;}
    if(xml.startsWith('<?',index)){
      const end=xml.indexOf('?>',index+2);if(end<0)syntax();
      const value=xml.slice(index+2,end),target=value.match(/^[A-Za-z_][A-Za-z0-9_.:-]*(?=\s|$)/u)?.[0];if(!target)syntax();
      if(target.toLowerCase()==='xml'){
        const declaration=value.match(/^xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:"1\.0"|'1\.0')(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(?:"([A-Za-z][A-Za-z0-9._-]*)"|'([A-Za-z][A-Za-z0-9._-]*)'))?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:"(?:yes|no)"|'(?:yes|no)'))?[ \t\r\n]*$/u);
        if(!declaration||root||index>(xml.charCodeAt(0)===0xfeff?1:0)||(declaration[1]??declaration[2]??'UTF-8').toLowerCase()!=='utf-8')syntax();
      }
      index=end+2;continue;
    }
    if(xml.startsWith('<![CDATA[',index)){const end=xml.indexOf(']]>',index+9);if(end<0||!stack.length)syntax();append(xml.slice(index+9,end),true);index=end+3;continue;}
    if(xml.startsWith('</',index)){index+=2;const qualified=name();skip();if(xml[index++]!=='>')syntax();close(qualified);continue;}
    if(xml.startsWith('<!',index)||rootClosed||stack.length>=64)syntax();
    index++;const qualified=name(),attributes=new Map();let selfClosing=false;
    while(index<xml.length){
      const previous=index;skip();
      if(xml[index]==='>'){index++;break;}
      if(xml.startsWith('/>',index)){index+=2;selfClosing=true;break;}
      if(index===previous||attributes.size>=128)syntax();
      const attr=name();skip();if(xml[index++]!=='='||attributes.has(attr))syntax();skip();
      const quote=xml[index++];if(quote!=='"'&&quote!=="'")syntax();const end=xml.indexOf(quote,index);if(end<0)syntax();
      const value=xml.slice(index,end);if(value.includes('<'))syntax();attributes.set(attr,decode(value));index=end+1;
    }
    const parent=stack.at(-1),ns=Object.create(parent?.ns??null);if(!parent)ns.xml=xmlNamespace;
    for(const [attr,value] of attributes){
      if(attr==='xmlns'){if(value===xmlNamespace||value===xmlnsNamespace)syntax();ns['']=value;}
      else if(attr.startsWith('xmlns:')){const prefix=attr.slice(6);if(!value||prefix==='xmlns'||value===xmlnsNamespace||(prefix==='xml')!==(value===xmlNamespace))syntax();Object.defineProperty(ns,prefix,{value,enumerable:true});}
    }
    const attrNames=new Set();for(const attr of attributes.keys())if(attr!=='xmlns'&&!attr.startsWith('xmlns:')){const {uri,local}=expanded(attr,ns,true),key=`${uri}\0${local}`;if(attrNames.has(key))syntax();attrNames.add(key);}
    const element=expanded(qualified,ns),frame={name:qualified,ns};
    if(!root){if(!['urlset','sitemapindex'].includes(element.local)||!['',namespace].includes(element.uri))syntax();root=element;frame.root=true;}
    else if(parent?.root&&element.uri===root.uri){if(element.local!==(root.local==='urlset'?'url':'sitemap'))syntax();frame.entry=true;frame.loc=null;}
    else if(parent?.entry&&element.uri===root.uri&&element.local==='loc'){frame.location=true;frame.text='';}
    else if(parent?.location||protocolElements.has(element.local)&&(['',namespace].includes(element.uri)||parent?.root||parent?.entry))syntax();
    stack.push(frame);if(selfClosing)close(qualified);
  }
  check();if(!root||!rootClosed||stack.length)syntax();
  return {isIndex:root.local==='sitemapindex',locations};
}
