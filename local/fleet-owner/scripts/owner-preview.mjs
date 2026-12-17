import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';

const fileIdentity = (info) => `${info.dev}:${info.ino}`;

function withinDirectory(path, directoryIdentity) {
  if (!directoryIdentity) return false;
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    if (fileIdentity(statSync(parent, { bigint: true })) === directoryIdentity) return true;
    if (dirname(parent) === parent) return false;
  }
}

export function previewDatabasePaths(env) {
  const names = ['DASHBOARD_DB', 'SITE_HEALTH_BRAND_EVIDENCE_DB', 'SITE_HEALTH_APP_STORE_DB'];
  const ownerState = resolve(homedir(), 'Library/Application Support/Fleet Ops/founder-control');
  const liveDirectory = existsSync(ownerState) ? fileIdentity(statSync(ownerState, { bigint: true })) : null;
  if (!names.every((name) => env[name])) throw new Error('Preview needs three explicit database copies.');
  const copies = names.map((name) => {
    const path = realpathSync(env[name]);
    const info = statSync(path, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || withinDirectory(path, liveDirectory)) {
      throw new Error('Preview requires independent database files outside the live owner state directory.');
    }
    return { path, identity: fileIdentity(info) };
  });
  if (new Set(copies.map((copy) => copy.identity)).size !== copies.length) {
    throw new Error('Preview needs three distinct database copies.');
  }
  return Object.fromEntries(names.map((name, index) => [name, copies[index].path]));
}
