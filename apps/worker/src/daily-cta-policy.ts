/**
 * CTA policy for the Fleet daily engagement report.
 *
 * The rollout inventory names one existing Clarity CTA candidate for 42
 * products. Clarity is not an App Health event source, so those candidates are
 * useful for product review but cannot be queried as App Health counts.
 * Reportable names enter this map only after a deployed CTA click receives a
 * successful App Health browser-ingest response for its catalog-bound app.
 */

export interface DailyCtaPolicy {
  /** Existing Clarity action name from the Fleet rollout inventory, if any. */
  clarityCandidate: string | null;
  /** App Health event names with qualifying production ingest evidence. */
  qualifiedAppHealthEvents: readonly string[];
  qualification: 'verified' | 'candidate_only' | 'unknown' | 'not_applicable';
}

/** Initial production browser-ingest receipts observed on 2026-09-28. */
const firstQualifiedIndiaDay = '2026-09-28';
/** Anchor's renamed click was received during this India day; retain both names on cutover. */
const anchorClickCutoverIndiaDay = '2026-10-05';
const historicalAnchorEvents = [
  'testflight_status_opened',
  'how_it_works_opened',
  'mac_beta_downloaded',
] as const;
/** Hooks were activated during September 28; silence is measurable from the next full day. */
export const DAILY_CTA_FULL_DAY_START = '2026-09-29';
/** Current names; dailyCtaEventNamesForDate preserves the qualified historical names. */
const verifiedAppHealthEvents: Readonly<Record<string, readonly string[]>> = {
  anchor: ['testflight_status_opened', 'how_it_works_opened', 'mac_beta_download_clicked'],
  'agent-testing': ['tools_catalog_opened', 'experiment_results_opened'],
  'ai-game': ['play_now_clicked', 'game.begin.clicked'],
  'anime-list': ['cta_search', 'cta_discover', 'cta_stats'],
  'app-health': ['release_status_opened', 'project_add_started'],
  browserdaddy: ['release_status_opened', 'mac_download_clicked'],
  calorie: ['cta_testflight', 'cta_look_inside'],
  codevetter: ['benchmark_opened', 'download.release'],
  contextdaddy: ['how_it_works_opened', 'release_details_opened'],
  daddyrad: ['app.performance.opened', 'app.storage.opened'],
  'email-manager': ['kinetic.cta.hero_connect_gmail', 'kinetic.cta.nav_open_app'],
  'every-song-is-a-website': ['song_world_opened', 'song_listen_clicked'],
  'field-track': ['manager_dashboard_opened', 'employee_onboarding_opened'],
  'free-ai': ['access_requirements.opened', 'provider_status.opened'],
  gitstat: ['cta.source_repository_opened', 'cta.analysis_started'],
  'high-signal': ['signals.browse_opened', 'track_record.opened', 'source.explored'],
  'issue-pages': ['repository_reader_opened', 'publish_started'],
  karte: ['page_creation_opened', 'live_profile_opened'],
  kith: ['how_it_works_opened', 'testflight_status_opened'],
  'knowledge-base': ['integration.contract.opened', 'integration.examples.opened'],
  live: ['catalog_opened'],
  techdata: ['food.recipe_lookup_succeeded'],
  looptv: ['looptv.cta.start_watching', 'looptv.cta.browse_stations'],
  mashup: ['proof.construction.clicked', 'local.run.clicked'],
  'meme-lab': ['paired_run_started', 'feedback_choice_clicked'],
  'chatgpt-memory-insights': ['capabilities_opened', 'analysis_opened'],
  mentionpilot: ['free_check.opened', 'workspace.sign_in.opened'],
  motion: ['how_it_works_opened', 'testflight_status_opened'],
  'nutrition-formula-engine': ['formula_checked', 'report_downloaded'],
  'nomad-data-adventure': ['comparison_opened', 'shortlist_export_clicked'],
  'on-record': ['cta.inspect_receipt', 'cta.search_evidence', 'cta.browse_books_tools'],
  'open-historia': ['hero.play.clicked', 'closing.play.clicked'],
  pace: ['pace_download_cta_clicked', 'pace_pricing_cta_clicked'],
  performancedaddy: ['source_opened', 'mac_download_clicked'],
  'ph-catalog': ['sample_opened', 'newsletter_widget_interacted'],
  posttrainllm: ['quickstart_opened', 'specialist_proof_opened'],
  'reddit-insights': ['source_thread_opened', 'post_search_submitted'],
  reader: ['sample_opened', 'library_opened'],
  'research-papers': ['reading_paths_opened', 'paper_search_started'],
  rolepatch: ['free_tools_opened', 'workspace_opened'],
  'saas-maker': ['directory_opened', 'spotlight_opened'],
  'sarthakagrawal-personal': ['projects_opened', 'case_study_opened'],
  setline: ['testflight_status_opened', 'product_preview_opened'],
  significanthobbies: ['apps_explored', 'kith_opened'],
  starboard: ['public_catalog_browsed', 'project_preview_cta_clicked'],
  storagedaddy: ['download.clicked', 'source_opened'],
  'swe-interview-prep': [
    'cta.daily_priority',
    'cta.open_practice_workspace',
    'cta.start_practice_problem',
  ],
  'web-playables': ['game_opened', 'source_repository_opened'],
  'what-it-takes-to-win': ['journey_continued', 'archive_opened'],
};

