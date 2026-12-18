import { EVIDENCE_POLICIES } from '../../../backend/lib/dashboard-backend/evidence-freshness.mjs';
import { isCurrentProject, scopeOutcomeRows } from "./project-directory.mjs";

function measuredSearch(rows,now=Date.now()) {
  return rows.filter(row=>Number.isFinite(Date.parse(row?.observedAt))&&Date.parse(row.observedAt)<=now+5*60_000
    &&Number.isFinite(Date.parse(row.period?.start))&&Number.isFinite(Date.parse(row.period?.end))
    &&[row.impressions,row.clicks,row.ctr,row.averagePosition].some(signal=>typeof signal?.value==='number'&&Number.isFinite(signal.value)));
}
export function searchPeriodSummary(rows) {
  const measured=measuredSearch(rows);
  const period=measured.toSorted((left,right)=>Date.parse(right.observedAt)-Date.parse(left.observedAt))[0]?.period??null;
  const mixedPeriods=new Set(measured.map(row=>`${Date.parse(row.period.start)}:${Date.parse(row.period.end)}`)).size>1;
  return {period,mixedPeriods};
}
function searchCohortSource(source={},rows){
  const now=Date.now();
  const measured=measuredSearch(rows,now);
  const observedAt=measured.toSorted((left,right)=>Date.parse(right.observedAt)-Date.parse(left.observedAt))[0]?.observedAt??null;
  const freshUntil=observedAt?new Date(Date.parse(observedAt)+EVIDENCE_POLICIES.search.maximumAgeMs).toISOString():null;
  const cohortState=freshUntil&&Date.parse(freshUntil)>=now?'fresh':'stale';
  const state=['refreshing','failed','unavailable'].includes(source.state)?source.state:cohortState;
  return {...source,...searchPeriodSummary(rows),observedAt,freshUntil,state,portfolioState:source.state,
    portfolioLastSuccessAt:source.lastSuccessAt,lastSuccessAt:observedAt,resultCount:measured.length};
}

// Share successful inventory loads, but let a later request recover after failure.
export function createOutcomeScope(loadProjects, reportScope) {
  let pending;
  const projects = () => pending ??= Promise.resolve().then(loadProjects).catch((error) => {
    pending = undefined;
    throw error;
  });
  return async (payload, includeInactive = false) => {
    try {
      const inventory = await projects();
      reportScope(`${inventory.filter(isCurrentProject).length} current products · primary and active`);
      const rows=scopeOutcomeRows(payload.rows,inventory,includeInactive);
      return {...payload,rows,...(payload.family==='search'?{source:searchCohortSource(payload.source,rows)}:{})};
    } catch {
      reportScope("Scope unavailable · showing all recorded products; refresh to retry");
      return payload;
    }
  };
}
