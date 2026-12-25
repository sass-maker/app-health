import { describe, expect, it } from 'vitest';
import {
  DAILY_CTA_POLICY,
  DAILY_CTA_NOT_APPLICABLE_IDS,
  DAILY_CTA_REPORT_EVENT_NAMES,
  dailyCtaEventNamesForDate,
  observedOnlyCtaIds,
} from '../src/daily-cta-policy.js';

describe('daily CTA policy', () => {
  it('covers the rollout scope while distinguishing verified events from candidates', () => {
    expect(Object.keys(DAILY_CTA_POLICY)).toHaveLength(57);
    expect(
      Object.values(DAILY_CTA_POLICY).filter((policy) => policy.qualification === 'candidate_only'),
    ).toHaveLength(0);
    expect(
      Object.values(DAILY_CTA_POLICY).filter((policy) => policy.qualification === 'verified'),
    ).toHaveLength(49);
    expect(DAILY_CTA_POLICY.posttrainllm).toMatchObject({
      clarityCandidate: 'quickstart_opened',
      qualification: 'verified',
      qualifiedAppHealthEvents: ['quickstart_opened', 'specialist_proof_opened'],
    });
    expect(
      Object.values(DAILY_CTA_POLICY).filter((policy) => policy.qualification === 'unknown'),
    ).toHaveLength(0);
    expect(DAILY_CTA_POLICY['app-health']).toMatchObject({
      clarityCandidate: 'release_status_opened',
      qualification: 'verified',
      qualifiedAppHealthEvents: ['release_status_opened', 'project_add_started'],
    });
    expect(DAILY_CTA_POLICY['site-health']).toMatchObject({
      clarityCandidate: null,
      qualification: 'not_applicable',
      qualifiedAppHealthEvents: [],
    });
    expect(DAILY_CTA_POLICY['domain-inbox']).toEqual({
      clarityCandidate: null,
      qualification: 'not_applicable',
      qualifiedAppHealthEvents: [],
    });
    expect(DAILY_CTA_NOT_APPLICABLE_IDS).toContain('domain-inbox');
    expect(DAILY_CTA_NOT_APPLICABLE_IDS).toHaveLength(8);
    expect(
      Object.values(DAILY_CTA_POLICY).filter((policy) => policy.qualification === 'not_applicable'),
    ).toHaveLength(8);
    expect(
      Object.values(DAILY_CTA_POLICY)
        .filter((policy) => policy.qualification === 'verified')
        .every(
          (policy) =>
            policy.qualifiedAppHealthEvents.length >= 1 &&
            policy.qualifiedAppHealthEvents.length <= 3,
        ),
    ).toBe(true);
  });

  it('reports only App Health events with production ingest receipts', () => {
    expect(DAILY_CTA_REPORT_EVENT_NAMES).toEqual({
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
    });
  });

  it('leaves days before the first production qualification unknown', () => {
    expect(dailyCtaEventNamesForDate('2026-09-27')).toEqual({});
    expect(dailyCtaEventNamesForDate('2026-09-28').anchor).toEqual([
      'testflight_status_opened',
      'how_it_works_opened',
      'mac_beta_downloaded',
    ]);
  });
  it('preserves legacy Anchor counts and both click names on the cutover day', () => {
    const historical = dailyCtaEventNamesForDate('2026-10-04');
    const cutover = dailyCtaEventNamesForDate('2026-10-05');
    const current = dailyCtaEventNamesForDate('2026-10-06');
    expect(historical.anchor).toEqual([
      'testflight_status_opened',
      'how_it_works_opened',
      'mac_beta_downloaded',
    ]);
    expect(cutover.anchor).toEqual([...historical.anchor!, 'mac_beta_download_clicked']);
    expect(current.anchor).toEqual(DAILY_CTA_REPORT_EVENT_NAMES.anchor);
    expect(current.anchor).not.toContain('mac_beta_downloaded');
    for (const catalogId of Object.keys(current).filter((id) => id !== 'anchor')) {
      expect(historical[catalogId]).toEqual(current[catalogId]);
      expect(cutover[catalogId]).toEqual(current[catalogId]);
    }
    expect(DAILY_CTA_POLICY.anchor?.clarityCandidate).toBe('mac_beta_download_clicked');
  });
  it('preserves recorded actions without inferring zeros across hook changes', () => {
    expect(observedOnlyCtaIds('2026-10-01')).toEqual([]);
    expect(observedOnlyCtaIds('2026-10-02')).toEqual(['live']);
    expect(observedOnlyCtaIds('2026-11-28')).toEqual(['live', 'daddyrad']);
    expect(observedOnlyCtaIds('2026-12-25')).toEqual([
      'live',
      'techdata',
      'daddyrad',
      'high-signal',
    ]);
    expect(observedOnlyCtaIds('2026-12-26')).toEqual(['daddyrad', 'high-signal']);
    expect(dailyCtaEventNamesForDate('2026-12-07').techdata).toBeUndefined();
    expect(dailyCtaEventNamesForDate('2026-12-08').techdata).toEqual([
      'food.recipe_lookup_succeeded',
    ]);
    const previous = dailyCtaEventNamesForDate('2026-10-09');
    expect(previous.techdata).toBeUndefined();
    expect(previous.live).toEqual(['hobby_finder_opened', 'hobby_timeline_builder_opened']);
    const cutover = dailyCtaEventNamesForDate('2026-12-25');
    expect(cutover.live).toEqual([...previous.live!, 'catalog_opened']);
    expect(cutover.techdata).toEqual(['food.recipe_lookup_succeeded']);
    expect(dailyCtaEventNamesForDate('2026-12-26')).toEqual({
      ...DAILY_CTA_REPORT_EVENT_NAMES,
      daddyrad: ['demo_opened', 'demo_result_opened'],
    });
  });
});