const candidateNames: Readonly<Record<string, string>> = {
  codevetter: 'benchmark_opened',
  pace: 'download_opened',
  posttrainllm: 'quickstart_opened',
  live: 'hobby_finder_opened',
  'saas-maker': 'directory_opened',
  gitstat: 'analysis_started',
  'email-manager': 'gmail_connect_opened',
  'chatgpt-memory-insights': 'capabilities_opened',
  'high-signal': 'signals_opened',
  'on-record': 'claim_search_opened',
  'issue-pages': 'publish_opened',
  'research-papers': 'reading_paths_opened',
  'knowledge-base': 'agent_contract_opened',
  significanthobbies: 'private_hub_opened',
  'anime-list': 'anime_search_opened',
  looptv: 'watch_started',
  reader: 'sample_opened',
  'swe-interview-prep': 'curriculum_opened',
  calorie: 'testflight_status_opened',
  setline: 'testflight_status_opened',
  kith: 'testflight_status_opened',
  rolepatch: 'free_tools_opened',
  karte: 'page_creation_opened',
  starboard: 'catalog_opened',
  'app-health': 'release_status_opened',
  mashup: 'receipt_opened',
  motion: 'testflight_status_opened',
  'web-playables': 'play_idle_startup',
  'what-it-takes-to-win': 'evidence_room_opened',
  'sarthakagrawal-personal': 'projects_opened',
  'field-track': 'manager_dashboard_opened',
  'reddit-insights': 'source_thread_opened',
  anchor: 'mac_beta_download_clicked',
  storagedaddy: 'source_opened',
  browserdaddy: 'release_status_opened',
  performancedaddy: 'source_opened',
  'meme-lab': 'paired_run_started',
  'nutrition-formula-engine': 'formula_checked',
  'every-song-is-a-website': 'song_world_opened',
  contextdaddy: 'download_opened',
  mentionpilot: 'brand_check_opened',
  daddyrad: 'app_card_opened',
};

const productsWithoutCandidate = [
  'techdata',
  'domain-inbox',
  'site-health',
  'chatgpt-connections',
  'fleet-social',
  'free-ai',
  'ios-landings',
  'ai-game',
  'open-historia',
  'ph-catalog',
  'nomad-data-adventure',
  'slow-serp',
  'unified-portfolio',
  'agent-testing',
  'war-chest',
] as const;

