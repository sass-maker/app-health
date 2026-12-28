import { workflowEvidence } from './workflow-evidence.mjs';

// The same production events as the App Health web export. Do not turn
// omitted top events, samples or start clicks into completed actions.
export const actions = new Map([
  ['what-it-takes-to-win', ['archive_research_opened', 'Research notes opened from Explore']],
  ['high-signal', ['signal.proof_exposed', 'Signal pages showing both headline and citation']],
  ['knowledge-base', ['search.results_rendered', 'Nonempty search results displayed']],
  ['saas-maker', ['project_detail_viewed', 'Current project details rendered']],
  ['app-health', ['report.rendered', 'Analytics reports rendered (first per document)']],
  ['posttrainllm', ['cook_completed', 'Kitchen runs completed after an optimizer step']],
  ['techdata', ['food.recipe_lookup_succeeded', 'Successful recipe lookups']],
  ['nutrition-formula-engine', ['formula_checked', 'Completed formula checks']],
  ['meme-lab', ['recommendation.result_shown', 'Recommendations displayed']],
  ['sarthakagrawal-personal', ['project_link_clicked', 'Outbound product link activations (first per document)']],
  ['ai-game', ['game.first_walk', 'First player-controlled movement']],
  ['anime-list', ['anime.completed', 'Anime titles marked completed (first qualifying save per document)']],
  ['looptv', ['looptv.playback.sustained_30s', 'Sustained playback for 30 seconds']],
  ['web-playables', ['game_progressed', 'Gameplay milestones reported on return to the hub']],
]);

export function primaryReceipt(id, report, checkedAt) {
  const action = actions.get(id);
  if (!action || report.source !== 'analytics-engine' || report.sampled !== false) return null;
  const matching = report.events.filter(event => event?.name === action[0]);
  if (matching.length !== 1) return null;
  const { count, last_seen: last } = matching[0];
  if (![last, report.from, report.to].every(Number.isSafeInteger) || last < report.from || last >= report.to) return null;
  return workflowEvidence({
    tracking: 'partial', checkedAt, windowStart: new Date(report.from).toISOString(),
    windowEnd: new Date(report.to).toISOString(), evidence: [{ source: 'App Health · ' + action[0] }],
    core: { count, definition: action[1], qualified: false, precision: 'lower_bound',
      coverage: 'partial', lastUsedAt: new Date(last).toISOString() },
  });
}
