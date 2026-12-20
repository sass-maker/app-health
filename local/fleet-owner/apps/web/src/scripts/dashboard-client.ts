import { createUiControl } from '@saas-maker/ui/lib/dom-controls';
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import ProjectsDirectory from "../features/projects/projects-directory";
import EvidenceTable, { type EvidenceColumn } from "../components/EvidenceTable";
import { numericEvidence } from "../lib/evidence-table.mjs";
import { productAiLabel, productAiEvidenceLabel } from "../lib/product-ai.mjs";
import { evidenceStateLabel, refreshAttemptLabel } from "../lib/evidence-labels.mjs";
import { downloadLocalUsageBundle, startLocalUsageTracking } from "../lib/local-usage.mjs";
import { dashboardApi } from "../lib/dashboard-api.mjs";
import { submitIndexFollowup } from "../lib/index-followup-form.mjs";
import { ownerWorkspaceHosted,ownerWorkspaceReadOnly } from "../lib/owner-workspace";
import { createOutcomeScope, searchPeriodSummary } from "../lib/cohort-scope.mjs";
import { bindProjectDisclosureCount, updateProjectResultCount } from "../lib/project-disclosure.mjs";
import {
  inactiveProjectState,
  loadProjectDirectory,
  isCurrentProject,
  matchesProjectFilters,
  partitionProjects,
  projectSharingLabel,
  projectAudiencePriorityLabel,
  projectPriorityLabel,
  projectTypeLabel,
} from "../lib/project-directory.mjs";

type JsonRecord = Record<string, any>;

const base = document.querySelector<HTMLMetaElement>('meta[name="dashboard-api-base"]')?.content ?? "/api/dashboard";
const date = new Intl.DateTimeFormat("en", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "Asia/Kolkata",
});
const shortDate = new Intl.DateTimeFormat("en", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

function element<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Record<string, string> = {},
  children: Array<Node | string | null | undefined> = [],
) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (key === "class") node.className = value;
    else node.setAttribute(key, value);
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    node.append(child instanceof Node ? child : document.createTextNode(child));
  }
  return node;
}

function formatted(value?: string | null) {
  return value && Number.isFinite(Date.parse(value)) ? date.format(new Date(value)) : "Not measured";
}

function age(value?: string | null) {
  if (!value || !Number.isFinite(Date.parse(value))) return "No observation";
  const days = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 86_400_000));
  if (days === 0) return "Observed today";
  return `${days}d old`;
}

function reportingPeriod(period?: JsonRecord | null) {
  const start = period?.start;
  const end = period?.end;
  if (!start || !end || !Number.isFinite(Date.parse(start)) || !Number.isFinite(Date.parse(end))) {
    return "Reporting period unavailable";
  }
  const inclusiveDays = Math.max(1, Math.floor((Date.parse(end) - Date.parse(start)) / 86_400_000) + 1);
  return `${shortDate.format(new Date(start))} – ${shortDate.format(new Date(end))} · ${inclusiveDays} days`;
}

function safeSearchConsoleUrl(value?: string | null) {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" && url.hostname === "search.google.com" ? url.href : null;
  } catch {
    return null;
  }
}

function state(value?: string | null) {
  const label = value || "not-measured";
  return element("span", { class: `state ${label}` }, [label.replaceAll("-", " ")]);
}

function lifecycleLabel(lifecycle: unknown): string {
  if (lifecycle && typeof lifecycle === "object" && "status" in lifecycle) {
    return (lifecycle as { status: string }).status;
  }
  return typeof lifecycle === "string" ? lifecycle : "unknown";
}

// A dash reads as "nothing here" for both an unmeasured surface and a measured zero. Naming the
// absence keeps the two apart on every page that renders a signal.
function value(signal?: JsonRecord | null, suffix = "") {
  return signalValue(signal, suffix);
}

const scopedView = ["domains", "search", "ai-awareness", "performance"].includes(document.body.dataset.dashboardView ?? "");
const includeInactive = new URLSearchParams(window.location.search).get("scope") === "all";
const scopeOutcome = createOutcomeScope(
  () => dashboardApi(base, "/v1/projects"),
  (message: string) => {
    const label = document.querySelector<HTMLElement>("[data-cohort-count]");
    if (label) label.textContent = message;
  },
);
async function api(path: string, options?: RequestInit) {
  const payload = await dashboardApi(base, path, options);
  if (scopedView && path.startsWith("/v1/outcomes/") && Array.isArray(payload.rows)) {
    return scopeOutcome(payload, includeInactive);
  }
  return payload;
}
const cohortSelect = document.querySelector<HTMLSelectElement>("[data-cohort-select]");
if (cohortSelect) {
  cohortSelect.value = includeInactive ? "all" : "active";
  cohortSelect.addEventListener("change", () => {
    const url = new URL(window.location.href);
    url.searchParams.set("scope", cohortSelect.value);
    window.location.assign(url);
  });
}

async function optionalOutcome(path: string) {
  try {
    return await api(path);
  } catch {
    return { generatedAt: null, rows: [], unavailable: true };
  }
}

async function optionalCapabilities() {
  try {
    return await api("/v1/capabilities");
  } catch {
    return {
      skills: [],
      sources: {
        skills: {
          state: "unavailable",
          reason: "The skill catalog is unavailable; project inventory remains available.",
        },
      },
      unavailable: true,
    };
  }
}

function empty(message: string) {
  return element("div", { class: "empty-state" }, [
    element("strong", {}, [message]),
    element("span", {}, ["The view will update when its provider returns evidence."]),
  ]);
}

const evidenceRoots = new WeakMap<HTMLElement, Root>();

function replace(slot: string, content: Node) {
  const target = document.querySelector<HTMLElement>(`[data-dashboard-slot="${slot}"]`);
  if (!target) return;
  target.className = "";
  target.removeAttribute("aria-busy");
  evidenceRoots.get(target)?.unmount();
  evidenceRoots.delete(target);
  target.replaceChildren(content);
}

function projectHref(id: string) {
  return `/projects/${id === "fleet-workspace" ? "dashboard" : id}`;
}

function catalogProjectId(id?: string) {
  return id === "dashboard" ? "fleet-workspace" : id;
}

const attentionStates = new Set([
  "failed",
  "needs-work",
  "stale",
  "zero-impressions",
  "failing",
  "unreachable",
  "absent",
]);

function signalValue(signal?: JsonRecord | null, suffix = "") {
  const numeric = numericEvidence(signal?.value);
  return numeric !== null
    ? `${numeric.toLocaleString("en", { maximumFractionDigits: 1 })}${suffix}`
    : "Not measured";
}

function signalTime(...signals: Array<JsonRecord | null | undefined>) {
  return signals.find((signal) => signal?.observedAt)?.observedAt ?? null;
}

function latestTime(...timestamps: Array<string | null | undefined>) {
  return timestamps
    .filter((timestamp): timestamp is string => typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp)))
    .sort((left, right) => Date.parse(right) - Date.parse(left))[0] ?? null;
}

function sourceStatus(payload: JsonRecord, status?: string | null) {
  return payload?.unavailable ? "unavailable" : status ?? "not-measured";
}

function sourceValue(payload: JsonRecord, measured: string) {
  return payload?.unavailable ? "Provider unavailable" : measured;
}

function clarityValue(value: unknown, suffix = "") {
  if (value === null || value === undefined || value === "") return "Not measured";
  const numeric = Number(value);
  return Number.isFinite(numeric)
    ? `${numeric.toLocaleString("en", { maximumFractionDigits: 2 })}${suffix}`
    : "Not measured";
}

function clarityProviderState(value: unknown) {
  if (value === "provider-verified") return "Verified by reread";
  if (value === "provider-audited") return "Fully accounted";
  if (value === "partially-verified") return "Partially verified";
  if (value === "not-applicable") return "Not applicable";
  return "Unverified";
}

function projectOutcomes(projectId: string, payloads: JsonRecord) {
  return {
    domains: payloads.domains?.rows?.find((row: JsonRecord) =>
      row.projects?.some((item: JsonRecord) => item.projectId === projectId)),
    search: payloads.search?.rows?.find((row: JsonRecord) => row.projectId === projectId),
    awareness: payloads.awareness?.rows?.find((row: JsonRecord) => row.projectId === projectId),
    performance: payloads.performance?.rows?.find((row: JsonRecord) => row.projectId === projectId),
  };
}

function projectEvidence(projectId: string, payloads: JsonRecord) {
  const outcomes = projectOutcomes(projectId, payloads);
  return [
    {
      id: "domains",
      label: "Ahrefs Domain Rating",
      status: sourceStatus(payloads.domains, outcomes.domains?.status),
      value: sourceValue(payloads.domains, signalValue(outcomes.domains?.signal)),
      observedAt: signalTime(outcomes.domains?.signal),
    },
    {
      id: "performance",
      label: "Performance",
      status: sourceStatus(payloads.performance, outcomes.performance?.status),
      value: sourceValue(payloads.performance, Number.isFinite(Number(outcomes.performance?.psi?.value))
        ? `PSI ${outcomes.performance.psi.value}`
        : "Not measured"),
      observedAt: signalTime(outcomes.performance?.psi, outcomes.performance?.lcp),
    },
    {
      id: "search",
      label: "Search",
      status: sourceStatus(payloads.search, outcomes.search?.status),
      value: sourceValue(payloads.search, Number.isFinite(Number(outcomes.search?.impressions?.value))
        ? `${outcomes.search.impressions.value} ${Number(outcomes.search.impressions.value) === 1 ? "impression" : "impressions"}`
        : "Not measured"),
      observedAt: signalTime(outcomes.search?.impressions, outcomes.search?.clicks),
    },
    {
      id: "awareness",
      label: "AI awareness",
      status: sourceStatus(payloads.awareness, outcomes.awareness?.status),
      value: sourceValue(payloads.awareness, Number.isFinite(Number(outcomes.awareness?.recommendation?.value))
        ? `${outcomes.awareness.recommendation.value}% recommended`
        : "Not measured"),
      observedAt: signalTime(outcomes.awareness?.recommendation, outcomes.awareness?.mention),
    },
  ];
}

function evidenceCell(item: JsonRecord) {
  return element("div", { class: "evidence-cell" }, [
    element("span", { class: "evidence-cell__label" }, [item.label]),
    element("strong", {}, [item.value]),
    element("div", { class: "evidence-cell__meta" }, [
      state(item.status),
      element("small", { title: formatted(item.observedAt) }, [item.status === "unavailable" ? "Provider unavailable" : age(item.observedAt)]),
    ]),
  ]);
}

function metricGrid(items: Array<{ label: string; value: string; detail?: string }>) {
  return element("dl", { class: "outcome-metric-grid" }, items.map((item) =>
    element("div", { class: `outcome-metric${/^(?:[$~≥+-]?\d|—$)/.test(item.value) ? "" : " outcome-metric--text"}` }, [
      element("dt", {}, [item.label]),
      element("dd", {}, [item.value]),
      item.detail ? element("small", {}, [item.detail]) : null,
    ])));
}

