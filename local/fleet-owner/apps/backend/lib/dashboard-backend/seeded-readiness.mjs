import { canonicalTimestamp,CLOCK_TOLERANCE_MS } from './measurement-contract.mjs';
import { canonicalJson } from '../store-snapshot.mjs';

const browserSource='app-health.browser-report';
const browserMetrics=new Set(['monthly-browser-proxy','high-intent-events']);
const text=value=>typeof value==='string'&&value.trim().length>0;
const identity=row=>`${row.projectId}\0${row.source}\0${row.id}`;
const time=row=>canonicalTimestamp(row.observedAt)?Date.parse(row.observedAt):null;

// Keep the source artifact intact; only qualified latest readings enter the live projection.
export function qualifiedSeededReadiness(rows,{strict=false}={}){
  if(!Array.isArray(rows)){if(strict)throw new Error('Invalid hosted runtime evidence payload');return [];}
  const other=[],browser=new Map(),conflicts=new Set();
  for(const row of rows){
    if(!row||!text(row.projectId)||!text(row.source)||!text(row.id)||(row.source===browserSource&&!browserMetrics.has(row.id))){
      if(strict)throw new Error('Invalid hosted runtime evidence payload');continue;
    }
    if(row.source!==browserSource){other.push(row);continue;}
    // A producer can explicitly report an invalid evaluation window. Retain it
    // in the immutable seed artifact but never select it as an observation.
    if(row.status==='invalid')continue;
    const observedAt=time(row),validTime=observedAt!==null&&observedAt<=Date.now()+CLOCK_TOLERANCE_MS;
    const unknown=row.value===null&&(row.observedAt===null||validTime&&(row.qualification==='unknown'||['unknown','retained','failed','unmapped'].includes(row.status)));
    const valid=unknown||Number.isSafeInteger(row.value)&&row.value>=0&&validTime;
    if(!valid){if(strict)throw new Error('Invalid hosted runtime evidence payload');continue;}
    const key=`${identity(row)}\0${observedAt??'unknown'}`;
    if(browser.has(key)&&canonicalJson(browser.get(key))!==canonicalJson(row)){
      if(strict)throw new Error('Conflicting seeded browser metric identity');conflicts.add(key);
    }else browser.set(key,row);
  }
  const latest=new Map();
  for(const [key,row] of browser){
    if(conflicts.has(key))continue;
    const id=identity(row),previous=latest.get(id);
    if(!previous||(time(row)??-Infinity)>(time(previous)??-Infinity))latest.set(id,row);
  }
  return [...other,...latest.values()];
}
