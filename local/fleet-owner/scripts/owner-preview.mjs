import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve, sep } from 'node:path';

export function previewDatabasePaths(env) {
  const names = ['DASHBOARD_DB', 'SITE_HEALTH_BRAND_EVIDENCE_DB', 'SITE_HEALTH_APP_STORE_DB'];
  const ownerState = resolve(homedir(), 'Library/Application Support/Fleet Ops/founder-control');
  const liveDirectory = existsSync(ownerState) ? realpathSync(ownerState) : ownerState;
  if (!names.every((name) => env[name])) throw new Error('Preview needs three explicit database copies.');
  const paths = names.map((name) => {
    const path = realpathSync(env[name]);
    const info = statSync(path);
    if (!info.isFile() || info.nlink !== 1
      || path.startsWith(ownerState + sep)
      || path.startsWith(liveDirectory + sep)) {
      throw new Error('Preview requires independent database files outside the live owner state directory.');
    }
    return path;
  });
  if (new Set(paths).size !== paths.length) throw new Error('Preview needs three distinct database copies.');
  return Object.fromEntries(names.map((name, index) => [name, paths[index]]));
}
