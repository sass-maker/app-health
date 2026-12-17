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

export function previewDatabasePaths(
  env,
  ownerState = resolve(homedir(), 'Library/Application Support/Fleet Ops/founder-control'),
) {
  const names = ['DASHBOARD_DB', 'SITE_HEALTH_BRAND_EVIDENCE_DB', 'SITE_HEALTH_APP_STORE_DB'];
  const liveDirectory = existsSync(ownerState) ? fileIdentity(statSync(ownerState, { bigint: true })) : null;
  const liveFiles = [
    resolve(ownerState, 'foundry.sqlite'),
    resolve(ownerState, 'brand-evidence.sqlite'),
    resolve(ownerState, 'app-store-seo.sqlite'),
    env.FOUNDER_CONTROL_DB,
  ].filter((path) => path && existsSync(path));
  const liveIdentities = new Set(liveFiles.map((path) => fileIdentity(statSync(path, { bigint: true }))));
  if (!names.every((name) => env[name])) throw new Error('Preview needs three explicit database copies.');
  const copies = names.map((name) => {
    const path = realpathSync(env[name]);
    const info = statSync(path, { bigint: true });
    const identity = fileIdentity(info);
    if (!info.isFile() || info.nlink !== 1n || liveIdentities.has(identity) || withinDirectory(path, liveDirectory)) {
      throw new Error('Preview requires independent database files outside the live owner state directory.');
    }
    return { path, identity };
  });
  if (new Set(copies.map((copy) => copy.identity)).size !== copies.length) {
    throw new Error('Preview needs three distinct database copies.');
  }
  return Object.fromEntries(names.map((name, index) => [name, copies[index].path]));
}
