#!/usr/bin/env node
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { projectFleetMetricSummary } from './readiness-summary.mjs';

const [requestedPath] = process.argv.slice(2);
if (!requestedPath || process.argv.length !== 3) {
  throw new Error('Usage: node scripts/export-fleet-metrics.mjs <new-private-json-path>');
}

const evidenceRoot = await realpath(resolve(homedir(), '.fleet'));
const output = resolve(requestedPath);
const parent = await realpath(dirname(output));
if (parent !== evidenceRoot && !parent.startsWith(evidenceRoot + '/')) {
  throw new Error('Choose an existing private output directory under ~/.fleet.');
}

const ownerRoot = process.env.SITE_HEALTH_OWNER_REPOSITORY ?? resolve(import.meta.dirname, '..');
const catalog = JSON.parse(await readFile(resolve(ownerRoot, 'catalog/projects.json'), 'utf8'));
const allowedIds = catalog.projects
  .filter((project) => project.lifecycle?.portfolioStatus === 'active')
  .map((project) => project.id);
const url = 'http://127.0.0.1:4187/v1/readiness';
const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10_000) });
if (!response.ok) throw new Error(`The Fleet workspace returned HTTP ${response.status}.`);
const summary = projectFleetMetricSummary(await response.json(), allowedIds);
if (!summary.projects.length) throw new Error('No project has a supported metric to export.');
await writeFile(output, JSON.stringify(summary) + '\n', { flag: 'wx', mode: 0o600 });
console.log(`Exported aggregate metrics for ${summary.projects.length} projects.`);
