// Only completed actions with a known producer. Never infer a completion
// from a start, reach, or generic CTA. Event names are scoped by catalog ID.
const actions = new Map([
  ['what-it-takes-to-win', ['archive_research_opened', 'Research notes opened from Explore']],
  ['knowledge-base', ['search.results_rendered', 'Nonempty search results displayed']],
  ['saas-maker', ['project_detail_viewed', 'Current project details rendered']],
  ['app-health', ['report.rendered', 'Analytics reports rendered (first per document)']],
  ['posttrainllm', ['cook_completed', 'Kitchen runs completed after an optimizer step']],
  ['techdata', ['food.recipe_lookup_succeeded', 'Successful recipe lookups']],
  ['nutrition-formula-engine', ['formula_checked', 'Completed formula checks']],
  ['meme-lab', ['recommendation.result_shown', 'Recommendations displayed']],
  [
    'sarthakagrawal-personal',
    ['project_link_clicked', 'Outbound product link activations (first per document)'],
  ],
  ['ai-game', ['game.first_walk', 'First player-controlled movement']],
  ['looptv', ['looptv.playback.sustained_30s', 'Sustained playback for 30 seconds']],
  ['web-playables', ['game_progressed', 'Gameplay milestones reported on return to the hub']],
]);

interface ActionReport {
  from: number;
  to: number;
  sampled: boolean;
  source: string;
  events: readonly { name: string; count: number; last_seen: number }[];
}

export function observedAction(id: string, report: ActionReport) {
  const mapping = actions.get(id);
  if (!mapping || report.sampled || report.source !== 'analytics-engine') return null;
  const matches = report.events.filter((row) => row.name === mapping[0]);
  const row = matches[0];
  if (
    matches.length !== 1 ||
    !row ||
    !Number.isSafeInteger(row.count) ||
    row.count <= 0 ||
    !Number.isSafeInteger(row.last_seen) ||
    row.last_seen < report.from ||
    row.last_seen >= report.to
  )
    return null;

  // This is a receipt count only. A successful receipt cannot distinguish
  // owner, automated and organic use or prove complete collection.
  return {
    count: row.count,
    definition: mapping[1]!,
    lastUsedAt: new Date(row.last_seen).toISOString(),
    qualified: false as const,
    precision: 'lower_bound' as const,
    coverage: 'partial' as const,
  };
}