function searchTrend(signal?: JsonRecord | null) {
  const series = (signal?.series ?? [])
    .filter((point: JsonRecord) => Number.isFinite(Number(point?.value)) && Number.isFinite(Date.parse(point?.observedAt)))
    .slice(-30);
  const figure = element("figure", { class: "search-trend" }, [
    element("div", { class: "search-trend__head" }, [
      element("strong", {}, ["Daily impressions"]),
      element("span", {}, [`${series.length} Google days`]),
    ]),
  ]);
  if (series.length < 2) {
    figure.append(element("div", { class: "search-trend__empty" }, ["Daily graph pending the next Google collection; aggregate snapshots are not graphed as traffic."]));
    return figure;
  }

  const width = 320;
  const height = 84;
  const padding = 8;
  const values = series.map((point: JsonRecord) => Number(point.value));
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const range = maximum - minimum || 1;
  const points = series.map((point: JsonRecord, index: number) => {
    const x = padding + (index / (series.length - 1)) * (width - padding * 2);
    const y = height - padding - ((Number(point.value) - minimum) / range) * (height - padding * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");
  const svg = document.createElementNS(SVG_NAMESPACE, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("preserveAspectRatio", "none");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `Search impressions changed from ${values[0]} to ${values.at(-1)} across ${series.length} collected snapshots.`);
  const baseline = document.createElementNS(SVG_NAMESPACE, "line");
  baseline.setAttribute("x1", String(padding));
  baseline.setAttribute("x2", String(width - padding));
  baseline.setAttribute("y1", String(height - padding));
  baseline.setAttribute("y2", String(height - padding));
  baseline.setAttribute("class", "search-trend__baseline");
  const line = document.createElementNS(SVG_NAMESPACE, "polyline");
  line.setAttribute("points", points);
  line.setAttribute("class", "search-trend__line");
  svg.append(baseline, line);
  figure.append(
    svg,
    element("figcaption", {}, [
      element("span", {}, [shortDate.format(new Date(series[0].observedAt))]),
      element("span", {}, [`${values[0].toLocaleString("en")} → ${values.at(-1)?.toLocaleString("en")}`]),
      element("span", {}, [shortDate.format(new Date(series.at(-1).observedAt))]),
    ]),
  );
  return figure;
}

function searchKeywordVisibility(row: JsonRecord) {
  const terms: JsonRecord[] = row.searchTerms ?? [];
  const sample = row.searchTermSample;
  const sampleNote = sample
    ? `${sample.retainedRows} retained from ${sample.returnedRows} returned query/page rows. ${sample.rowLimitReached ? "Provider row limit reached. " : ""}Selected by clicks and impressions; Google omits some queries.`
    : "Sample coverage unavailable for this collection; Google omits some queries.";
  const number = (entry: unknown, suffix = "") => Number.isFinite(Number(entry))
    ? `${Number(entry).toLocaleString("en", { maximumFractionDigits: 1 })}${suffix}` : "Unavailable";
  const landing = (term: JsonRecord) => {
    try {
      const url = new URL(term.landingPage);
      if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
      return element("a", { href: url.href, target: "_blank", rel: "noreferrer" }, [url.pathname + url.search]);
    } catch { return null; }
  };
  return createUiControl("details", { class: "search-keywords" }, [
    createUiControl("summary", {}, [`Keyword visibility · ${terms.length} query/page rows`]),
    element("div", { class: "disclosure-content" }, [
      element("p", { class: "measurement-boundary-note" }, [sampleNote]),
      ...(sample?.excludedDiagnosticRows ? [element("p", { class: "measurement-boundary-note" }, [`${sample.excludedDiagnosticRows} site: diagnostic query/page rows (${sample.diagnosticImpressions} impressions) excluded from this opportunity list. Returned named query rows account for ${sample.returnedQueryImpressions} impressions; aggregate totals include additional unclassified searches. Raw totals are retained; they do not establish buyer intent.`])] : []),
      terms.length
        ? element("div", { class: "search-keywords__scroll", tabindex: "0", "aria-label": "Search keywords and landing pages" }, [
            createUiControl("table", {}, [
              createUiControl("caption", { class: "sr-only" }, ["Observed Google queries and their landing pages"]),
              createUiControl("thead", {}, [createUiControl("tr", {}, ["Keyword / page", "Impressions", "Clicks", "CTR", "Position"].map((label) => createUiControl("th", { scope: "col" }, [label])))]),
              createUiControl("tbody", {}, terms.map((term) => createUiControl("tr", {}, [
                createUiControl("th", { scope: "row" }, [element("strong", {}, [term.query]), landing(term) ?? element("small", {}, ["Landing page unavailable"])]),
                createUiControl("td", {}, [number(term.impressions)]),
                createUiControl("td", {}, [number(term.clicks)]),
                createUiControl("td", {}, [number(term.ctr, "%")]),
                createUiControl("td", {}, [number(term.position)]),
              ]))),
            ]),
          ])
        : element("p", { class: "measurement-boundary-note" }, ["No query/page rows were retained. This does not establish that the site has no keyword visibility."]),
    ]),
  ]);
}

function searchIndexStatus(row: JsonRecord) {
  const inspection = row.indexInspection;
  const label = row.pathScoped ? "Landing index" : "Root index";
  return element("p", { class: "search-index-status" }, [
    inspection
      ? `${label}: ${String(inspection.state).replaceAll("-", " ")} · ${inspection.coverageState ?? inspection.failureReason ?? "Coverage detail unavailable"}${inspection.lastCrawlTime ? ` · last crawled ${formatted(inspection.lastCrawlTime)}` : ""}`
      : `${label}: not inspected`,
  ]);
}

function searchScopeHistory(row: JsonRecord) {
  const scopes: JsonRecord[] = row.retainedScopes ?? [];
  if (!scopes.length) return null;
  return createUiControl("details", { class: "search-keywords" }, [
    createUiControl("summary", {}, [`Other scope history · ${scopes.length}`]),
    element("div", { class: "disclosure-content" }, [
      element("p", { class: "measurement-boundary-note" }, ["Other scopes are retained separately. Their totals are excluded from the current series; a change in scope does not establish growth."]),
      ...scopes.map(scope => element("p", { class: "measurement-boundary-note" }, [
        `${scope.surfaceUrl ?? scope.scope} · ${scope.impressions ?? "Unavailable"} impressions · ${scope.clicks ?? "Unavailable"} clicks · collected ${formatted(scope.observedAt)}`,
      ])),
    ]),
  ]);
}

function searchResult(row: JsonRecord) {
  const providerUrl = safeSearchConsoleUrl(row.providerUrl);
  const previous = new Map<string, number | null>((row.previousPeriod?.metrics ?? []).map((metric: JsonRecord) => [String(metric.label), numericEvidence(metric.value)]));
  const comparison = (label: string, current?: JsonRecord | null) => {
    const before = previous.get(label);
    const after = numericEvidence(current?.value);
    if (typeof before !== "number" || typeof after !== "number") return "Previous period unavailable";
    const delta = after - before;
    const sign = delta > 0 ? "+" : "";
    return `Previous ${before.toLocaleString("en", { maximumFractionDigits: 1 })} · ${sign}${delta.toLocaleString("en", { maximumFractionDigits: 1 })}`;
  };
  return element("article", { class: "search-result" }, [
    element("header", { class: "search-result__head" }, [
      element("div", {}, [
        element("span", {}, [row.domain ?? "Google Search property"]),
        element("h2", {}, [row.name ?? row.projectName ?? row.projectId]),
        element("small", {}, [`Google reporting window: ${reportingPeriod(row.period)}`]),
      ]),
      state(row.status),
    ]),
    ...(row.surfaceUrl ? [element("p", { class: "measurement-boundary-note" }, [
      `Current surface: ${row.surfaceUrl}${row.pathScoped ? " · Search totals cover this path and its descendants." : ""}`,
    ])] : []),
    element("div", { class: "search-result__summary" }, [
      metricGrid([
        { label: "Impressions", value: value(row.impressions), detail: comparison("Search impressions", row.impressions) },
        { label: "Clicks", value: value(row.clicks), detail: comparison("Search clicks", row.clicks) },
        { label: "CTR", value: value(row.ctr, "%"), detail: comparison("Search CTR", row.ctr) },
        { label: "Position", value: value(row.averagePosition), detail: comparison("Search average position", row.averagePosition) },
      ]),
    ]),
    createUiControl("details", { class: "search-result__details" }, [
      createUiControl("summary", {}, ["Trend, indexing and keyword evidence"]),
      element("div", { class: "disclosure-content" }, [
        searchTrend(row.impressions),
        searchIndexStatus(row),
        searchKeywordVisibility(row),
        ...[searchScopeHistory(row)].filter(Boolean),
      ]),
    ]),
    element("footer", {}, [
      element("span", {}, [`Collected ${formatted(row.observedAt)}`]),
      providerUrl
        ? element("a", { href: providerUrl, target: "_blank", rel: "noreferrer" }, ["Open this property ↗"])
        : element("span", { class: "unavailable" }, ["Console link unavailable"]),
    ]),
  ]);
}

// "0 of 12" is a measured zero and reads differently from an unmeasured surface, so the count
// renderer only falls back to the absence label when the count itself is missing.
function countOf(count: unknown, total: unknown, absence = "Not measured") {
  return numericEvidence(count) !== null && numericEvidence(total) !== null
    ? `${Number(count)} of ${Number(total)}`
    : absence;
}

const GEO_CLASS_NOTES: Record<string, string> = {
  A: "own domain in the top three returned results",
  B: "owned domain or qualified listing in the returned results",
  C: "owned domain and qualified listings absent from measured results",
};

function independentGeoSource(source: unknown) {
  return source === "freeserp-global" || source === "tavily-search" || source === "tavily-search-v2" || source === "tavily-search-v3" || source === "provider-config-unavailable";
}
function geoProviderLabel(source: unknown) {
  return source === "tavily-search-v3" ? "Tavily Search (v3)" : source === "tavily-search-v2" ? "Tavily Search (v2)" : source === "tavily-search" ? "Tavily Search" : source === "provider-config-unavailable" ? "GEO provider configuration" : "FreeSerp Global";
}
function independentGeo(row: JsonRecord) {
  return independentGeoSource(row.hostedImport?.source);
}
function independentGeoAge(row: JsonRecord) {
  return Number.isFinite(row.medianCaptureAgeDays) ? `Median underlying capture age: ${row.medianCaptureAgeDays} days.` : "Underlying capture age unavailable.";
}
function geoBatchLink(batch: JsonRecord) {
  const source=batch.source;
  return `/api/dashboard/v1/geo-observatory${independentGeoSource(source) ? "/provider" : ""}?date=${encodeURIComponent(batch.date)}${independentGeoSource(source)?`&source=${encodeURIComponent(source)}`:""}`;
}
function geoMeasuredTotal(row: JsonRecord) {
  return independentGeo(row) ? row.coverage?.observed || null : row.queries ?? null;
}
function geoClassCount(row: JsonRecord, key: string) {
  return geoMeasuredTotal(row) === null ? null : numericEvidence(row.classes?.[key]);
}
function geoBatchHref(row: JsonRecord) {
  return geoBatchLink(row.hostedImport);
}
const GEO_UNAVAILABLE_NOTES: Record<string, string> = {
  "provider-unavailable": "Provider unavailable",
  "invalid-response": "Provider response unavailable",
  "insufficient-results": "Fewer than two results",
  "insufficient-plausible-results": "Fewer than two plausible results",
  "duplicate-result-evidence": "Duplicate ranked URLs; query unmeasured",
  "provider-rate-limited": "Provider rate-limited; collection paused",
  "provider-auth-unavailable": "Provider authorization unavailable; collection paused",
  "provider-quota-exhausted": "Provider credits unavailable; collection paused",
  "provider-credit-unverified": "Provider credit amount unverified; collection paused",
  "provider-publication-pending": "No qualified provider batch published",
  "provider-outage": "Provider unavailable; collection paused",
  "not-attempted-provider-paused": "Not attempted after provider pause",
};
function geoQueryLedger(row: JsonRecord) {
  const observations = row.observations ?? [];
  if (!observations.length) {
    return element("p", { class: "outcome-panel__note" }, [
      row.status === "not-configured"
        ? "No GEO panel is configured for this product, so no query has ever been asked."
        : "A GEO panel is configured but no observation has been recorded yet.",
    ]);
  }
  return element("ul", { class: "geo-query-ledger" }, observations.map((item: JsonRecord) => {
    const moved = item.previousClass && item.previousClass !== item.class;
    const unavailable = item.class == null;
    return element("li", { class: `geo-query geo-query--${unavailable ? "unavailable" : String(item.class).toLowerCase()}` }, [
      element("span", { class: "geo-query__class", title: unavailable ? "Unmeasured" : GEO_CLASS_NOTES[item.class] ?? "" }, [unavailable ? "—" : item.class]),
      element("div", {}, [
        element("strong", {}, [item.query ?? item.qid]),
        element("small", {}, [
          [item.kind, unavailable ? GEO_UNAVAILABLE_NOTES[item.reason] ?? "Unmeasured" : moved ? `${item.previousClass} → ${item.class}` : item.previousClass ? "unchanged" : "first observation", independentGeo(row) ? `${item.plausibleCount ?? 0}/${item.resultCount ?? 0} plausible results` : null, independentGeo(row) && item.lastGood ? `last qualified ${item.lastGood.class} ${formatted(item.lastGood.observedAt)}` : null, independentGeo(row) && item.oldestCaptureAt ? `oldest capture ${formatted(item.oldestCaptureAt)}` : null]
            .filter(Boolean)
            .join(" · "),
        ]),
      ]),
    ]);
  }));
}

function geoResult(row: JsonRecord) {
  return element("div", { class: "geo-result" }, [
    ...(row.hostedImport ? [element("p", { class: "measurement-boundary-note" }, [independentGeo(row) ? `${geoProviderLabel(row.hostedImport.source)} independent-index rankings · ` : row.hostedImport.scope==="historical-policy"?"Retained previous-policy web search · ":"Owner-qualified live web search · ", row.hostedImport.date?element("a", { href: geoBatchHref(row), target: "_blank", rel: "noreferrer" }, ["View exact batch and evidence ↗"]):"No qualified batch published"])] : []),
    ...(row.retainedGeo?.hostedImport ? [element("p",{class:"measurement-boundary-note"},["Separate owner-qualified web-search panel · ",element("a",{href:geoBatchHref(row.retainedGeo),target:"_blank",rel:"noreferrer"},["View owner-qualified batch ↗"])])] : []),
    ...(row.retainedProviderGeo?.hostedImport ? [element("p",{class:"measurement-boundary-note"},[`Prior ${geoProviderLabel(row.retainedProviderGeo.hostedImport.source)} independent-index panel · `,element("a",{href:geoBatchHref(row.retainedProviderGeo),target:"_blank",rel:"noreferrer"},["View prior provider batch ↗"])])] : []),
    ...(independentGeo(row) && row.hostedImport?.date ? [element("p",{class:"measurement-boundary-note"},[`Live query of ${geoProviderLabel(row.hostedImport?.source)}. `,independentGeoAge(row),row.oldestCaptureAt ? ` Oldest returned capture: ${formatted(row.oldestCaptureAt)}.` : ""])] : []),
    ...(row.coverage?.expected > 0 ? [element("p", { class: "measurement-boundary-note" }, [
      `${row.status === "retained" || row.coverage.scope === "historical-panel" ? "Retained historical panel" : row.coverage.scope === "root-search" ? "Current root panel" : "Legacy panel"}: ${row.coverage.observed}/${row.coverage.expected} queries observed${row.coverage.complete ? " · complete" : " · incomplete; missing queries are unmeasured"}.${row.coverage.legacy?.expected > 0 ? ` Separate legacy coverage: ${row.coverage.legacy.observed}/${row.coverage.legacy.expected}${row.coverage.legacy.observedAt ? ` observed ${formatted(row.coverage.legacy.observedAt)}` : " · never observed"}.` : ""}`,
    ])] : []),
    metricGrid([
      { label: "Top three (A)", value: countOf(geoClassCount(row,"A"), geoMeasuredTotal(row)), detail: GEO_CLASS_NOTES.A },
      {
        label: "Visible results (A+B)",
        value: countOf(
          geoClassCount(row,"A") !== null && geoClassCount(row,"B") !== null ? row.classes.A + row.classes.B : null,
          geoMeasuredTotal(row),
        ),
        detail: GEO_CLASS_NOTES.B,
      },
      { label: "Absent (C)", value: countOf(geoClassCount(row,"C"), geoMeasuredTotal(row)), detail: GEO_CLASS_NOTES.C },
      {
        label: "Top-three rate",
        value: value(row.topThree, "%"),
        detail: row.status === "retained" ? "Historical rate" : independentGeo(row) && !row.coverage?.complete ? "Partial coverage; rate unmeasured" : row.runCount > 1 ? `${row.runCount} runs of history` : "Baseline run only",
      },
    ]),
    geoQueryLedger(row),
  ]);
}

function seoCheckList(label: string, checks: string[]) {
  if (!checks.length) return null;
  return element("div", { class: "seo-check-list" }, [
    element("span", {}, [label]),
    element("code", {}, [checks.join(", ")]),
  ]);
}

function seoAuditResult(row: JsonRecord) {
  return element("div", { class: "seo-result" }, [
    metricGrid([
      { label: "Passed", value: value(row.pass), detail: countOf(row.pass?.value, row.checks, "No audit") },
      { label: "Failed", value: value(row.fail), detail: row.failedChecks?.length ? "Blocking" : "None blocking" },
      { label: "Warnings", value: value(row.warn), detail: row.warningChecks?.length ? "Non-blocking" : "None" },
      {
        label: "Reachable",
        value: row.reachable === null || row.reachable === undefined
          ? "Not audited"
          : row.reachable ? "Yes" : "No",
        detail: row.url ?? "No audited URL",
      },
    ]),
    seoCheckList("Failed", row.failedChecks ?? []),
    seoCheckList("Warned", row.warningChecks ?? []),
  ]);
}

function evidenceTable(slot: string, rows: JsonRecord[], label: string, columns: EvidenceColumn[], detail: (row: JsonRecord) => Node, metadataColumns = true) {
  const target = document.querySelector<HTMLElement>(`[data-dashboard-slot="${slot}"]`);
  if (!target) return;
  target.className = "";
  target.removeAttribute("aria-busy");
  let root = evidenceRoots.get(target);
  if (!root) {
    target.replaceChildren();
    root = createRoot(target);
    evidenceRoots.set(target, root);
  }
  root.render(createElement(EvidenceTable, { rows, label, columns, detail, projectHref, formatted, metadataColumns }));
}

function signalColumn(id: string, label: string, suffix = ""): EvidenceColumn {
  return { id, label, value: row => numericEvidence(row[id]?.value), display: row => value(row[id], suffix) };
}

let projectsDirectoryRoot: Root | null = null;
async function renderProjects() {
  const [directory, domains, search, awareness, performance, library] = await Promise.all([
    loadProjectDirectory(api), optionalOutcome("/v1/outcomes/domains"),
    optionalOutcome("/v1/outcomes/search"), optionalOutcome("/v1/outcomes/ai-awareness"),
    optionalOutcome("/v1/outcomes/performance"), optionalOutcome("/v1/ui-library"),
  ]);
  const { projects, collections, collectionsUnavailable } = directory;
  const { current } = partitionProjects(projects);
  const payloads = { domains, search, awareness, performance };
  const evidence = Object.fromEntries(current.map((project: JsonRecord) => {
    const outcomes = projectOutcomes(project.id, payloads);
    const numbers = { domains: numericEvidence(outcomes.domains?.signal?.value), performance: numericEvidence(outcomes.performance?.psi?.value), search: numericEvidence(outcomes.search?.impressions?.value), awareness: numericEvidence(outcomes.awareness?.recommendation?.value) };
    return [project.id, projectEvidence(project.id, payloads).map(item => ({ ...item, numeric: numbers[item.id as keyof typeof numbers] }))];
  }));
  const host = document.querySelector<HTMLElement>('[data-dashboard-slot="project-statuses"]');
  if (!host) return;
  host.removeAttribute('aria-busy');
  host.removeAttribute('role');
  host.removeAttribute('aria-live');
  const selectedSearch=Object.fromEntries(current.map((project:JsonRecord)=>[project.id,(search.rows??[]).find((row:JsonRecord)=>row.projectId===project.id)]));
  projectsDirectoryRoot ??= createRoot(host);
  projectsDirectoryRoot.render(createElement(ProjectsDirectory, {
    current, collections, collectionsUnavailable, evidence, projectHref,
    uiCoverage: Object.fromEntries((library.projects ?? []).map((project: JsonRecord) => [project.id, project.coverage])),
    observedAt: latestTime(domains.generatedAt, performance.generatedAt, search.generatedAt, awareness.generatedAt),
    selectedSearch,
    onRefresh: async (status) => {
      if(ownerWorkspaceHosted()){await reloadHostedEvidence(renderProjects,status);return;}
      await runRefreshPlans([{ family: 'drank', scope: 'portfolio' }, { family: 'psi', scope: 'portfolio' }, { family: 'search', scope: 'portfolio' }], status);
      await renderProjects();
    },
  }));
}

function bindProjectFilters(projects: JsonRecord[]) {
  const searchInput = document.querySelector<HTMLInputElement>("[data-project-search]");
  const priority = document.querySelector<HTMLSelectElement>("[data-project-priority]");
  const health = document.querySelector<HTMLSelectElement>("[data-project-health]");
  const sharing = document.querySelector<HTMLSelectElement>("[data-project-sharing]");
  const lifecycle = document.querySelector<HTMLSelectElement>("[data-project-lifecycle]");
  const resume = document.querySelector<HTMLSelectElement>("[data-project-resume]");
  const reset = document.querySelector<HTMLButtonElement>("[data-project-filter-reset]");
  bindProjectDisclosureCount(document);
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const apply = () => {
    const query = searchInput?.value.trim().toLowerCase() ?? "";
    let currentCount = 0;
    let inactiveCount = 0;
    document.querySelectorAll<HTMLElement>(".project-health-row").forEach((row) => {
      const project = projectById.get(row.dataset.projectId);
      const matches = project ? matchesProjectFilters({
        ...project,
        health: row.dataset.projectHealthValue,
      }, {
        query,
        priority: priority?.value ?? "",
        health: health?.value ?? "",
        sharing: sharing?.value ?? "",
        lifecycle: lifecycle?.value ?? "",
        resume: resume?.value ?? "",
      }) : false;
      row.hidden = !matches;
      if (matches && row.dataset.projectSection === "current") currentCount += 1;
      if (matches && row.dataset.projectSection === "inactive") inactiveCount += 1;
    });
    const currentSection = document.querySelector<HTMLElement>("[data-current-projects]");
    const inactiveDetails = document.querySelector<HTMLDetailsElement>("[data-inactive-projects]");
    const inactiveCountLabel = document.querySelector<HTMLElement>("[data-inactive-visible-count]");
    const revealInactive = Boolean(
      query || health?.value === "inactive" || priority?.value === "P4" || sharing?.value || lifecycle?.value === "inactive" || resume?.value,
    );
    if (currentSection) currentSection.hidden = currentCount === 0;
    if (inactiveDetails) {
      inactiveDetails.hidden = inactiveCount === 0;
      if (revealInactive && inactiveDetails.dataset.filterDisclosureActive !== "true") {
        inactiveDetails.dataset.filterDisclosureActive = "true";
        inactiveDetails.dataset.wasOpen = String(inactiveDetails.open);
      }
      if (revealInactive) inactiveDetails.open = inactiveCount > 0;
      if (!revealInactive && inactiveDetails.dataset.filterDisclosureActive === "true") {
        inactiveDetails.open = inactiveDetails.dataset.wasOpen === "true";
        delete inactiveDetails.dataset.filterDisclosureActive;
        delete inactiveDetails.dataset.wasOpen;
      }
    }
    if (inactiveCountLabel) inactiveCountLabel.textContent = `${inactiveCount} ${inactiveCount === 1 ? "identity" : "identities"}`;
    const count = currentCount + inactiveCount;
    const emptyResult = document.querySelector<HTMLElement>("[data-project-filter-empty]");
    if (emptyResult) emptyResult.hidden = count !== 0;
    updateProjectResultCount(document);
    const activeFilters = [priority, health, sharing, lifecycle, resume].filter((control) => control?.value).length + (searchInput?.value.trim() ? 1 : 0);
    const filterCount = document.querySelector<HTMLElement>("[data-project-filter-count]");
    if (filterCount) filterCount.textContent = activeFilters ? `· ${activeFilters} active` : "";
  };
  if (searchInput && searchInput.dataset.projectFilterBound !== "true") {
    searchInput.dataset.projectFilterBound = "true";
    searchInput.addEventListener("input", apply);
    priority?.addEventListener("change", apply);
    health?.addEventListener("change", apply);
    sharing?.addEventListener("change", apply);
    lifecycle?.addEventListener("change", apply);
    resume?.addEventListener("change", apply);
    reset?.addEventListener("click", () => {
      searchInput.value = "";
      if (priority) priority.value = "";
      if (health) health.value = "";
      if (sharing) sharing.value = "";
      if (lifecycle) lifecycle.value = "";
      if (resume) resume.value = "";
      apply();
      searchInput.focus();
    });
  }
  apply();
}


async function renderDomains() {
  const payload = await api("/v1/outcomes/domains");
  evidenceTable("domains", payload.rows, "Domain evidence", [
    signalColumn("signal", "Ahrefs DR"),
    { id: "projects", label: "Projects", value: row => row.projects?.length ?? 0, display: row => String(row.projects?.length ?? 0) },
  ], row => element("div", {}, [
    metricGrid([{ label: "Ahrefs DR", value: value(row.signal), detail: row.signal?.history ?? "No recorded history" }]),
    row.provider === "Ahrefs"
      ? element("small", {}, [element("a", { href: "https://ahrefs.com/", rel: "noreferrer noopener", target: "_blank" }, ["Domain Rating by Ahrefs"]), " · provider observation"])
      : row.provider === "Drank archive"
        ? element("small", {}, ["Legacy Drank archive observation"])
        : null,
    element("div", { class: "evidence-project-links" }, (row.projects ?? []).map((project: JsonRecord) => element("a", { href: projectHref(project.id) }, [project.name ?? project.id]))),
  ]));
  updateOutcomeTime(payload);
  updateCoverage("domains", payload, ["not-collected", "not-measured", "unknown", "invalid"], "not measured or invalid");
}

// Coverage is the number the whole task exists to make visible: how many surfaces carry a
// measurement versus how many were never collected. It is stated per section rather than left
// to be inferred from a list of rows.
function updateCoverage(slot: string, payload: JsonRecord, missingStates: string[], missingLabel = "not collected", partialStates: string[] = []) {
  const count = document.querySelector<HTMLElement>(`[data-dashboard-count="${slot}"]`);
  const note = document.querySelector<HTMLElement>(`[data-dashboard-coverage="${slot}"]`);
  if (payload.unavailable) {
    if (count) count.textContent = "—";
    if (note) note.textContent = "Collector unavailable";
    return;
  }
  const rows = payload.rows ?? [];
  const missing = rows.filter((row: JsonRecord) => missingStates.includes(String(row.status)));
  const partial = rows.filter((row: JsonRecord) => partialStates.includes(String(row.status)));
  if (count) count.textContent = String(rows.length - missing.length);
  if (note) {
    note.textContent = (missing.length
      ? `${rows.length - missing.length} of ${rows.length} measured · ${missing.length} ${missingLabel}`
      : `${rows.length} of ${rows.length} measured`) + (partial.length ? ` · ${partial.length} partial` : "");
  }
}

function indexCoverageCount(coverage: JsonRecord | null | undefined) {
  if (coverage?.googleReport) return `${coverage.googleReport.indexedCount} / ${coverage.googleReport.totalKnownCount} Google-known${coverage.total != null && coverage.total !== coverage.googleReport.totalKnownCount ? " · partial cohort" : ""}`;
  if (!coverage || coverage.total == null) return coverage?.state === "no-public-surface" ? "Not applicable" : (coverage?.failure || ["unavailable", "inventory-unavailable", "stale"].includes(coverage?.state)) ? "Sitemap unavailable" : "Not collected";
  if (!coverage.checked) return "Not checked";
  if (!coverage.known) return `No verdict · ${coverage.checked}/${coverage.total} checked`;
  return coverage.state === "complete" ? String(coverage.indexed) : `${coverage.indexed} confirmed · ${coverage.checked}/${coverage.total} checked`;
}

function indexCoverageRate(coverage: JsonRecord | null | undefined) {
  if (coverage?.googleReport) return coverage.googleReport.totalKnownCount > 0 ? `${(100 * coverage.googleReport.indexedCount / coverage.googleReport.totalKnownCount).toFixed(1)}% of Google-known` : "—";
  if (coverage?.indexedPercentage != null) return `${coverage.indexedPercentage.toFixed(1)}% indexed`;
  return coverage?.checkedPercentage != null ? "Not fully measured" : "—";
}

function indexFollowupForm(row:JsonRecord){
  const coverage=row.indexCoverage;
  if(!ownerWorkspaceHosted()||ownerWorkspaceReadOnly()||!coverage?.hostedFollowupsAvailable||!coverage.hostedInventory?.artifactDigest||coverage.hostedInventory.state!=='fresh')return null;
  const details=createUiControl("details",{class:"brand-evidence__setup"},[createUiControl("summary",{},["Schedule fixed URL indexing checks"])]);
  const form=element("form",{class:"brand-evidence__form"});
  const id=createUiControl("input",{name:"cohort-id",required:true,maxlength:"100",pattern:"[a-z0-9][a-z0-9-]{0,99}"});
  id.value=`${row.projectId}-${new Date().toISOString().slice(0,10)}`;
  const revision=createUiControl("input",{name:"source-revision",required:true,minlength:"40",maxlength:"40",pattern:"[a-f0-9]{40}",placeholder:"40-character Git commit SHA"});
  const urls=createUiControl("textarea",{name:"fixed-urls",required:true,rows:"4",placeholder:"One URL per line from the current sitemap inventory"});
  const submit=createUiControl("button",{type:"submit",class:"secondary-action"},["Queue baseline and follow-ups"],{variant:"outline"});
  const message=element("p",{role:"status",class:"measurement-boundary-note"},["Google inspects 1–50 fixed sitemap URLs. Day 3 and Day 7 use the same sample after a completed baseline."]);
  form.append(element("label",{},[element("span",{},["Cohort ID"]),id]),element("label",{},[element("span",{},["Source revision"]),revision]),element("label",{},[element("span",{},["Fixed URLs"]),urls]),submit,message);
  form.addEventListener("submit",event=>{
    event.preventDefault();
    void submitIndexFollowup({id,revision,urls,submit,message,projectId:row.projectId},api);
  });
  details.append(element("div",{class:"disclosure-content"},[form]));return details;
}
function indexCoverageDetail(row: JsonRecord) {
  const coverage = row.indexCoverage;
  const report = coverage?.googleReport;
  const inventory = coverage?.hostedInventory;
  return element("div", { class: "seo-result" }, [
    ...(report ? [element("p", {}, [`Google Page Indexing report: ${report.indexedCount} indexed / ${report.totalKnownCount} Google-known sitemap URLs (${indexCoverageRate(coverage)}); ${report.notIndexedCount} not indexed. Report date ${report.reportDate}; captured ${formatted(report.observedAt)}${coverage.googleReportStale ? "; stale report" : ""}.`]),
      element("p", {}, [element("a", { href: report.sourceUrl, target: "_blank", rel: "noreferrer" }, ["Open exact Google report ↗"])]),
      element("p", {}, [`Report sitemap: ${report.sitemapUrl}. This Google-known report covers its own named-sitemap cohort. Coverage of the current public inventory is unqualified.`]),
      ...Object.entries(report.reasons ?? {}).map(([reason, count]) => element("p", {}, [`${reason}: ${count}`]))] : []),
    element("p", {}, [coverage?.state === "no-public-surface" ? "No public discovery surface for this current product." : `${indexCoverageCount({ ...coverage, googleReport: null })} · ${indexCoverageRate({ ...coverage, googleReport: null })}. URL Inspection denominator: ${coverage?.total ?? "unknown"} unique discovered sitemap URLs; these have not been classified as indexable pages.`]),
    ...(inventory ? [element("p", {}, [`Public sitemap inventory: ${inventory.total} unique URLs · ${formatted(inventory.observedAt)} · ${inventory.state}. Historical Google and URL Inspection cohorts retain their original denominators.`])] : []),
    element("p", {}, [coverage?.failure ?? (coverage?.inventoryComplete ? "Sitemap inventory complete." : "Sitemap inventory is missing or incomplete; a full-cohort indexed percentage is unavailable.")]),
    element("p", {}, [`Inspection evidence: ${formatted(coverage?.observedAt)}. Sitemap inventory: ${formatted(coverage?.inventoryObservedAt)}.`]),
    element("p", {}, [coverage?.counts ? `${coverage.counts["not-indexed"]} not indexed · ${coverage.counts.unknown} unknown · ${coverage.counts.unavailable} unavailable · ${coverage.counts.pending} pending · ${coverage.counts.stale} stale. Canonical mismatches: ${coverage.canonicalMismatch}.` : "Run the bounded indexing collector to gather evidence."]),
    ...(Object.entries(coverage?.reasons ?? {}).map(([reason, count]) => element("p", {}, [`${reason}: ${count}`]))),
    ...(coverage?.failures ?? []).map((failure: JsonRecord) => element("p", {}, [`${failure.url}: ${failure.reason}`])),
    ...(coverage?.followups ?? []).flatMap((followup: JsonRecord) => [
      element("h3", {}, [followup.currentSurface ? "Fixed URL follow-up" : "Fixed URL follow-up · prior surface"]),
      element("p", {}, [`Sample surface: ${followup.surfaceUrl}`]),
      element("p", {}, [followup.baselineAt?`Baseline ${formatted(followup.baselineAt)}: ${followup.baselineIndexed}/${followup.total} sampled URLs indexed. This fixed sample is not a whole-site estimate.`:`Baseline ${followup.baselineStatus??'pending'} · ${followup.baselineChecked??0}/${followup.total} checked. Day 3 and Day 7 begin after the baseline completes.`]),
      ...followup.rounds.map((round: JsonRecord) => element("p", {}, [
        `Day ${round.days} · ${round.status} · due ${formatted(round.dueAt)}. ${round.checked ? `${round.checked}/${followup.total} checked; ${round.indexed} confirmed indexed; ${round.regressions} previously indexed URLs now not indexed.` : "Not yet measured."}${round.outsideWindow ? ` ${round.outsideWindow} outside-window observations excluded.` : ""}${round.failure ? ` ${round.failure}` : ""}`,
      ])),
    ]),
    indexFollowupForm(row),
  ]);
}

async function renderSearch() {
  const [payload, audit] = await Promise.all([
    api("/v1/outcomes/search"),
    optionalOutcome("/v1/outcomes/seo-audit"),
  ]);
  const {period,mixedPeriods}=searchPeriodSummary(payload.rows);
  const periodTarget = document.querySelector<HTMLElement>("[data-search-period]");
  if (periodTarget) periodTarget.textContent = mixedPeriods
    ? "Google reporting windows vary by project"
    : `Google data: ${reportingPeriod(period)}`;
  const scopeNote = document.querySelector<HTMLElement>("[data-search-scope-note]");
  const rows = payload.rows;
  const indexingRows = (payload.indexCoverage ?? []).map((row: JsonRecord) => ({ ...row, status: row.indexCoverage?.state ?? "not-collected", observedAt: row.indexCoverage?.googleReport?.observedAt ?? row.indexCoverage?.observedAt, domain: row.indexCoverage?.surfaceUrl ?? row.domain }));
  evidenceTable("index-coverage", indexingRows, "Google indexing coverage", [
    { id: "indexedPercentage", label: "Indexed %", align: "left", wrap: true,
      value: row => row.indexCoverage?.googleReport?.totalKnownCount > 0 ? 100 * row.indexCoverage.googleReport.indexedCount / row.indexCoverage.googleReport.totalKnownCount : row.indexCoverage?.indexedPercentage ?? null,
      display: row => `${indexCoverageCount(row.indexCoverage)}\n${indexCoverageRate(row.indexCoverage)}` },
    { id: "sitemap", label: "Inventory", wrap: true, align: "left", value: row => row.indexCoverage?.hostedInventory?.total ?? row.indexCoverage?.total ?? null, display: row => row.indexCoverage?.hostedInventory ? `${row.indexCoverage.hostedInventory.total}\n${formatted(row.indexCoverage.hostedInventory.observedAt)} · ${row.indexCoverage.hostedInventory.state}` : row.indexCoverage?.total == null ? "—" : String(row.indexCoverage.total) },
    { id: "followup", label: "Follow-up", align: "left", wrap: true, value: row => row.indexCoverage?.followups?.at(-1)?.baselineAt ?? null,
      display: row => {
        const followup = row.indexCoverage?.followups?.at(-1);
        if (!followup) return "—";
        if (followup.rounds.some((round: JsonRecord) => round.regressions > 0)) return "Indexing regression detected · open details";
        const round = followup.rounds.find((entry: JsonRecord) => !["complete", "missed"].includes(entry.status)) ?? followup.rounds.at(-1);
        return round?`Day ${round.days} · ${round.status}\n${formatted(round.dueAt)}`:`Baseline ${followup.baselineStatus??'pending'} · ${followup.baselineChecked??0}/${followup.total}`;
      } },
    { id: "evidenceDate", label: "Evidence date", align: "left", wrap: true,
      value: row => row.indexCoverage?.googleReport?.reportDate ?? row.observedAt,
      display: row => `${row.indexCoverage?.googleReport?.reportDate ?? formatted(row.observedAt)}\n${String(row.status).replaceAll("-", " ")}${row.indexCoverage?.googleReport ? ` · captured ${formatted(row.observedAt)}` : ""}` },
  ], indexCoverageDetail, false);
  if (scopeNote) scopeNote.textContent = `${indexingRows.length} current products · ${rows.filter((row: JsonRecord) => row.observedAt).length} measured traffic surfaces${payload.inventorySource ? ` · ${payload.inventorySource.resultCount} public sitemap inventories · ${payload.inventorySource.state}` : ""}`;
  evidenceTable("search", rows, "Google Search evidence", [signalColumn("clicks", "Clicks"), signalColumn("impressions", "Impressions"), signalColumn("ctr", "CTR", "%"), signalColumn("averagePosition", "Position")], searchResult);
  if (audit.unavailable) replace("seo-audit", empty("On-page SEO audit unavailable"));
  else evidenceTable("seo-audit", audit.rows, "On-page SEO audit", [signalColumn("pass", "Passed"), signalColumn("fail", "Failed"), signalColumn("warn", "Warnings"), { id: "reachable", label: "Reachable", value: row => row.reachable, display: row => row.reachable == null ? "Not audited" : row.reachable ? "Yes" : "No" }], seoAuditResult);
  updateCoverage("seo-audit", audit, ["not-audited"]);
  updateOutcomeTime(payload);
}

async function renderAiAwareness() {
  const brandWork = renderBrandEvidence().catch(() => replace("brand-evidence", empty("Brand evidence unavailable")));
  const [payload, geo] = await Promise.all([
    api("/v1/outcomes/ai-awareness"),
    optionalOutcome("/v1/outcomes/geo-awareness"),
  ]);
  evidenceTable("ai-awareness", payload.rows, "Core AI awareness", [signalColumn("mention", "Mentioned", "%"), signalColumn("recommendation", "Recommended", "%"), signalColumn("citation", "Cited", "%"), signalColumn("averageRank", "Average rank")], row => metricGrid([
    { label: "Mentioned", value: value(row.mention, "%") },
    { label: "Recommended", value: value(row.recommendation, "%") },
    { label: "Cited", value: value(row.citation, "%") },
    { label: "Average rank", value: value(row.averageRank) },
  ]));
  updateCoverage("ai-awareness", payload, ["not-measured"]);
  const awarenessState = document.querySelector<HTMLElement>("[data-ai-awareness-state]");
  if (awarenessState) awarenessState.textContent = evidenceStateLabel(payload.source);
  if (geo.unavailable) replace("geo-awareness", empty("GEO Observatory unavailable"));
  else evidenceTable("geo-awareness", geo.rows, independentGeoSource(geo.source?.rootBatch?.source) ? "Independent-index ranking evidence" : "Organic ranking evidence", [
    { id: "topThreeCount", label: "Top three", value: row => geoClassCount(row,"A"), display: row => countOf(geoClassCount(row,"A"), geoMeasuredTotal(row)) },
    { id: "pageOneCount", label: "Visible results", value: row => geoClassCount(row,"A") !== null && geoClassCount(row,"B") !== null ? row.classes.A + row.classes.B : null, display: row => countOf(geoClassCount(row,"A") !== null && geoClassCount(row,"B") !== null ? row.classes.A + row.classes.B : null, geoMeasuredTotal(row)) },
    { id: "absent", label: "Absent", value: row => geoClassCount(row,"C"), display: row => countOf(geoClassCount(row,"C"), geoMeasuredTotal(row)) },
    signalColumn("topThree", "Top-three rate", "%"),
  ], geoResult);
  updateCoverage("geo-awareness", geo, ["not-measured", "not-configured", "unavailable", "retained"], "unmeasured", ["partial"]);
  const rootBatch=geo.source?.rootBatch,rootStatus=document.querySelector<HTMLElement>("[data-geo-root-batch]");
  if(rootStatus){
    rootStatus.hidden=!rootBatch;
    if(rootBatch)rootStatus.replaceChildren(
      document.createTextNode(rootBatch.date?`${independentGeoSource(rootBatch.source)?`Latest ${geoProviderLabel(rootBatch.source)} ${rootBatch.observations===0?"attempt":"panel"}`:rootBatch.scope==="historical-policy"?"Retained previous-policy root panel":"Latest qualified root panel"} · ${rootBatch.observations}/${rootBatch.coverage.expected} queries across ${rootBatch.roots} roots · ${rootBatch.date} · ${rootBatch.state} · ${independentGeoSource(rootBatch.source)?`${geoProviderLabel(rootBatch.source)} independent-index rankings. ${independentGeoAge(rootBatch)}`:"owner-qualified live web search"} `:`${geoProviderLabel(rootBatch.source)} · ${rootBatch.state} · 0/${rootBatch.coverage.expected} queries published · No qualified batch yet. `),
      ...(rootBatch.date?[element("a",{href:geoBatchLink(rootBatch),target:"_blank",rel:"noreferrer"},["View exact batch ↗"])]:[]),
      ...([rootBatch.priorIndependentBatch, rootBatch.earlierIndependentBatch, ...(rootBatch.olderIndependentBatches ?? [])].filter(Boolean).flatMap(batch => [document.createTextNode(` · Prior ${geoProviderLabel(batch.source)} panel ${batch.date} · `),element("a",{href:geoBatchLink(batch),target:"_blank",rel:"noreferrer"},["View prior provider batch ↗"])])),
      ...(rootBatch.ownerRootBatch ? [document.createTextNode(" · Separate owner-qualified web-search panel "+rootBatch.ownerRootBatch.date+" · "),element("a",{href:"/api/dashboard/v1/geo-observatory?date="+encodeURIComponent(rootBatch.ownerRootBatch.date),target:"_blank",rel:"noreferrer"},["View owner-qualified batch ↗"])] : [])
    );
  }
  updateOutcomeTime(payload);
  await brandWork;
}

// Brand evidence (absorbed from MentionPilot): one project at a time, original
// prompts and answers, explicit failures, community findings and follow-ups.
const BRAND_EVIDENCE_CHANNELS: Record<string, string> = {
  "api-model": "API model check",
  "consumer-assistant": "Consumer assistant capture",
};

function rateLabel(rate: unknown) {
  return typeof rate === "number" && Number.isFinite(rate) ? `${Math.round(rate * 100)}%` : "Not measured";
}

function safeHttpUrl(candidate: unknown) {
  try {
    const url = new URL(String(candidate ?? ""));
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

// A failed or unavailable provider call has no verdict. Saying "not mentioned"
// for it would invent a negative observation.
function observationVerdict(observation: JsonRecord) {
  if (observation.status !== "completed") return `No verdict · ${observation.errorMessage ?? "provider unavailable"}`;
  if (!observation.brandMentioned) return "Not mentioned";
  const position = observation.brandPosition ? ` at #${observation.brandPosition}` : "";
  return `Mentioned${position}${observation.brandCited ? " · own site cited" : ""}`;
}

function brandEvidencePath(projectId: string, suffix = "") {
  return `/v1/projects/${encodeURIComponent(projectId)}/brand-evidence${suffix}`;
}

function brandEvidenceButton(label: string, onClick: () => Promise<void>) {
  const button = createUiControl("button", { type: "button", "data-owner-mutation": "", class: "secondary-action brand-evidence__action" }, [label], { variant: "outline" });
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await onClick();
    } catch (error) {
      const status = document.querySelector<HTMLElement>("[data-brand-evidence-status]");
      if (status) status.textContent = error instanceof Error ? error.message : "Unavailable";
      button.disabled = false;
    }
  });
  return button;
}

function brandEvidenceSummary(view: JsonRecord) {
  const apiChannel = view.summary?.channels?.["api-model"] ?? {};
  const consumer = view.summary?.channels?.["consumer-assistant"] ?? {};
  const failures = Number(apiChannel.error ?? 0) + Number(apiChannel.unavailable ?? 0);
  return metricGrid([
    { label: "API answers", value: String(apiChannel.completed ?? 0), detail: apiChannel.lastObservedAt ? `Last ${formatted(apiChannel.lastObservedAt)}` : "No API check yet" },
    { label: "Mentioned", value: rateLabel(apiChannel.mentionRate), detail: "Completed API answers only" },
    { label: "Provider failures", value: String(failures), detail: "Unavailable, not negative" },
    { label: "Consumer captures", value: String(consumer.completed ?? 0), detail: `Mention rate: ${rateLabel(consumer.mentionRate).toLowerCase()}` },
    { label: "Open follow-ups", value: String(view.summary?.openActions ?? 0) },
  ]);
}

function brandEvidenceGroup(title: string, count: number, body: Node) {
  return createUiControl("details", { class: "brand-evidence__group" }, [
    createUiControl("summary", {}, [title, element("span", { class: "brand-evidence__count" }, [String(count)])]),
    element("div", { class: "disclosure-content" }, [body]),
  ]);
}

function brandEvidenceObservation(projectId: string, observation: JsonRecord, refresh: () => Promise<void>) {
  const citations = (observation.citations ?? []).map(safeHttpUrl).filter(Boolean).slice(0, 8) as string[];
  return element("article", { class: "brand-evidence__item", "data-observation-status": observation.status }, [
    element("header", { class: "brand-evidence__item-head" }, [
      element("span", {}, [`${observation.provider} · ${observation.model}`]),
      element("span", { class: "brand-evidence__channel" }, [BRAND_EVIDENCE_CHANNELS[observation.channel] ?? observation.channel]),
      state(observation.status),
      element("small", {}, [formatted(observation.observedAt)]),
    ]),
    element("p", { class: "brand-evidence__prompt" }, [observation.promptText]),
    element("p", { class: "brand-evidence__verdict" }, [observationVerdict(observation)]),
    observation.answerText
      ? createUiControl("details", { class: "brand-evidence__answer" }, [
          createUiControl("summary", {}, ["Original answer"]),
          element("p", {}, [observation.answerText]),
        ])
      : null,
    citations.length
      ? element("ul", { class: "brand-evidence__citations" }, citations.map((url) =>
          element("li", {}, [element("a", { href: url, rel: "noreferrer noopener", target: "_blank" }, [url])])))
      : null,
    brandEvidenceButton("Create follow-up", async () => {
      await api(brandEvidencePath(projectId, "/actions"), {
        method: "POST",
        body: JSON.stringify({
          subjectKind: "observation",
          subjectId: observation.id,
          title: `Follow up: ${String(observation.promptText).slice(0, 160)}`,
        }),
      });
      await refresh();
    }),
  ]);
}

function brandEvidenceFinding(projectId: string, finding: JsonRecord, refresh: () => Promise<void>) {
  const url = safeHttpUrl(finding.url);
  const setStatus = (status: string) => async () => {
    await api(brandEvidencePath(projectId, `/findings/${encodeURIComponent(finding.id)}`), {
      method: "POST",
      body: JSON.stringify({ status }),
    });
    await refresh();
  };
  return element("article", { class: "brand-evidence__item" }, [
    element("header", { class: "brand-evidence__item-head" }, [
      element("span", {}, [finding.sourceName ?? finding.source]),
      element("span", { class: "brand-evidence__channel" }, [`${finding.intent} · relevance ${finding.relevanceScore}`]),
      state(finding.status),
      element("small", {}, [formatted(finding.publishedAt ?? finding.firstSeenAt)]),
    ]),
    element("p", { class: "brand-evidence__prompt" }, [
      url ? element("a", { href: url, rel: "noreferrer noopener", target: "_blank" }, [finding.title]) : finding.title,
    ]),
    finding.content ? element("p", { class: "brand-evidence__verdict" }, [String(finding.content).slice(0, 280)]) : null,
    element("div", { class: "brand-evidence__buttons" }, [
      finding.status !== "reviewed" ? brandEvidenceButton("Mark reviewed", setStatus("reviewed")) : null,
      finding.status !== "resolved" ? brandEvidenceButton("Resolve", setStatus("resolved")) : null,
      finding.status !== "dismissed" ? brandEvidenceButton("Dismiss", setStatus("dismissed")) : null,
      brandEvidenceButton("Create follow-up", async () => {
        await api(brandEvidencePath(projectId, "/actions"), {
          method: "POST",
          body: JSON.stringify({ subjectKind: "finding", subjectId: finding.id, title: `Follow up: ${String(finding.title).slice(0, 160)}` }),
        });
        await refresh();
      }),
    ]),
  ]);
}

function brandEvidenceActions(projectId: string, actions: JsonRecord[], refresh: () => Promise<void>) {
  if (!actions.length) return element("p", { class: "brand-evidence__empty" }, ["No follow-ups yet. Create one from an answer or a finding."]);
  return element("ul", { class: "brand-evidence__list" }, actions.map((action) =>
    element("li", {}, [
      state(action.status),
      element("span", {}, [action.title]),
      element("small", {}, [`${action.subjectKind} · ${formatted(action.completedAt ?? action.createdAt)}`]),
      brandEvidenceButton(action.status === "open" ? "Mark done" : "Reopen", async () => {
        await api(brandEvidencePath(projectId, `/actions/${encodeURIComponent(action.id)}`), {
          method: "POST",
          body: JSON.stringify({ status: action.status === "open" ? "completed" : "open" }),
        });
        await refresh();
      }),
    ])));
}

function brandEvidenceChecks(checks: JsonRecord[]) {
  if (!checks.length) return element("p", { class: "brand-evidence__empty" }, ["No checks recorded."]);
  return element("ul", { class: "brand-evidence__list" }, checks.slice(0, 10).map((check) =>
    element("li", {}, [
      state(check.status),
      element("span", {}, [`${check.completed}/${check.attempted} answered · ${check.failed} unavailable`]),
      element("small", {}, [`${check.trigger} · ${formatted(check.startedAt)}`]),
    ])));
}

function brandEvidenceProfile(profile: JsonRecord | null) {
  if (!profile) return null;
  const provider = profile.provider?.mode === "custom-endpoint"
    ? `Custom endpoint · ${profile.provider.model}`
    : "free-ai gateway · auto";
  const competitors = (profile.competitors ?? []).map((competitor: JsonRecord) => competitor.name).join(", ");
  return element("p", { class: "measurement-boundary-note brand-evidence__profile" }, [
    `${profile.brandName}${profile.brandUrl ? ` · ${profile.brandUrl}` : ""}`,
    competitors ? ` · vs ${competitors}` : "",
    ` · ${provider}`,
    ` · schedule ${profile.schedule ?? "manual"}`,
  ]);
}

function brandGrowthTask(task: JsonRecord) {
  const count = (input: unknown) => typeof input === "number" ? input.toLocaleString("en") : "Not measured";
  const receiptUrl = safeHttpUrl(task.receipt?.url);
  const measurementUrl = safeHttpUrl(task.measurement?.url);
  const issueUrl = safeHttpUrl(task.issueUrl);
  const failed = Object.entries(task.review?.checks ?? {}).filter(([, value]) => !(value as JsonRecord).passed);
  return element("article", { class: "brand-evidence__item" }, [
    element("header", { class: "brand-evidence__item-head" }, [state(task.status), element("span", {}, [task.kind]), element("small", {}, [task.week])]),
    element("p", { class: "brand-evidence__prompt" }, [task.title]),
    element("p", { class: "brand-evidence__verdict" }, [task.brief]),
    task.keyword ? element("p", {}, [`Intent: ${task.intent} · Query: ${task.keyword}`]) : null,
    task.baseline ? element("p", { class: "measurement-boundary-note" }, [`Baseline: ${task.baseline}`]) : null,
    safeHttpUrl(task.targetUrl) ? element("p", {}, ["Mapped page: ", element("a", { href: safeHttpUrl(task.targetUrl)!, rel: "noreferrer noopener", target: "_blank" }, [task.targetUrl])]) : null,
    issueUrl ? element("a", { href: issueUrl, rel: "noreferrer noopener", target: "_blank" }, ["Open delivery issue"]) : null,
    task.draft ? createUiControl("details", { class: "brand-evidence__answer" }, [
      createUiControl("summary", {}, ["Current draft"]), element("p", {}, [task.draft.content]),
    ]) : null,
    task.review ? element("p", { class: "measurement-boundary-note" }, [
      `Reviewer: ${task.review.reviewer} · ${failed.length ? `${failed.length} checks need changes` : "All six checks passed"}. Reviewer attestation for this draft.`,
    ]) : null,
    task.review ? createUiControl("details", { class: "brand-evidence__answer" }, [
      createUiControl("summary", {}, ["QA findings"]),
      element("ul", {}, Object.entries(task.review.checks).map(([name, check]) =>
        element("li", {}, [`${name}: ${(check as JsonRecord).passed ? "passed" : "needs changes"} · ${(check as JsonRecord).note}`]))),
    ]) : null,
    receiptUrl ? element("p", {}, ["Publication receipt: ", element("a", { href: receiptUrl, rel: "noreferrer noopener", target: "_blank" }, [receiptUrl]), ` · ${formatted(task.receipt.observedAt)} · supplied evidence`]) : null,
    task.measurement ? element("div", {}, [
      metricGrid([
        { label: "Clicks", value: count(task.measurement.clicks) },
        { label: "Visits", value: count(task.measurement.visits) },
        { label: "Conversions", value: count(task.measurement.conversions) },
      ]),
      element("p", {}, [task.measurement.conclusion]),
      element("p", { class: "measurement-boundary-note" }, [`Window: ${formatted(task.measurement.windowStart)} – ${formatted(task.measurement.windowEnd)}`]),
      element("p", { class: "measurement-boundary-note" }, [task.measurement.attribution]),
      measurementUrl ? element("a", { href: measurementUrl, rel: "noreferrer noopener", target: "_blank" }, ["Measurement source"]) : null,
    ]) : null,
    task.parkReason ? element("p", {}, [`Parked: ${task.parkReason}`]) : null,
    task.completion ? element("p", { class: "measurement-boundary-note" }, [`Review completed: ${task.completion.note} · ${formatted(task.completion.observedAt)}. Execution evidence; growth remains unmeasured.`]) : null,
  ]);
}

async function brandGrowth(projectId: string, refresh: () => Promise<void>) {
  let growth: JsonRecord;
  try { growth = await api(brandEvidencePath(projectId, "/growth")); }
  catch { return empty("Growth cycle unavailable"); }
  return element("div", { class: "brand-evidence__items", "data-growth-cycle": projectId }, [
    element("p", {}, ["Turn observed search and AI gaps into researched briefs, reviewed changes and measured follow-ups. Delivery stays in the product’s own repository."]),
    element("p", { class: "measurement-boundary-note" }, ["Planning creates local work only. Drafts, QA and publication receipts are supplied by your agent. Publication and outreach use the product’s existing workflow."]),
    ...(growth.gaps ?? []).map((gap: string) => element("p", { class: "measurement-boundary-note" }, [gap])),
    brandEvidenceButton("Plan this week", async () => {
      await api(brandEvidencePath(projectId, "/growth"), { method: "POST", body: JSON.stringify({ revision: growth.revision, command: "plan" }) });
      await refresh();
    }),
    element("small", {}, [`${growth.cycles?.length ?? 0} weekly cycles · ${growth.tasks?.length ?? 0} tasks`]),
    ...(growth.tasks ?? []).map(brandGrowthTask),
  ]);
}

function brandEvidenceSetup(projectId: string, view: JsonRecord, project: JsonRecord, refresh: () => Promise<void>) {
  if (document.body.dataset.fleetPreview === "true") {
    const prompts = view.prompts ?? [];
    const profile = view.profile ?? {};
    return createUiControl("details", { class: "brand-evidence__setup" }, [
      createUiControl("summary", {}, ["Saved monitoring settings"]),
      element("div", { class: "disclosure-content" }, [
        element("p", {}, [`Other brand names: ${(profile.aliases ?? []).join(", ") || "None saved"}`]),
        element("p", {}, [`Topics to watch: ${(profile.keywords ?? []).join(", ") || "None saved"}`]),
        element("p", {}, [`Reddit communities: ${(profile.communities ?? []).join(", ") || "None saved"}`]),
        brandEvidenceGroup("Saved prompts", prompts.length, element("ul", { class: "brand-evidence__list" },
          prompts.map((prompt: JsonRecord) => element("li", {}, [prompt.promptText])))),
      ]),
    ]);
  }
  const profile = view.profile ?? {};
  const details = createUiControl("details", { class: "brand-evidence__setup" });
  if (!view.profile) details.open = true;
  details.append(createUiControl("summary", {}, [view.profile ? "Edit brand and prompts" : "Set up brand monitoring"]));
  const content = element("div", { class: "disclosure-content" });
  const form = element("form", { class: "brand-evidence__form" });
  const inputs: Record<string, HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement> = {};
  const field = (name: string, label: string, value: string, multiline = false) => {
    const input = multiline ? createUiControl("textarea", { name, rows: "3" }) : createUiControl("input", { name, type: name === "brandUrl" ? "url" : "text" });
    input.value = value;
    if (name === "brandName") input.required = true;
    inputs[name] = input;
    return element("label", {}, [element("span", {}, [label]), input]);
  };
  form.append(
    field("brandName", "Brand name", profile.brandName ?? project.name ?? projectId),
    field("brandUrl", "Website", profile.brandUrl ?? project.websiteUrl ?? ""),
    field("aliases", "Other brand names · one per line", (profile.aliases ?? []).join("\n"), true),
    field("keywords", "Topics to watch · one per line", (profile.keywords ?? []).join("\n"), true),
    field("competitors", "Competitors · one per line", (profile.competitors ?? []).map((item: JsonRecord) => item.name).join("\n"), true),
    field("communities", "Reddit communities · one per line", (profile.communities ?? []).join("\n"), true),
  );
  const schedule = createUiControl("select", { name: "schedule" }, [
    element("option", { value: "" }, ["Manual"]), element("option", { value: "daily" }, ["Daily"]), element("option", { value: "weekly" }, ["Weekly · Mondays"]),
  ]);
  schedule.value = profile.schedule ?? ""; inputs.schedule = schedule;
  form.append(element("label", {}, [element("span", {}, ["Refresh cadence"]), schedule]));
  const message = element("p", { role: "status", class: "measurement-boundary-note" }, [`${view.readiness?.schedule ?? "Saved schedule unavailable."} Community collection covers the latest 30 days; API checks need an available model connection.`]);
  const save = createUiControl("button", { type: "submit", class: "secondary-action" }, ["Save brand"], { variant: "outline" });
  form.append(save, message);
  const lines = (key: string) => inputs[key].value.split("\n").map((value) => value.trim()).filter(Boolean);
  form.addEventListener("submit", async (event) => {
    event.preventDefault(); save.disabled = true;
    try {
      const existingCompetitors = new Map((profile.competitors ?? []).map((item: JsonRecord) => [item.name, item]));
      await api(brandEvidencePath(projectId, "/profile"), { method: "PUT", body: JSON.stringify({
        ...profile, brandName: inputs.brandName.value, brandUrl: inputs.brandUrl.value,
        aliases: lines("aliases"), keywords: lines("keywords"), communities: lines("communities"),
        competitors: lines("competitors").map((name) => existingCompetitors.get(name) ?? { name }), schedule: schedule.value || null,
      }) });
      await refresh();
    } catch (error) { message.textContent = error instanceof Error ? error.message : "Could not save brand"; save.disabled = false; }
  });
  content.append(form);
  const prompts = view.prompts ?? [];
  content.append(element("h3", {}, ["Saved prompts"]));
  content.append(element("ul", { class: "brand-evidence__list brand-evidence__prompts" }, prompts.map((prompt: JsonRecord) => element("li", {}, [
    element("span", {}, [prompt.promptText]),
    brandEvidenceButton("Remove prompt", async () => {
      await api(brandEvidencePath(projectId, `/prompts/${encodeURIComponent(prompt.id)}/remove`), { method: "POST", body: "{}" });
      await refresh();
    }),
  ]))));
  const promptForm = element("form", { class: "brand-evidence__prompt-form" });
  const prompt = createUiControl("textarea", { name: "promptText", rows: "2", required: "", maxlength: "2000" });
  const add = createUiControl("button", { type: "submit", class: "secondary-action" }, ["Add prompt"], { variant: "outline" });
  promptForm.append(element("label", {}, [element("span", {}, ["Question to ask AI models"]), prompt]), add);
  promptForm.addEventListener("submit", async (event) => {
    event.preventDefault(); add.disabled = true;
    try {
      await api(brandEvidencePath(projectId, "/prompts"), { method: "POST", body: JSON.stringify({ promptText: prompt.value }) });
      await refresh();
    } catch (error) { message.textContent = error instanceof Error ? error.message : "Could not save prompt"; add.disabled = false; }
  });
  content.append(promptForm);
  details.append(content);
  return details;
}

function brandCollectionHistory(collections: JsonRecord[]) {
  if (!collections.length) return element("p", { class: "brand-evidence__empty" }, ["No fresh collection yet. Refresh web evidence to inspect the brand website and look for community mentions."]);
  return element("ul", { class: "brand-evidence__list" }, collections.slice(0, 12).map((run) => element("li", {}, [
    state(run.status),
    element("span", {}, [run.source === "hackernews" ? "Hacker News" : run.source === "reddit" ? "Reddit" : run.source === "reddit_insights" ? "Reddit Insights snapshot" : "Website",
      ` · ${run.query} · `, run.status === "completed" ? (run.source === "website" ? (Number.isInteger(run.matched) ? `${run.matched} configured terms found` : "Page text extracted") : `${run.matched} matched / ${run.received} inspected`) : run.errorMessage ?? "Collecting…"]),
    element("small", {}, [formatted(run.finishedAt ?? run.startedAt)]),
  ])));
}

function brandCommunityComposer(projectId: string, view: JsonRecord, project: JsonRecord, refresh: () => Promise<void>) {
  const preview = document.body.dataset.fleetPreview === "true";
  const section = element("section", { class: "brand-evidence__group" }, [
    element("p", { class: "measurement-boundary-note", "data-owner-mutation": "" }, ["Paste your product URL to find relevant subreddits, prepare post drafts, and find threads where you can contribute."]),
  ]);
  const form = element("form", { class: "brand-evidence__prompt-form", "data-owner-mutation": "" });
  const url = createUiControl("input", { type: "url", name: "websiteUrl", required: "", placeholder: "https://your-product.com" });
  url.value = view.profile?.brandUrl ?? project.websiteUrl ?? "";
  const submit = createUiControl("button", { type: "submit", class: "secondary-action" }, ["Find communities and prepare drafts"], { variant: "outline" });
  const message = element("p", { role: "status", class: "measurement-boundary-note" });
  form.append(element("label", {}, [element("span", {}, ["Product website"]), url]), submit, message);
  form.addEventListener("submit", async (event) => {
    event.preventDefault(); submit.disabled = true;
    message.textContent = "Reading your website, checking communities and preparing drafts…";
    try {
      await api(brandEvidencePath(projectId, "/community-brief"), { method: "POST", body: JSON.stringify({ url: url.value }) });
      await refresh();
    } catch (error) {
      message.textContent = error instanceof Error ? error.message : "Could not prepare community brief";
      submit.disabled = false;
    }
  });
  section.append(form);
  const brief = (view.communityBriefs ?? [])[0];
  if (!brief) {
    section.append(element("p", {}, ["No community brief has been saved."]));
    return section;
  }
  section.append(element("p", { class: "measurement-boundary-note" }, [
    brief.message ?? "Saved community brief", ` · ${formatted(brief.preparedAt)}`,
  ]));
  if (brief.product) section.append(element("p", {}, [brief.product.summary]));
  if ((brief.communities ?? []).length) {
    section.append(element("h4", {}, ["Subreddits"]));
    section.append(element("div", { class: "brand-evidence__items" }, brief.communities.map((community: JsonRecord) => {
      const communityUrl = safeHttpUrl(community.url);
      return element("article", { class: "brand-evidence__item" }, [
        element("header", { class: "brand-evidence__item-head" }, [
          communityUrl ? element("a", { href: communityUrl, target: "_blank", rel: "noreferrer noopener" }, [`r/${community.name}`]) : community.name,
          state(community.status), element("small", {}, [community.rulesStatus === "verified" ? "Rules retrieved" : "Rules unavailable"]),
          community.capturedAt ? element("small", {}, [`Public capture ${formatted(community.capturedAt)}`]) : null,
        ]),
        element("p", {}, [community.reason]),
        community.message ? element("p", { class: "measurement-boundary-note" }, [community.message]) : null,
        (community.rules ?? []).length ? createUiControl("details", {}, [
          createUiControl("summary", {}, ["Community rules"]),
          element("div", { class: "disclosure-content" }, [element("ul", {}, community.rules.map((rule: JsonRecord) => element("li", {}, [`${rule.title}: ${rule.description}`])))]),
        ]) : null,
      ]);
    })));
  }
  if ((brief.threads ?? []).length) {
    section.append(element("h4", {}, ["Threads to contribute to"]));
    section.append(element("ul", { class: "brand-evidence__list brand-evidence__threads" }, brief.threads.map((thread: JsonRecord) => {
      const threadUrl = safeHttpUrl(thread.url);
      return element("li", {}, [
        element("span", {}, [threadUrl ? element("a", { href: threadUrl, target: "_blank", rel: "noreferrer noopener" }, [thread.title]) : thread.title]),
        thread.fitReason ? element("span", { class: "measurement-boundary-note" }, [thread.fitReason]) : null,
        element("small", {}, [`r/${thread.subreddit} · ${formatted(thread.publishedAt)} · ${thread.capturedAt ? `captured ${formatted(thread.capturedAt)}` : `checked ${formatted(thread.checkedAt)}`}`]),
      ]);
    })));
  }
  if ((brief.drafts ?? []).length) section.append(element("h4", {}, ["Post and comment drafts"]));
  for (const draft of brief.drafts ?? []) {
    const draftForm = element("form", { class: "brand-evidence__draft" });
    const title = createUiControl("input", { name: "title", type: "text", maxlength: "300" }); title.value = draft.title ?? "";
    const body = createUiControl("textarea", { name: "body", rows: "8", required: "", maxlength: "8000" }); body.value = draft.body;
    title.readOnly = preview;
    body.readOnly = preview;
    const saved = element("span", { role: "status", class: "measurement-boundary-note" });
    const save = createUiControl("button", { type: "submit", class: "secondary-action" }, ["Save edits"], { variant: "outline" });
    const copy = createUiControl("button", { type: "button", class: "secondary-action" }, [draft.kind === "post" ? "Copy post" : "Copy comment"], { variant: "outline" });
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(draft.kind === "post" ? `${title.value}\n\n${body.value}` : body.value);
        saved.textContent = "Copied";
      } catch { saved.textContent = "Select the draft text to copy it."; }
    });
    const source = safeHttpUrl(draft.sourceUrl);
    draftForm.append(
      element("header", { class: "brand-evidence__item-head" }, [
        element("strong", {}, [`${draft.kind === "post" ? "Post" : "Comment"} · r/${draft.subreddit}`]),
        source ? element("a", { href: source, target: "_blank", rel: "noreferrer noopener" }, [draft.kind === "post" ? "Open subreddit" : "Open source thread"]) : null,
        element("small", {}, [draft.rulesStatus === "verified" ? "Based on retrieved community rules" : "Community rules need review"]),
      ]),
    );
    if (draft.kind === "post") draftForm.append(element("label", {}, [element("span", {}, ["Post title"]), title]));
    draftForm.append(element("label", {}, [element("span", {}, [draft.kind === "post" ? "Post body" : "Comment"]), body]),
      element("div", { class: "brand-evidence__buttons" }, [preview ? null : save, copy, saved]));
    draftForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      if (preview) return;
      save.disabled = true;
      try {
        await api(brandEvidencePath(projectId, `/briefs/${encodeURIComponent(brief.id)}/drafts/${encodeURIComponent(draft.id)}`), {
          method: "POST", body: JSON.stringify({ title: title.value, body: body.value }),
        });
        saved.textContent = "Saved"; save.disabled = false;
      } catch (error) { saved.textContent = error instanceof Error ? error.message : "Could not save"; save.disabled = false; }
    });
    section.append(draftForm);
  }
  return section;
}

