import { requirementCompletion } from './readiness-model.mjs';
import { ABANDONED_RUN_FAILURE,isAbandonedRefreshReceipt } from './evidence-freshness.mjs';
import { canonicalTimestamp,selectDomainRatingSamples } from './measurement-contract.mjs';

export const LOCAL_MCP_ROUTE_ID = 'site-health-local-mcp-v1';
const LOCAL_MCP_ID = /^[a-z0-9][a-z0-9-]{0,79}$/u;
const LOCAL_MCP_PAGE_MAX = 50;
const LOCAL_MCP_OFFSET_MAX = 10_000;
const LOCAL_MCP_OPERATIONS = new Map([
  ['list_project_readiness', ['tool', 'query', 'limit', 'offset']],
  ['get_project_readiness', ['tool', 'project_id']],
  ['list_project_collections', ['tool', 'project_id', 'limit', 'offset']],
  ['list_domain_outcomes', ['tool', 'project_id', 'domain', 'limit', 'offset']],
]);

function localMcpScore(score = {}) {
  const output = {};
  for (const key of ['score', 'total', 'qualified', 'level', 'verified', 'assessed', 'applicable']) {
    if (Number.isFinite(score[key])) output[key] = score[key];
  }
  if (score.status !== undefined) {
    output.status = ['applicable', 'unknown', 'exempt', 'assessed', 'not-assessed'].includes(score.status) ? score.status : null;
  }
  return output;
}

function localMcpProject(project) {
  const scores = project?.scores ?? {};
  const coverage = project?.measurementCoverage ?? {};
  return {
    id: String(project?.id ?? '').slice(0, 80),
    name: String(project?.name ?? '').slice(0, 120),
    form: typeof project?.form === 'string' ? project.form.slice(0, 80) : null,
    platforms: Array.isArray(project?.platforms) ? project.platforms.filter((item) => typeof item === 'string').slice(0, 10).map((item) => item.slice(0, 80)) : [],
    priority: ['P0', 'P1', 'P2', 'P3', 'P4'].includes(project?.priority) ? project.priority : null,
    priorityApplicable: typeof project?.priorityApplicable === 'boolean' ? project.priorityApplicable : null,
    revision: Number.isSafeInteger(project?.revision) && project.revision >= 0 ? project.revision : null,
    updatedAt: typeof project?.updatedAt === 'string' ? project.updatedAt.slice(0, 40) : null,
    scores: {
      product: {
        effort: localMcpScore(scores.product?.effort),
        results: localMcpScore(scores.product?.results),
        measurementCompletion: project?.state?.applicability?.product?.state === 'exempt'
          ? null : requirementCompletion(project?.state?.checklist?.['product-measurement']),
      },
      growth: { effort: localMcpScore(scores.growth?.effort), results: localMcpScore(scores.growth?.results) },
    },
    measurementCoverage: Object.fromEntries(Object.entries(coverage)
      .filter(([key, value]) => ['current', 'stale', 'missing', 'invalid', 'retained', 'exempt'].includes(key) && Number.isSafeInteger(value) && value >= 0)),
  };
}

function requestedProjectFirst(values, projectId, getId = (value) => value) {
  const selected = [...values];
  const index = projectId ? selected.findIndex((value) => getId(value) === projectId) : -1;
  if (index > 0) selected.unshift(selected.splice(index, 1)[0]);
  return selected;
}

function localMcpCollection(collection, projectId) {
  return {
    id: typeof collection?.id === 'string' ? collection.id.slice(0, 100) : null,
    name: typeof collection?.name === 'string' ? collection.name.slice(0, 120) : null,
    rootDomain: typeof collection?.rootDomain === 'string' ? collection.rootDomain.slice(0, 253) : null,
    priority: ['P0', 'P1', 'P2', 'P3', 'P4'].includes(collection?.priority) ? collection.priority : null,
    projectIds: Array.isArray(collection?.projectIds)
      ? requestedProjectFirst(collection.projectIds.filter((id) => typeof id === 'string' && LOCAL_MCP_ID.test(id)), projectId).slice(0, 40)
      : [],
  };
}