/** These products have no visitor-facing primary action in their current form. */
export const DAILY_CTA_NOT_APPLICABLE_IDS = [
  'domain-inbox',
  'site-health',
  'chatgpt-connections',
  'fleet-social',
  'ios-landings',
  'slow-serp',
  'unified-portfolio',
  'war-chest',
] as const;
const notApplicableIds = new Set<string>(DAILY_CTA_NOT_APPLICABLE_IDS);

/** Policies for linked catalog products; candidate names never become report counts. */
export const DAILY_CTA_POLICY: Readonly<Record<string, DailyCtaPolicy>> = Object.freeze(
  Object.fromEntries([
    ...Object.entries(candidateNames).map(([catalogId, clarityCandidate]) => [
      catalogId,
      {
        clarityCandidate,
        qualifiedAppHealthEvents: verifiedAppHealthEvents[catalogId] ?? [],
        qualification: verifiedAppHealthEvents[catalogId] ? 'verified' : 'candidate_only',
      } satisfies DailyCtaPolicy,
    ]),
    ...productsWithoutCandidate.map((catalogId) => [
      catalogId,
      {
        clarityCandidate: null,
        qualifiedAppHealthEvents: verifiedAppHealthEvents[catalogId] ?? [],
        qualification: verifiedAppHealthEvents[catalogId]
          ? 'verified'
          : notApplicableIds.has(catalogId)
            ? 'not_applicable'
            : 'unknown',
      } satisfies DailyCtaPolicy,
    ]),
  ]),
);

/** Only qualified App Health event names may be passed to report composition. */
export const DAILY_CTA_REPORT_EVENT_NAMES: Readonly<Record<string, readonly string[]>> =
  Object.freeze(
    Object.fromEntries(
      Object.entries(DAILY_CTA_POLICY)
        .filter(([, policy]) => policy.qualifiedAppHealthEvents.length > 0)
        .map(([catalogId, policy]) => [catalogId, policy.qualifiedAppHealthEvents]),
    ),
  );

// Production Events readback on Dec 25 (India). The new names have receipts,
// but only the next complete day can establish an unobserved zero.
const requalificationDay = '2026-12-25';
// A removed hook cannot support a zero. Preserve actual receipts during
// uncertain deployment windows and until replacement hooks are verified.
export function observedOnlyCtaIds(date: string): string[] {
  const ids: string[] = [];
  if (date >= '2026-10-02' && date <= requalificationDay) ids.push('live');
  if (date >= '2026-12-08' && date <= requalificationDay) ids.push('techdata');
  if (date >= '2026-11-28') ids.push('daddyrad');
  if (browserCollectionPaused('high-signal', date)) ids.push('high-signal');
  return ids;
}
const historicalLiveEvents = ['hobby_finder_opened', 'hobby_timeline_builder_opened'];

// High Signal #355 disabled routine browser collection. Keep actual observations.
export function browserCollectionPaused(id: string, date: string) {
  return id === 'high-signal' && date >= '2026-12-04';
}

export function dailyCtaEventNamesForDate(
  date: string,
): Readonly<Record<string, readonly string[]>> {
  if (date < firstQualifiedIndiaDay) return {};
  // The new demo hooks were verified on the deployed page with intercepted
  // requests. Never infer zero until authenticated receipt qualification.
  if (date >= requalificationDay)
    return {
      ...DAILY_CTA_REPORT_EVENT_NAMES,
      daddyrad: ['demo_opened', 'demo_result_opened'],
      ...(date === requalificationDay
        ? { live: [...historicalLiveEvents, ...DAILY_CTA_REPORT_EVENT_NAMES.live] }
        : {}),
    };
  const names = { ...DAILY_CTA_REPORT_EVENT_NAMES };
  if (date < '2026-12-08') delete names.techdata;
  names.live =
    date < '2026-10-10' ? historicalLiveEvents : [...historicalLiveEvents, ...names.live!];
  if (date <= anchorClickCutoverIndiaDay) {
    names.anchor =
      date === anchorClickCutoverIndiaDay
        ? [...historicalAnchorEvents, 'mac_beta_download_clicked']
        : historicalAnchorEvents;
  }
  return names;
}
