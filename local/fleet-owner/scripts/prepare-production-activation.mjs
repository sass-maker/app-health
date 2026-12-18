#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { canonicalJson } from '../apps/backend/lib/store-snapshot.mjs';
import { prepareProductionSeed } from '../apps/backend/cloudflare/staging-seed.mjs';
import { prepareProductionActivation } from '../apps/backend/cloudflare/production-activation.mjs';

const names = ['seed', 'policy', 'output'];
const { values } = parseArgs({ options: Object.fromEntries(names.map(name => [name, { type: 'string' }])) });
if (names.some(name => !values[name])) throw new Error('Required options: --seed <file> --policy <file> --output <file>');
const output = resolve(values.output);
let directory = realpathSync(dirname(output));
while (true) {
  if (existsSync(join(directory, '.git'))) throw new Error('Save private production data outside Git checkouts');
  const parent = dirname(directory);
  if (parent === directory) break;
  directory = parent;
}
const seed = JSON.parse(readFileSync(values.seed, 'utf8'));
const prepared = prepareProductionSeed(seed.stageId, seed.migration, seed.evidence);
if (canonicalJson(seed) !== canonicalJson(prepared)) throw new Error('Production seed integrity mismatch');
const policy = JSON.parse(readFileSync(values.policy, 'utf8'));
const activation = prepareProductionActivation({ ownerStoreId: prepared.stageId, seedDigest: prepared.digest,
  sourceRevision: prepared.migration.sourceRevision, watermark: prepared.migration.watermark,
  expectedRevision: 1, collectors: policy.collectors, externalCollectors: policy.externalCollectors });
writeFileSync(output, JSON.stringify(activation), { mode: 0o600, flag: 'wx' });
console.log(JSON.stringify({ ownerStoreId: activation.ownerStoreId, digest: activation.digest }));
