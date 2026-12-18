import { measurementCoverage } from './measurement-contract.mjs';
import { hasRequirementAssessment } from './readiness-model.mjs';

export function weeklyReviewWeek(now) {
  const date = new Date(now);
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return date.toISOString().slice(0, 10);
}

export function buildWeeklyReview({projection, previous=null, now=projection.generatedAt}) {
  const week = weeklyReviewWeek(now);
  const baseline = previous?.week === week ? previous.baseline : previous?.projects ?? null;
  const projects = projection.projects.map(project => ({
    id: project.id, name: project.name, revision: project.revision, scores: project.scores,
    nextLevers: project.state.nextLevers, evidence: project.evidence,
    changedSinceBaseline: baseline ? JSON.stringify(baseline.find(row => row.id === project.id)?.scores) !== JSON.stringify(project.scores) : null,
  }));
  const report = { schemaVersion: 1, week, generatedAt: now, baseline, projects,
    counts: { currentProducts: projects.length, assessedProducts: projection.projects.filter(project => Object.keys(project.state.requirements).length || Object.values(project.state.checklist ?? {}).some(hasRequirementAssessment) || Object.keys(project.state.benchmarks).length).length,
      measurementCoverage: measurementCoverage(projects.flatMap(project => project.evidence)),
      productsWithCurrentEvidence: projects.filter(project => project.evidence.some(row => row.measurement?.state === 'current')).length,
      productsWithNumericEvidence: projects.filter(project => project.evidence.some(row => typeof row.value === 'number')).length },
    policy: 'Complete one selected lever, attach dated proof, then compare the same definitions/windows. Unknown measurements are not zero; evidence collection alone is not score improvement.',
  };
  return report;
}