function brandWebsiteEvidence(collections: JsonRecord[]) {
  const latest = collections.find((run) => run.source === "website" && run.status === "completed");
  if (!latest?.payload) return null;
  const page = latest.payload;
  const url = safeHttpUrl(page.sourceUrl);
  return element("section", { class: "brand-evidence__group" }, [
    element("h3", {}, ["Website evidence"]),
    element("p", { class: "measurement-boundary-note" }, [`Last successful read ${formatted(page.checkedAt)} · ${age(page.checkedAt)}`]),
    element("strong", {}, [url ? element("a", { href: url, target: "_blank", rel: "noreferrer noopener" }, [page.title || url]) : page.title || "Website"]),
    page.description ? element("p", {}, [page.description]) : null,
    createUiControl("details", { class: "brand-evidence__answer" }, [
      createUiControl("summary", {}, ["Extracted page text"]), element("p", {}, [page.textExcerpt || "No text extracted"]),
    ]),
  ]);
}

async function renderBrandEvidence() {
  const select = document.querySelector<HTMLSelectElement>("[data-brand-evidence-project]");
  const checkButton = document.querySelector<HTMLButtonElement>("[data-brand-evidence-check]");
  const collectButton = document.querySelector<HTMLButtonElement>("[data-brand-evidence-collect]");
  const status = document.querySelector<HTMLElement>("[data-brand-evidence-status]");
  const count = document.querySelector<HTMLElement>('[data-dashboard-count="brand-evidence"]');
  if (!select) return;
  let listing: JsonRecord;
  try { listing = await api("/v1/brand-evidence/projects"); }
  catch { replace("brand-evidence", empty("Brand evidence unavailable · start the Site Health backend to load private evidence.")); return; }
  const profiles: JsonRecord[] = listing.profiles ?? [];
  const projects: JsonRecord[] = (listing.projects ?? []).filter((project: JsonRecord) => includeInactive || project.active);
  if (count) count.textContent = String(profiles.length);
  if (!projects.length) { replace("brand-evidence", empty("No projects available for brand monitoring.")); return; }
  const requested = new URLSearchParams(window.location.search).get("project");
  select.replaceChildren(...projects.map((project) => element("option", { value: project.projectId }, [
    `${project.name}${profiles.some((profile) => profile.projectId === project.projectId) ? "" : " · set up"}${project.active ? "" : " · retained history"}`,
  ])));
  select.value = projects.some((project) => project.projectId === requested) ? requested! : (profiles.find((p) => projects.some((project) => project.projectId === p.projectId && project.active))?.projectId ?? projects[0].projectId);
  let generation = 0;
  let busy = false;
  const show = async () => {
    const version = ++generation;
    if (checkButton) checkButton.disabled = true;
    if (collectButton) collectButton.disabled = true;
    const projectId = select.value;
    const url = new URL(window.location.href); url.searchParams.set("project", projectId); window.history.replaceState(null, "", url);
    replace("brand-evidence", empty("Reading saved brand evidence…"));
    let view: JsonRecord;
    try { view = await api(brandEvidencePath(projectId)); }
    catch {
      if (version === generation && projectId === select.value) replace("brand-evidence", empty("Brand evidence unavailable"));
      return;
    }
    if (version !== generation || projectId !== select.value) return;
    const project = projects.find((item) => item.projectId === projectId)!;
    if (view.profile && !profiles.some((profile) => profile.projectId === projectId)) profiles.push(view.profile);
    if (count) count.textContent = String(profiles.length);
    const selectedOption = select.selectedOptions[0];
    if (selectedOption) selectedOption.textContent = `${view.profile?.brandName ?? project.name}${view.profile ? "" : " · set up"}${project.active ? "" : " · retained history"}`;
    if (checkButton) {
      checkButton.disabled = busy || !view.readiness?.api?.ready || !(view.prompts ?? []).length || !project.active;
      checkButton.title = view.readiness?.api?.reason ?? "Run saved prompts through the configured API model";
    }
    if (collectButton) { collectButton.disabled = busy || !view.profile || !project.active || view.readiness?.community?.ready === false; collectButton.title = view.readiness?.community?.ready === false ? "Community collection unavailable for this project or runtime" : "Collect public community and website evidence"; }
    const refreshCurrent = async () => { if (version === generation && projectId === select.value) await show(); };
    const growthSlot = element("div", {}, ["Reading saved growth cycle…"]);
    replace("brand-evidence", element("div", { class: "brand-evidence" }, [
      brandEvidenceSummary(view),
      brandEvidenceProfile(view.profile),
      createUiControl("details", { class: "brand-evidence__group" }, [createUiControl("summary", {}, [document.body.dataset.fleetPreview === "true" ? "Saved community research" : "Find communities and prepare a contribution"]), element("div", { class: "disclosure-content" }, [brandCommunityComposer(projectId, view, project, refreshCurrent)])]),
      brandEvidenceSetup(projectId, view, project, refreshCurrent),
      view.profile && !view.readiness?.api?.ready ? element("p", { class: "measurement-boundary-note" }, ["API checks need an available model connection. Web evidence and saved history remain available."]) : null,
      brandEvidenceGroup("Collection history", (view.collections ?? []).length, brandCollectionHistory(view.collections ?? [])),
      brandWebsiteEvidence(view.collections ?? []),
      brandEvidenceGroup("Answers", (view.observations ?? []).length, (view.observations ?? []).length
        ? element("div", { class: "brand-evidence__items" }, view.observations.slice(0, 25).map((observation: JsonRecord) => brandEvidenceObservation(projectId, observation, refreshCurrent)))
        : element("p", { class: "brand-evidence__empty" }, ["No answers recorded for this project."])),
      brandEvidenceGroup("Follow-ups", (view.actions ?? []).length, brandEvidenceActions(projectId, view.actions ?? [], refreshCurrent)),
      brandEvidenceGroup("Community findings", (view.findings ?? []).length, (view.findings ?? []).length
        ? element("div", { class: "brand-evidence__items" }, view.findings.slice(0, 25).map((finding: JsonRecord) => brandEvidenceFinding(projectId, finding, refreshCurrent)))
        : element("p", { class: "brand-evidence__empty" }, ["No matching Hacker News or Reddit findings recorded. Check collection history for source availability."])),
      brandEvidenceGroup("Check history", (view.checks ?? []).length, brandEvidenceChecks(view.checks ?? [])),
      element("section", { class: "brand-evidence__group" }, [element("h3", {}, ["Growth cycle"]), growthSlot]),
    ]));
    try {
      const growth = await brandGrowth(projectId, refreshCurrent);
      if (version === generation && projectId === select.value) growthSlot.replaceChildren(growth);
    } catch { growthSlot.textContent = "Saved growth cycle unavailable."; }
  };
  select.onchange = () => { if (status) status.textContent = ""; void show(); };
  const run = async (kind: "checks" | "collect") => {
    const projectId = select.value; busy = true;
    if (checkButton) checkButton.disabled = true;
    if (collectButton) collectButton.disabled = true;
    select.disabled = true;
    if (status) status.textContent = kind === "checks" ? "Running API check…" : "Reading website and community sources…";
    try {
      const result = await api(brandEvidencePath(projectId, `/${kind}`), { method: "POST", body: "{}" });
      if (status) status.textContent = kind === "checks" ? (result.reason ?? result.summary ?? result.status)
        : `Community ${result.status} · ${(result.results ?? []).filter((item: JsonRecord) => item.status === "completed").length} successful searches · Website ${result.website?.status ?? "unavailable"}. See source details below.`;
    } catch (error) { if (status) status.textContent = error instanceof Error ? error.message : "Unavailable"; }
    finally { busy = false; select.disabled = false; await show(); }
  };
  if (checkButton) checkButton.onclick = () => { void run("checks"); };
  if (collectButton) collectButton.onclick = () => { void run("collect"); };
  await show();
}