function localMcpDomain(row, projectId) {
  const signal = row?.signal && typeof row.signal === 'object' ? row.signal : {};
  const projects = Array.isArray(row?.projects) ? requestedProjectFirst(row.projects, projectId, (project) => project?.projectId) : [];
  return {
    domain: typeof row?.domain === 'string' ? row.domain.slice(0, 253) : null,
    projects: projects.slice(0, 40).map((project) => ({
      id: typeof project?.projectId === 'string' ? project.projectId.slice(0, 80) : null,
      name: typeof project?.name === 'string' ? project.name.slice(0, 120) : null,
    })),
    provider: typeof row?.provider === 'string' ? row.provider.slice(0, 80) : null,
    status: ['fresh', 'stale', 'invalid', 'unavailable', 'retained', 'unknown', 'not-measured'].includes(row?.status) ? row.status : 'unknown',
    observedAt: typeof row?.observedAt === 'string' ? row.observedAt.slice(0, 40) : null,
    signal: {
      label: typeof signal.label === 'string' ? signal.label.slice(0, 100) : null,
      value: Number.isFinite(signal.value) ? signal.value : null,
      observedAt: typeof signal.observedAt === 'string' ? signal.observedAt.slice(0, 40) : null,
      series: Array.isArray(signal.series) ? signal.series.slice(-12).map((point) => ({
        observedAt: typeof point?.observedAt === 'string' ? point.observedAt.slice(0, 40) : null,
        value: Number.isFinite(point?.value) ? point.value : null,
      })) : [],
    },
  };
}

function localMcpPage(items, { limit, offset }, project = (item) => item) {
  const accessibleTotal = Math.min(items.length, LOCAL_MCP_OFFSET_MAX + 1);
  const selected = items.slice(offset, Math.min(offset + limit, accessibleTotal)).map(project);
  return {
    total: items.length, offset, limit,
    nextOffset: offset + selected.length < accessibleTotal ? offset + selected.length : null,
    truncated: items.length > accessibleTotal,
    items: selected,
  };
}

export function localMcpArgs(url) {
  const tool = url.searchParams.get('tool');
  const allowed = LOCAL_MCP_OPERATIONS.get(tool);
  if (!allowed) throw Object.assign(new Error('Unknown local MCP operation.'), { statusCode: 400 });
  if ([...url.searchParams.keys()].some((key) => !allowed.includes(key))
    || [...new Set(url.searchParams.keys())].some((key) => url.searchParams.getAll(key).length > 1)) {
    throw Object.assign(new Error('Invalid local MCP query parameters.'), { statusCode: 400 });
  }
  const projectId = url.searchParams.get('project_id') ?? undefined;
  if (projectId !== undefined && !LOCAL_MCP_ID.test(projectId)) throw Object.assign(new Error('Invalid local MCP project id.'), { statusCode: 400 });
  if (tool === 'get_project_readiness' && projectId === undefined) throw Object.assign(new Error('project_id is required.'), { statusCode: 400 });
  const query = url.searchParams.get('query') ?? undefined;
  const domain = url.searchParams.get('domain') ?? undefined;
  if (query !== undefined && query.length > 100) throw Object.assign(new Error('Invalid local MCP query.'), { statusCode: 400 });
  if (domain !== undefined && domain.length > 253) throw Object.assign(new Error('Invalid local MCP domain.'), { statusCode: 400 });
  const limit = Number(url.searchParams.get('limit') ?? 20);
  const offset = Number(url.searchParams.get('offset') ?? 0);
  if (tool !== 'get_project_readiness'
    && (!Number.isInteger(limit) || limit < 1 || limit > LOCAL_MCP_PAGE_MAX
      || !Number.isInteger(offset) || offset < 0 || offset > LOCAL_MCP_OFFSET_MAX)) {
    throw Object.assign(new Error('Invalid local MCP page bounds.'), { statusCode: 400 });
  }
  return { tool, projectId, query, domain, limit, offset };
}


