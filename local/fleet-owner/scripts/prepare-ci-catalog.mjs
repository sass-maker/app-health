#!/usr/bin/env node

import { existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const operationsPath = resolve(
  repositoryRoot,
  'catalog/generated/operations.json',
);

// A local owner checkout may link to the canonical private dataset. Fixtures
// belong only in a checkout without that data, never through a live symlink.
if (existsSync(resolve(repositoryRoot, 'catalog/projects.json')) ||
    (existsSync(operationsPath) && lstatSync(operationsPath).isSymbolicLink())) {
  throw new Error('Refusing to replace owner catalog data with a CI fixture');
}

const projects = [
  { id: 'sample-web', name: 'Sample web project', status: 'active' },
  { id: 'sample-native', name: 'Sample native project', status: 'active' },
];

mkdirSync(dirname(operationsPath), { recursive: true });
writeFileSync(operationsPath, `${JSON.stringify({ projects }, null, 2)}\n`);
console.log(`Prepared CI catalog fixture for ${projects.length} synthetic projects`);

const configRoot = resolve(repositoryRoot, 'apps/backend/config');
const roots = Array.from({ length: 11 }, (_, index) => ({
  rootDomain: `sample-${index + 1}.example`,
  projectId: `sample-${index + 1}`,
  collision: { state: 'clear', note: 'Synthetic brand and independent example domain for CI.' },
}));
const searchQueries = roots.map((root) => ({
  ...root,
  queries: ['brand', 'exact-domain', 'category', 'problem'].map((kind) => ({
    id: `${root.projectId}-${kind}`,
    kind,
    text: `${root.projectId} ${kind}`,
    status: 'active',
  })),
}));
const actions = Object.fromEntries([
  ['nomad-data-adventure', 'Retained TechData source component'],
  ['ph-catalog', 'Retained TechData source component'],
  ['research-papers', 'Retained TechData source component'],
  ['reddit-insights', 'Retained TechData source component'],
  ['shoulders', 'inactive, CI/deploy workflows remain'],
  ['on-record', 'Retained TechData Podcast source component'],
].map(([id, reason]) => [id, { disposition: 'ignored', reason }]));
const fixtures = {
  'ai-visibility.json': { schemaVersion: 1, scheduleIntent: { enabled: false }, projects: [] },
  'capabilities.json': { schema: 'site-health.capabilities.v1', skills: [] },
  'project-actions-policy.json': { schemaVersion: 1, projects: actions },
  'root-brands.json': {
    version: 1,
    brands: roots.map(({ rootDomain, projectId }) => ({ rootDomain, canonicalName: projectId, alternateNames: [] })),
  },
  'root-search-queries.json': { version: 1, cadence: 'weekly', roots: searchQueries },
};
for (const [filename, fixture] of Object.entries(fixtures)) {
  writeFileSync(resolve(configRoot, filename), `${JSON.stringify(fixture, null, 2)}\n`, { flag: 'wx' });
}