async function renderPerformance() {
  const payload = await api("/v1/outcomes/performance");
  evidenceTable("performance", payload.rows, "Performance evidence", [signalColumn("psi", "PSI"), signalColumn("lcp", "LCP", " ms")], row => metricGrid([
    { label: "PSI", value: value(row.psi), detail: row.psi?.history ?? "No recorded history" },
    { label: "LCP", value: value(row.lcp, " ms"), detail: row.lcp?.history ?? "No recorded history" },
  ]));
  updateOutcomeTime(payload);
  updateCoverage("performance", payload, ["not-collected", "not-measured", "unknown"]);
}

function updateOutcomeTime(payload?: JsonRecord) {
  const target = document.querySelector<HTMLElement>("[data-outcome-time]");
  if (!target) return;
  const source = payload?.source;
  if (!source) {
    target.textContent = formatted(payload?.generatedAt);
    return;
  }
  const blocker = source.failure?.code
    ? ` · ${String(source.failure.code).toLowerCase().replaceAll("_", " ")}`
    : "";
  const refresh = refreshAttemptLabel(source, formatted);
  target.textContent = `${evidenceStateLabel(source)} · evidence ${formatted(source.observedAt)} · ${refresh}${blocker}`;
}

// Infrastructure spend is billed per account, not per product, and the collector records a cost
// it could not read as `unknown` rather than zero. Both facts are stated on the panel so a
// per-product page never implies a per-product number that was never measured.
function spendPanel(
  spend: JsonRecord,
  outcomePanel: (
    label: string,
    statusValue: string,
    observedAt: string | null | undefined,
    metrics: Array<{ label: string; value: string; detail?: string }>,
    note: string,
  ) => Node,
) {
  const providers = spend.providers ?? [];
  const known = providers.filter((provider: JsonRecord) => provider.spendState === "known");
  const actualCosts = known.flatMap((provider: JsonRecord) => provider.costs ?? [])
    .filter((cost: JsonRecord) => typeof cost.amountUsd === "number" && Number.isFinite(cost.amountUsd));
  const estimates = providers.flatMap((provider: JsonRecord) => provider.estimatedCosts ?? [])
    .filter((cost: JsonRecord) => typeof cost.amountUsd === "number" && Number.isFinite(cost.amountUsd));
  const money = (costs: JsonRecord[]) => `$${costs.reduce((sum, cost) => sum + cost.amountUsd, 0).toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const pressure = providers
    .flatMap((provider: JsonRecord) => provider.quotas ?? [])
    .filter((quota: JsonRecord) => typeof quota.percent === "number" && Number.isFinite(quota.percent))
    .sort((left: JsonRecord, right: JsonRecord) => Number(right.percent) - Number(left.percent))[0];
  const staleEstimate = providers.some((provider: JsonRecord) => provider.estimatedCosts?.length && provider.evidenceStatus === "stale");
  const estimateThrough = providers.find((provider: JsonRecord) => provider.estimatedCosts?.length)?.period?.end;
  return outcomePanel(
    "Infrastructure spend",
    spend.unavailable ? "unavailable" : spend.state ?? "not-collected",
    spend.observedAt,
    [
      {
        label: "Observed cost",
        value: actualCosts.length ? money(actualCosts) : "Unknown",
        detail: actualCosts.length
          ? `${known.length} of ${providers.length} providers reported a cost`
          : "No provider returned a billable amount; unknown is not zero",
      },
      ...(estimates.length ? [{
        label: "Estimated covered charges",
        value: money(estimates),
        detail: `${staleEstimate ? "Last good · " : ""}Assumed $5 base + Workers and D1 row overages${estimateThrough ? ` · through ${estimateThrough.slice(0, 16).replace("T", " ")} UTC` : ""}`,
      }] : []),
      {
        label: "Providers",
        value: providers.length
          ? providers.map((provider: JsonRecord) => `${provider.provider} · ${provider.spendState}`).join(", ")
          : "Not collected",
      },
      {
        label: "Highest quota pressure",
        value: pressure ? `${Number(pressure.percent).toFixed(1)}%` : "Not measured",
        detail: pressure ? String(pressure.metric) : "No quota reading stored",
      },
      {
        label: "Alert",
        value: spend.alert?.severity ?? (spend.state === "not-collected" ? "Not collected" : "None"),
        detail: [
          ...(spend.alert?.reasons ?? []).map((reason: JsonRecord) => reason.detail),
          spend.latestAttempt?.startedAt ? `Latest attempt ${spend.latestAttempt.state === "unavailable" ? "failed or interrupted" : spend.latestAttempt.state} · ${spend.latestAttempt.startedAt.slice(0, 16).replace("T", " ")} UTC` : null,
        ].filter(Boolean).join(" · ") || undefined,
      },
    ],
    [
      "Cloudflare and Turso report account-wide usage. Observed charges and estimated covered charges are shown separately.",
      ...providers.flatMap((provider: JsonRecord) => provider.provider === "cloudflare" ? provider.evidenceGaps ?? [] : []),
    ].join(" "),
  );
}

async function renderProject() {
  const projectId = catalogProjectId(document.body.dataset.projectId);
  if (!projectId) throw new Error("Missing product identifier");
  const [projects, domains, search, awareness, performance, capabilities, clarity, seo, geo, spend] =
    await Promise.all([
      api("/v1/projects"),
      optionalOutcome("/v1/outcomes/domains"),
      optionalOutcome("/v1/outcomes/search"),
      optionalOutcome("/v1/outcomes/ai-awareness"),
      optionalOutcome("/v1/outcomes/performance"),
      optionalCapabilities(),
      optionalOutcome(`/v1/projects/${encodeURIComponent(projectId)}/clarity`),
      optionalOutcome("/v1/outcomes/seo-audit"),
      optionalOutcome("/v1/outcomes/geo-awareness"),
      optionalOutcome("/v1/spend"),
    ]);
  const project = projects.find((item: JsonRecord) => item.id === projectId);
  if (!project) {
    replace("project-detail", empty("Project not found"));
    return;
  }
  const domain = domains.rows.find((row: JsonRecord) => row.projects?.some((item: JsonRecord) => item.projectId === projectId));
  const searchRow = search.rows.find((row: JsonRecord) => row.projectId === projectId);
  const projectIndexCoverage = (search.indexCoverage ?? []).find((row: JsonRecord) => row.projectId === projectId)?.indexCoverage;
  const aiRow = awareness.rows.find((row: JsonRecord) => row.projectId === projectId);
  const performanceRow = performance.rows.find((row: JsonRecord) => row.projectId === projectId);
  const seoRow = seo.rows.find((row: JsonRecord) => row.projectId === projectId);
  const geoRow = geo.rows.find((row: JsonRecord) => row.projectId === projectId);
  const claritySnapshot = clarity.snapshot;
  const clarityMetrics = claritySnapshot?.metrics ?? {};
  const clarityCapabilities = clarity.capabilities ?? {};
  const clarityCapabilitySummary = clarityCapabilities.summary ?? {};
  const clarityCapabilityStates = new Map(
    (clarityCapabilities.capabilities ?? []).map((item: JsonRecord) => [item.id, item.providerState]),
  );
  const journeyProviderVerified = ["smart-events-custom", "funnels"].every(
    (id) => clarityCapabilityStates.get(id) === "provider-verified",
  );
  const sharingDetails = element("section", { class: "profile-section", "aria-label": "Lifecycle and sharing" }, [
    element("h2", {}, ["Lifecycle and sharing"]),
    metricGrid([
      { label: "Development", value: lifecycleLabel(project.lifecycle) },
      { label: "Sharing", value: projectSharingLabel(project) },
    ]),
    createUiControl("details", { class: "evidence-details" }, [createUiControl("summary", {}, ["Sharing assessment and release conditions"]), element("div", { class: "disclosure-content" }, [element("p", {}, [project.sharingReadiness?.reason ?? "No sharing assessment is recorded."])])]),
    project.sharingReadiness?.verifiedAt
      ? element("small", {}, [`Assessed ${shortDate.format(new Date(project.sharingReadiness.verifiedAt))}`]) : null,
    project.lifecycle?.resumeCondition
      ? element("p", {}, [element("strong", {}, ["Resume condition: "]), project.lifecycle.resumeCondition]) : null,
  ]);
  const profileLinks = element("div", { class: "project-profile__links" }, [
    createUiControl("a", { href: `/readiness?pillar=product&tab=effort&project=${encodeURIComponent(project.id)}` }, ["Open product checklist"], { variant: "outline" }),
    project.websiteUrl ? createUiControl("a", { href: project.websiteUrl, target: "_blank", rel: "noreferrer" }, ["Open website ↗"], { variant: "outline" }) : null,
    project.repositoryUrl ? createUiControl("a", { href: project.repositoryUrl, target: "_blank", rel: "noreferrer" }, ["Source ↗"], { variant: "outline" }) : null,
    project.changelogUrl ? createUiControl("a", { href: project.changelogUrl, target: "_blank", rel: "noreferrer" }, ["Changelog ↗"], { variant: "outline" }) : null,
  ]);
  const outcomePanel = (
    label: string,
    statusValue: string,
    observedAt: string | null | undefined,
    metrics: Array<{ label: string; value: string; detail?: string }>,
    note: string,
  ) => element("section", { class: "outcome-panel" }, [
    element("header", {}, [element("div", {}, [element("h3", {}, [label]), element("small", {}, [formatted(observedAt)])]), state(statusValue)]),
    metricGrid(metrics),
    createUiControl("details", { class: "evidence-details" }, [createUiControl("summary", {}, ["Source and methodology"]), element("div", { class: "disclosure-content" }, [element("p", { class: "outcome-panel__note" }, [note])])]),
  ]);
  replace("project-detail", element("div", { class: "project-profile" }, [
    element("nav", { class: "section-jumps", "aria-label": "Product sections" }, [
      element("a", { href: "/projects" }, ["← Projects"]),
      element("a", { href: "#site-evidence-title" }, ["Site evidence"]),
      element("a", { href: "#product-ai-title" }, ["AI role"]),
      element("a", { href: "#capabilities-title" }, ["Fleet skills"]),
    ]),
    element("section", { class: "project-profile__identity" }, [
      element("div", {}, [
        element("div", { class: "project-directory__kicker" }, [
          element("span", {}, [projectAudiencePriorityLabel(project)]),
          state(project.status ?? lifecycleLabel(project.lifecycle)),
          element("span", {}, [projectSharingLabel(project)]),
          state(lifecycleLabel(project.lifecycle)),
        ]),
        element("p", {}, [project.description ?? "Private Fleet product with no public description."]),
      ]),
      profileLinks,
      metricGrid([
        { label: "Product type", value: projectTypeLabel(project) },
        { label: "Priority", value: projectPriorityLabel(project), detail: project.priorityReason ?? "Priority has not been reviewed yet." },
        { label: "Domain / endpoints", value: project.domainLabel ?? project.domains?.[0] ?? "No public domain" },
        { label: "Repository", value: project.repo ?? "Not cataloged" },
        { label: "Deployment", value: project.deployKind ?? "Not configured" },
        { label: "Visibility", value: project.repositoryVisibility ?? "Unknown" },
      ]),
    ]),
    sharingDetails,
    element("section", { class: "profile-section", "aria-labelledby": "product-ai-title" }, [
      element("div", { class: "section-head" }, [element("div", {}, [
        element("p", { class: "eyebrow" }, ["Product capability"]),
        element("h2", { id: "product-ai-title" }, ["How this product works with AI"]),
        element("p", {}, ["AI-powered uses a model. Agent-operable exposes a useful product workflow. AI-enabling helps build, ground or verify AI work. Built with AI alone does not qualify."]),
      ])]),
      metricGrid([
        { label: "Role", value: productAiLabel(project.aiProduct) },
        { label: "Evidence", value: productAiEvidenceLabel(project.aiProduct), detail: project.aiProduct?.reviewedAt ? `Reviewed ${shortDate.format(new Date(project.aiProduct.reviewedAt))}` : undefined },
      ]),
      element("p", {}, [project.aiProduct?.workflow ?? "This product has no recorded AI-role assessment yet."]),
      project.aiProduct?.runtime ? element("p", {}, [element("strong", {}, ["Where it runs: "]), project.aiProduct.runtime]) : null,
      project.aiProduct?.nextLever ? element("p", {}, [element("strong", {}, ["Best next step: "]), project.aiProduct.nextLever]) : null,
      createUiControl("details", { class: "evidence-details" }, [
        createUiControl("summary", {}, ["Source evidence and readiness boundary"]),
        element("div", { class: "disclosure-content" }, [
          element("p", {}, ["This records the product’s AI role, separately from SEO/AI visibility and readiness scores. Source declarations do not prove a released workflow works. CLI, MCP, permissions and fresh-agent qualification remain in the product checklist."]),
          ...(project.aiProduct?.evidence ?? []).map((proof: JsonRecord) => element("div", {}, [
            element("p", {}, [`${proof.path}:${proof.line} · ${proof.revision.slice(0, 12)}`]),
            element("p", {}, [proof.excerpt]),
          ])),
        ]),
      ]),
    ]),
    element("section", { class: "profile-section", "aria-labelledby": "site-evidence-title" }, [
      element("div", { class: "section-head" }, [element("div", {}, [
        element("p", { class: "eyebrow" }, ["Five independent sources"]),
        element("h2", { id: "site-evidence-title" }, ["Site evidence"]),
        element("p", {}, ["Each source keeps its own status and timestamp; missing evidence does not erase the rest."]),
      ])]),
      element("div", { class: "outcome-panel-grid" }, [
        outcomePanel("Domain Rating", sourceStatus(domains, domain?.status), signalTime(domain?.signal), [
          { label: "Ahrefs DR", value: sourceValue(domains, signalValue(domain?.signal)), detail: domain?.signal?.history ?? "No history" },
          { label: "Domains", value: String(project.domains?.length ?? 0) },
        ], domain?.provider === "Ahrefs"
          ? "Domain Rating by Ahrefs."
          : domain?.provider === "Drank archive"
            ? "Domain-rating history from the legacy Drank archive."
            : "No domain-rating observation yet."),
        outcomePanel("Performance", sourceStatus(performance, performanceRow?.status), signalTime(performanceRow?.psi, performanceRow?.lcp), [
          { label: "PSI", value: sourceValue(performance, signalValue(performanceRow?.psi)) },
          { label: "LCP", value: sourceValue(performance, signalValue(performanceRow?.lcp, " ms")) },
          { label: "Accessibility", value: "Pending", detail: "Pour Engine adapter" },
        ], "PSI Swarm supplies speed evidence. Pour Engine will add auditable WCAG passes, violations, incomplete results, and manual review here."),
        outcomePanel("Google Search / SEO", sourceStatus(search, searchRow?.status), signalTime(searchRow?.impressions, searchRow?.clicks), [
          { label: "Impressions", value: sourceValue(search, signalValue(searchRow?.impressions)) },
          { label: "Clicks", value: sourceValue(search, signalValue(searchRow?.clicks)) },
          { label: "CTR", value: sourceValue(search, signalValue(searchRow?.ctr, "%")) },
          { label: "Position", value: sourceValue(search, signalValue(searchRow?.averagePosition)) },
          { label: "Reporting window", value: reportingPeriod(searchRow?.period) },
          { label: "Measured surface / property", value: searchRow?.scope ?? searchRow?.surfaceUrl ?? "Unavailable" },
          { label: projectIndexCoverage?.hostedInventory ? projectIndexCoverage.hostedInventory.state === "fresh" && !["failed", "unavailable"].includes(search.inventorySource?.state ?? "") ? "Current sitemap URLs" : "Last known sitemap URLs" : "Sitemap URLs", value: projectIndexCoverage?.hostedInventory ? String(projectIndexCoverage.hostedInventory.total) : projectIndexCoverage?.state === "no-public-surface" ? "Not applicable" : projectIndexCoverage?.total == null ? indexCoverageCount({ ...projectIndexCoverage, googleReport: null }) : String(projectIndexCoverage.total), detail: projectIndexCoverage?.hostedInventory ? `${formatted(projectIndexCoverage.hostedInventory.observedAt)} · ${projectIndexCoverage.hostedInventory.state}${projectIndexCoverage.hostedInventory.provenance === "migration-public-probe" ? " · migration snapshot" : ""}${search.inventorySource?.state === "failed" ? " · latest refresh incomplete" : ""}` : undefined },
          { label: projectIndexCoverage?.hostedInventory && !projectIndexCoverage.googleReport ? "Historical sitemap indexed" : "Sitemap indexed", value: indexCoverageCount(projectIndexCoverage), detail: projectIndexCoverage?.googleReport ? `${indexCoverageRate(projectIndexCoverage)} · ${projectIndexCoverage.googleReport.totalKnownCount} Google-known sitemap URLs · report ${projectIndexCoverage.googleReport.reportDate}` : indexCoverageRate(projectIndexCoverage) },
        ], `Search Console traffic and sitemap URL Inspection are separate cohorts. ${projectIndexCoverage?.failure ?? ""} Inspection: ${formatted(projectIndexCoverage?.observedAt)}.`),
        outcomePanel("On-page SEO", sourceStatus(seo, seoRow?.status), seoRow?.observedAt, [
          { label: "Passed", value: sourceValue(seo, signalValue(seoRow?.pass)) },
          { label: "Failed", value: sourceValue(seo, signalValue(seoRow?.fail)) },
          { label: "Warnings", value: sourceValue(seo, signalValue(seoRow?.warn)) },
          {
            label: "Blocking checks",
            value: seoRow?.failedChecks?.length ? seoRow.failedChecks.join(", ") : seoRow ? "None" : "Not audited",
          },
        ], "The seo-audit skill probes the live public surface. A surface with zero failures is audited and clean; a surface with no audit reports no counts at all."),
        outcomePanel("GEO / organic ranking", sourceStatus(geo, geoRow?.status), geoRow?.observedAt, [
          { label: "Top three (A)", value: sourceValue(geo, countOf(geoClassCount(geoRow ?? {}, "A"), geoMeasuredTotal(geoRow ?? {}))) },
          { label: "Visible results (A+B)", value: sourceValue(geo, countOf(
            geoClassCount(geoRow ?? {}, "A") !== null && geoClassCount(geoRow ?? {}, "B") !== null ? Number(geoRow?.classes.A) + Number(geoRow?.classes.B) : null,
            geoMeasuredTotal(geoRow ?? {}),
          )) },
          { label: "Absent (C)", value: sourceValue(geo, countOf(geoClassCount(geoRow ?? {}, "C"), geoMeasuredTotal(geoRow ?? {}))) },
          {
            label: "Top-three rate",
            value: sourceValue(geo, signalValue(geoRow?.topThree, "%")),
            detail: geoRow?.status === "retained" ? "Historical rate" : independentGeo(geoRow ?? {}) && !geoRow?.coverage?.complete ? "Partial coverage; rate unmeasured" : geoRow?.runCount > 1 ? `${geoRow.runCount} runs of history` : "Baseline run only",
          },
        ], geoRow?.status === "retained" ? "Historical GEO measurements retained while current provider coverage is unavailable." : independentGeo(geoRow ?? {}) ? (`${geoProviderLabel(geoRow?.hostedImport?.source)} independent-index rankings. ${geoRow?.coverage.observed}/${geoRow?.coverage.expected} queries qualified. ${independentGeoAge(geoRow ?? {})}`) : "GEO Observatory classes each configured query against the live SERP: A = own domain in the top three, B = partial page-one visibility, C = absent."),
        outcomePanel("AI Awareness", sourceStatus(awareness, aiRow?.status), signalTime(aiRow?.mention, aiRow?.recommendation), [
          { label: "Mentioned", value: sourceValue(awareness, signalValue(aiRow?.mention, "%")) },
          { label: "Recommended", value: sourceValue(awareness, signalValue(aiRow?.recommendation, "%")) },
          { label: "Cited", value: sourceValue(awareness, signalValue(aiRow?.citation, "%")) },
          { label: "Average rank", value: sourceValue(awareness, signalValue(aiRow?.averageRank)) },
          { label: "Audit trail", value: "Pending", detail: "Elmo run model" },
        ], "Provider-backed observations remain bounded and source-specific. Elmo's per-prompt, per-engine, citation, and query fan-out mechanics will deepen this audit path."),
        outcomePanel("Clarity / behavior", clarity.unavailable ? "unavailable" : clarity.state, claritySnapshot?.observedAt, [
          { label: "Sessions", value: clarityValue(clarityMetrics.sessions) },
          { label: "Unique browser/device identities", value: clarityValue(clarityMetrics.uniqueBrowsers) },
          { label: "Bot sessions", value: clarityValue(clarityMetrics.botSessions) },
          { label: "Pages / session", value: clarityValue(clarityMetrics.pagesPerSession) },
          { label: "Full baseline", value: clarityValue(clarityCapabilitySummary.desired, " desired") },
          { label: "Conditional", value: clarityValue(clarityCapabilitySummary.conditional) },
          {
            label: "Provider audit",
            value: clarityProviderState(clarityCapabilities.providerState),
          },
          {
            label: "Reread evidence",
            value: `${clarityValue(clarityCapabilitySummary.providerVerified)} verified · ${clarityValue(clarityCapabilitySummary.providerAccounted)} accounted`,
          },
          {
            label: "Smart event + funnel",
            value: journeyProviderVerified
              ? "Verified by reread"
              : clarityCapabilities.journeyState === "ready"
              ? "Ready to configure"
              : clarityCapabilities.journeyState === "discovery-required"
                ? "Needs rendered audit"
                : "Not applicable",
          },
        ], `${clarity.eligibility?.reason ?? "Microsoft Clarity supplies a bounded 24-hour traffic snapshot."} Unique browser/device identities are not registered-account users.`),
        spendPanel(spend, outcomePanel),
      ]),
    ]),
    element("section", { class: "profile-section", "aria-labelledby": "capabilities-title" }, [
      element("div", { class: "section-head" }, [element("div", {}, [
        element("p", { class: "eyebrow" }, ["Operator capability layer"]),
        element("h2", { id: "capabilities-title" }, ["Fleet skills"]),
        element("p", {}, ["Applicable skills remain canonical in SaaS Maker tooling."]),
      ])]),
      element("div", { class: "capability-ledger" }, [
        element("article", {}, [
          element("div", {}, [
            element("h3", {}, ["Applicable skills"]),
            element("p", {}, [capabilities.sources?.skills?.reason ?? "Skill capability state unavailable."]),
            element("small", {}, [(capabilities.skills ?? []).map((item: JsonRecord) => item.id).join(" · ")]),
          ]),
          state(capabilities.sources?.skills?.state),
          createUiControl("a", { href: "https://github.com/sass-maker/saas-maker/tree/main/tooling", target: "_blank", rel: "noreferrer" }, ["Open skill catalog ↗"], { variant: "outline" }),
        ]),
      ]),
    ]),
  ]));
  bindProjectRefresh(project);
}

function wait(milliseconds: number) {
  return new Promise((resolve) => window.setTimeout(resolve, milliseconds));
}

async function completeMetricRun(run: JsonRecord) {
  let current = run;
  for (let attempt = 0; attempt < 80 && current.state === "running"; attempt += 1) {
    await wait(750);
    current = await api(`/v1/metric-runs/${encodeURIComponent(current.runId)}`);
  }
  return current;
}

async function reloadHostedEvidence(render:()=>Promise<void>,status:HTMLElement|null){
  if(status)status.textContent="Loading latest cloud evidence…";
  await render();
  if(status)status.textContent="Latest accepted cloud evidence loaded.";
}

async function runRefreshPlans(
  plans: Array<{ family: string; projectId?: string; scope: "project" | "portfolio" }>,
  status: HTMLElement | null,
) {
  const labels: Record<string, string> = { drank: "Domain Rating", psi: "Performance", search: "Search", ai: "AI awareness" };
  const progress = new Map(plans.map((plan) => [plan.family, "queued"]));
  const announce = () => {
    if (status) status.textContent = plans
      .map((plan) => `${labels[plan.family] ?? plan.family}: ${progress.get(plan.family)}`)
      .join(" · ");
  };
  announce();
  const results = await Promise.allSettled(plans.map(async (plan) => {
    try {
      const run = await api("/v1/metric-runs", { method: "POST", body: JSON.stringify(plan) });
      progress.set(plan.family, run.state ?? "running");
      announce();
      const completed = await completeMetricRun(run);
      progress.set(plan.family, completed.state ?? "unavailable");
      announce();
      return completed;
    } catch (error) {
      progress.set(plan.family, error instanceof Error ? error.message : "unavailable");
      announce();
      throw error;
    }
  }));
  if (status) status.textContent = plans.map((plan, index) => {
    const result = results[index];
    const resultState = result.status === "fulfilled" ? result.value.state : "unavailable";
    const receipt = resultState === "succeeded"
      ? "refreshed"
      : result.status === "fulfilled" && result.value.code === "AHREFS_PARTIAL_RESPONSE"
        ? "partially refreshed; missing targets retained"
      : resultState === "running"
        ? "still running"
        : result.status === "rejected" && result.reason instanceof Error ? result.reason.message : "unavailable";
    return `${labels[plan.family] ?? plan.family}: ${receipt}`;
  }).join(" · ");
  return results;
}

function bindProjectRefresh(project: JsonRecord) {
  const button = document.querySelector<HTMLButtonElement>("[data-project-refresh]");
  const status = document.querySelector<HTMLElement>("[data-project-refresh-status]");
  if (!button || button.dataset.refreshBound === "true") return;
  button.dataset.refreshBound = "true";
  if (!isCurrentProject(project)) {
    button.disabled = true;
    const label = button.querySelector("span");
    if (label) label.textContent = "Refresh unavailable";
    if (status) status.textContent = "Inactive identity · excluded from portfolio refreshes";
    return;
  }
  button.disabled = false;
  const hosted=ownerWorkspaceHosted();
  if(hosted){
    const label=button.querySelector("span");if(label)label.textContent="Reload evidence";
    if(status)status.textContent="Reload the latest accepted cloud observations";
  }else if (status) status.textContent = project.domains?.length
    ? "Product Domain Rating + Performance · portfolio Search"
    : "Portfolio Search · no product domain configured";
  button?.addEventListener("click", async () => {
    if (button.disabled) return;
    const projectPlans = project.domains?.length
      ? [
          { family: "drank", projectId: project.id, scope: "project" as const },
          { family: "psi", projectId: project.id, scope: "project" as const },
        ]
      : [];
    const plans = [
      ...projectPlans,
      { family: "search", scope: "portfolio" as const },
    ];
    button.disabled = true;
    button.classList.add("running");
    if (!hosted && status) status.textContent = "Refreshing product Domain Rating and Performance; Search is portfolio-wide…";
    try {
      if(hosted)await reloadHostedEvidence(renderProject,status);
      else{await runRefreshPlans(plans,status);await renderProject();}
    } catch (error) {
      if (status) status.textContent = error instanceof Error ? error.message : "Refresh unavailable";
    } finally {
      button.disabled = false;
      button.classList.remove("running");
    }
  });
}

function bindProjectRefreshAll() {
  const button = document.querySelector<HTMLButtonElement>("[data-project-refresh-all]");
  const status = document.querySelector<HTMLElement>("[data-project-refresh-status]");
  if (!button || button.dataset.refreshBound === "true") return;
  button.dataset.refreshBound = "true";
  button.addEventListener("click", async () => {
    if (button.disabled) return;
    button.disabled = true;
    button.classList.add("running");
    if(ownerWorkspaceHosted()){
      try{await reloadHostedEvidence(renderProjects,status);}catch(error){if(status)status.textContent=error instanceof Error?error.message:"Evidence unavailable";}
      finally{button.disabled=false;button.classList.remove("running");}
      return;
    }
    if (status) status.textContent = "Refreshing Domain Rating, Performance, and Search…";
    try {
      await runRefreshPlans([
        { family: "drank", scope: "portfolio" },
        { family: "psi", scope: "portfolio" },
        { family: "search", scope: "portfolio" },
      ], status);
      await renderProjects();
    } finally {
      button.disabled = false;
      button.classList.remove("running");
    }
  });
}

function bindPortfolioRefresh() {
  document.querySelectorAll<HTMLButtonElement>("[data-portfolio-refresh]").forEach((button) => {
    const hosted=ownerWorkspaceHosted();
    if(hosted){
      const labels:Record<string,string>={drank:"Reload ratings",search:"Reload search evidence",psi:"Reload performance evidence"};
      button.textContent=labels[button.dataset.portfolioRefresh??""]??"Reload evidence";
    }
    button.addEventListener("click", async () => {
      const family = button.dataset.portfolioRefresh;
      if (!family) return;
      const status = document.querySelector<HTMLElement>(`[data-portfolio-refresh-status="${family}"]`);
      button.disabled = true;
      if (!hosted && status) status.textContent = "Starting…";
      try {
        const view=document.body.dataset.dashboardView;
        const render=view==="domains"?renderDomains:view==="search"?renderSearch:view==="performance"?renderPerformance:null;
        if(hosted){if(render)await reloadHostedEvidence(render,status);return;}
        const run = await api("/v1/metric-runs", {
          method: "POST",
          body: JSON.stringify({ family, scope: "portfolio" }),
        });
        const completed = await completeMetricRun(run);
        if (status) status.textContent = completed.state === "succeeded"
          ? "Refreshed"
          : completed.summary ?? completed.state ?? "Unavailable";
        if(render)await render();
      } catch (error) {
        if (status) status.textContent = error instanceof Error ? error.message : "Unavailable";
      } finally {
        button.disabled = false;
      }
    });
  });
}

async function start() {
  const view = document.body.dataset.dashboardView;
  if (!view) return;
  if (document.body.dataset.fleetPreview !== "true") startLocalUsageTracking({ document, window });
  document.querySelector<HTMLButtonElement>("[data-usage-export]")?.addEventListener("click", () => {
    downloadLocalUsageBundle(document, window);
  });
  // Local workspaces own their state; no provider evidence was loaded here.
  if (document.body.dataset.dashboardEvidence === "false") return;
  try {
    bindPortfolioRefresh();
    if (view === "projects") await renderProjects();
    if (view === "project") await renderProject();
    if (view === "domains") await renderDomains();
    if (view === "search") await renderSearch();
    if (view === "ai-awareness") await renderAiAwareness();
    if (view === "performance") await renderPerformance();
    document.body.dataset.evidenceStatus = "Live evidence";
    window.dispatchEvent(new CustomEvent("site-health:evidence-status",{detail:"Live evidence"}));
  } catch (error) {
    const awarenessState = document.querySelector<HTMLElement>("[data-ai-awareness-state]");
    if (awarenessState) awarenessState.textContent = "Unavailable";
    const failure = element("div", { class: "error-state", role: "alert" }, [
      element("strong", {}, ["Site Health unavailable"]),
      element("span", {}, [error instanceof Error ? error.message : "Unknown backend error"]),
    ]);
    const slots: Record<string, string> = {
      projects: "project-statuses",
      project: "project-detail",
      domains: "domains",
      search: "search",
      "ai-awareness": "ai-awareness",
      performance: "performance",
    };
    if (view === "projects") {
      replace("project-summary", failure);
      replace("project-statuses", failure.cloneNode(true));
    } else if (view === "search") {
      replace("search", failure);
      replace("index-coverage", failure.cloneNode(true));
    } else if (slots[view]) replace(slots[view], failure);
    else document.querySelector<HTMLElement>("[data-dashboard-global-status]")?.replaceChildren(failure);
    document.body.dataset.evidenceStatus = "Offline";
    window.dispatchEvent(new CustomEvent("site-health:evidence-status",{detail:"Offline"}));
  }
}

void start();
