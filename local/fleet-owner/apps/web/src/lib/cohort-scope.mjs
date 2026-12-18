import { isCurrentProject, scopeOutcomeRows } from "./project-directory.mjs";

export function searchPeriodSummary(rows) {
  const measured=rows.filter(row=>Number.isFinite(Date.parse(row?.observedAt))
    && Number.isFinite(Date.parse(row.period?.start))&&Number.isFinite(Date.parse(row.period?.end))
    && [row.impressions,row.clicks,row.ctr,row.averagePosition].some(signal=>typeof signal?.value==='number'&&Number.isFinite(signal.value)));
  const period=measured.toSorted((left,right)=>Date.parse(right.observedAt)-Date.parse(left.observedAt))[0]?.period??null;
  const mixedPeriods=new Set(measured.map(row=>`${Date.parse(row.period.start)}:${Date.parse(row.period.end)}`)).size>1;
  return {period,mixedPeriods};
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
      return {...payload,rows,...(payload.family==='search'?{source:{...payload.source,...searchPeriodSummary(rows)}}:{})};
    } catch {
      reportScope("Scope unavailable · showing all recorded products; refresh to retry");
      return payload;
    }
  };
}