export function mcpReadinessResult(full,args){
  if(args.tool==='get_project_readiness'){
    const project=full.projects.find(item=>item.id===args.projectId)??null;
    return {generatedAt:full.generatedAt,found:Boolean(project),project:project?localMcpProject(project):null};
  }
  const needle=(args.query??'').trim().toLocaleLowerCase();
  const filtered=full.projects.filter(project=>!needle||`${project.id} ${project.name}`.toLocaleLowerCase().includes(needle));
  return {generatedAt:full.generatedAt,...localMcpPage(filtered,args,project=>({...localMcpProject(project),...(needle?{queryMatched:true}:{})}))};
}

export function mcpCollectionsResult(collections,args){
  const filtered=collections.filter(collection=>!args.projectId||collection?.projectIds?.includes(args.projectId));
  return localMcpPage(filtered,args,collection=>localMcpCollection(collection,args.projectId));
}

export function mcpDomainResult(outcome,receipt,args,at){
  const normalizedDomain = args.domain?.trim().toLocaleLowerCase();
  const filtered = outcome.rows
    .filter((row) => !args.projectId || row?.projects?.some((project) => project?.projectId === args.projectId))
    .filter((row) => !normalizedDomain || String(row?.domain ?? '').toLocaleLowerCase() === normalizedDomain);
  const qualifiedRows = filtered.map((row) => {
    const sourceSignal = row?.signal && typeof row.signal === 'object' ? row.signal : null;
    const rawSamples = Array.isArray(sourceSignal?.series) && sourceSignal.series.length
      ? sourceSignal.series
      : sourceSignal && sourceSignal.value !== null && sourceSignal.value !== undefined
        ? [{ observedAt: sourceSignal.observedAt, value: sourceSignal.value }]
        : [];
    const samples = selectDomainRatingSamples(rawSamples, at);
    const latest = samples.at(-1) ?? null;
    if (!latest) {
      const notMeasured = row?.status === 'not-measured' && rawSamples.length === 0;
      return {
        measured: false,
        observedAt: null,
        sortAt: Number.NEGATIVE_INFINITY,
        sourceState: notMeasured ? 'not-measured' : 'invalid',
        row: {
          ...row,
          status: notMeasured ? 'not-measured' : 'invalid',
          observedAt: null,
          signal: sourceSignal ? { ...sourceSignal, value: null, observedAt: null, series: [] } : null,
        },
      };
    }
    const status = latest.state === 'current' ? 'fresh' : 'stale';
    const observation = latest.observedAt;
    return {
      measured: true,
      observedAt: observation,
      sortAt: Date.parse(observation),
      sourceState: status,
      row: {
        ...row,
        status,
        observedAt: observation,
        signal: {
          label: sourceSignal?.label ?? null,
          value: latest.value,
          observedAt: observation,
          series: samples.map((sample) => ({ observedAt: sample.observedAt, value: sample.value })),
        },
      },
    };
  });
  const measured = qualifiedRows.filter((entry) => entry.measured);
  const latestMeasurement = measured.reduce((latest, entry) => !latest || entry.sortAt > latest.sortAt ? entry : latest, null);
  const visibleRows = qualifiedRows
    .filter((entry) => entry.measured || entry.sourceState === 'not-measured')
    .sort((left, right) => left.sortAt - right.sortAt)
    .map((entry) => entry.row);
  const page = localMcpPage(visibleRows, args, (row) => localMcpDomain(row, args.projectId));
  const abandoned = isAbandonedRefreshReceipt(receipt, at)
    || (receipt?.state === 'failed' && receipt?.failure?.code === ABANDONED_RUN_FAILURE.code);
  return {
    family: 'domains', generatedAt: at,
    sourceStatus: {
      state: latestMeasurement?.sourceState === 'fresh' ? 'fresh' : 'stale',
      refreshState: abandoned ? 'failed' : ['running', 'succeeded', 'failed', 'unavailable'].includes(receipt?.state) ? receipt.state : 'unknown',
      ...(abandoned ? { refreshFailureCode: ABANDONED_RUN_FAILURE.code } : {}),
      cadence: outcome.source?.cadence ?? 'weekly',
      observedAt: latestMeasurement?.observedAt ?? null,
      refreshLastSuccessAt: canonicalTimestamp(receipt?.lastSuccessAt),
      resultCount: measured.length,
    },
    ...page,
  };
}
