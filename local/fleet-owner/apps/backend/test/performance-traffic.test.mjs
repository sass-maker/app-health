import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const preload = new URL('../../../scripts/mark-lighthouse-traffic.mjs', import.meta.url).href;

test('only the measurement child labels its Lighthouse requests', t => {
  const root = mkdtempSync(join(tmpdir(), 'fleet lab '));
  const dirs = ['node_modules', 'node_modules/lighthouse', 'node_modules/lighthouse/core',
    'node_modules/lighthouse/core/config'].map(path => join(root, path));
  const manifest = join(root, 'node_modules/lighthouse/package.json');
  const constants = join(dirs.at(-1), 'constants.js');
  const cli = join(root, 'cli.mjs');
  t.after(() => {
    for (const file of [cli, constants, manifest]) unlinkSync(file);
    for (const dir of [...dirs.reverse(), root]) rmdirSync(dir);
  });
  for (const dir of dirs) mkdirSync(dir);
  writeFileSync(manifest, JSON.stringify({ type: 'module' }));
  writeFileSync(constants, "export const defaultSettings = { emulatedUserAgent: 'Mobile Chrome' };");
  writeFileSync(cli, `
    import { defaultSettings } from 'lighthouse/core/config/constants.js';
    console.log(defaultSettings.emulatedUserAgent);
  `);
  const run = (...args) => spawnSync(process.execPath, [...args, cli], { encoding: 'utf8' });
  const marked = run('--import', preload);
  assert.equal(marked.status, 0, marked.stderr);
  assert.equal(marked.stdout.trim(), 'Mobile Chrome FleetLabBot/1.0');
  assert.equal(run().stdout.trim(), 'Mobile Chrome');

  // Changed Lighthouse settings must not silently produce unmarked measurements.
  for (const agent of [true, '  ', undefined]) {
    const settings = JSON.stringify({ emulatedUserAgent: agent });
    writeFileSync(constants, `export const defaultSettings = ${settings};`);
    const incompatible = run('--import', preload);
    assert.equal(incompatible.status, 1);
    assert.match(incompatible.stderr, /Expected the pinned Lighthouse emulated browser user agent/);
    assert.equal(incompatible.stdout, '');
  }
});
