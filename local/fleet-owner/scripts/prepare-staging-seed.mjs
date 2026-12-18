#!/usr/bin/env node
import { existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

import { prepareStagingSeed, prepareProductionSeed, STAGING_SEED_MAX_BYTES } from '../apps/backend/cloudflare/staging-seed.mjs';
import { exportNativeDashboardSnapshot, exportStoreSnapshot, migrationBundle } from '../apps/backend/lib/store-snapshot.mjs';

const names = ['dashboard', 'brand', 'app-store', 'evidence', 'revision', 'watermark', 'output'];
const { values } = parseArgs({ options: Object.fromEntries([...names, 'stage', 'production'].map(name => [name, { type: 'string' }])) });
if (Boolean(values.stage) === Boolean(values.production) || names.some(name => !values[name])) {
  throw new Error('Required options: --stage or --production <identity> and ' + names.map(name => '--' + name + ' <value>').join(' '));
}

const output = resolve(values.output);
let directory = realpathSync(dirname(output));
while (true) {
  if (existsSync(join(directory, '.git'))) throw new Error('Save private staging data outside Git checkouts');
  const parent = dirname(directory);
  if (parent === directory) break;
  directory = parent;
}

const now = new Date().toISOString();
const stores = {};
for (const name of ['dashboard', 'brand', 'app-store']) {
  const database = new DatabaseSync(values[name], { readOnly: true });
  try {
    database.exec('BEGIN');
    stores[name] = name === 'dashboard'
      ? exportNativeDashboardSnapshot(database, { now })
      : exportStoreSnapshot(database, name, { now });
  } finally {
    database.close();
  }
}
const migration = migrationBundle(stores, { sourceRevision: values.revision, watermark: values.watermark, now });
const seed = (values.production ? prepareProductionSeed : prepareStagingSeed)(values.production ?? values.stage, migration, JSON.parse(readFileSync(values.evidence, 'utf8')));
const document = JSON.stringify(seed);
if (Buffer.byteLength(document) > STAGING_SEED_MAX_BYTES) throw new Error('Staging seed exceeds the import bound');
const temporary = mkdtempSync(join(realpathSync(dirname(output)), '.staging-seed-'));
const pending = join(temporary, 'seed.json');
try {
  writeFileSync(pending, document, { mode: 0o600, flag: 'wx' });
  linkSync(pending, output);
} finally {
  if (existsSync(pending)) unlinkSync(pending);
  rmdirSync(temporary);
}
console.log(JSON.stringify({ stageId: seed.stageId, digest: seed.digest, stores: Object.keys(stores) }));
