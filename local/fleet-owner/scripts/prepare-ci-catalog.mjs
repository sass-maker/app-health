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
