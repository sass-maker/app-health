#!/usr/bin/env node
import { resolveFleetWorkspace } from './fleet-root.mjs';
import { previewDatabasePaths } from './owner-preview.mjs';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function portAvailable(address) {
  return new Promise((resolveAvailable) => {
    const listener = createServer();
    listener.once('error', () => resolveAvailable(false));
    listener.listen(Number(new URL(address).port), '127.0.0.1', () => {
      listener.close(() => resolveAvailable(true));
    });
  });
}

export async function readinessAvailable(backendUrl) {
  try {
    const response = await fetch(`${backendUrl}/v1/readiness`, { signal: AbortSignal.timeout(5_000) });
    if (!response.ok) return false;
    const body = await response.json();
    return body.schemaVersion === 'readiness.two-category.v1' && Array.isArray(body.projects);
  } catch { return false; }
}

export async function startOwner({
  repositoryRoot = resolve(import.meta.dirname, '..'),
  env = process.env,
  backendUrl = 'http://127.0.0.1:4187',
  webUrl = 'http://127.0.0.1:4321',
  startupTimeout = 60_000,
  healthInterval = 5_000,
} = {}) {
  const workspaceRoot = resolveFleetWorkspace(env.SITE_HEALTH_OWNER_REPOSITORY ?? repositoryRoot, env);
  const preview = env.APP_HEALTH_OWNER_PREVIEW === '1';
  const databasePaths = preview ? previewDatabasePaths(env) : {};
  console.log('App Health Fleet workspace');
  for (const [label, path] of [
    ['Drank', resolve(workspaceRoot, 'drank/scripts/update-global-dr.mjs')],
    ['PSI Swarm', resolve(workspaceRoot, 'psi-swarm/cli/dist/cli.js')],
    ['Fleet skills', resolve(workspaceRoot, 'saas-maker/tooling/skills/site-health/SKILL.md')],
  ]) console.log(`  ${existsSync(path) ? 'ready' : 'missing'}  ${label}`);

  async function healthy(url, backend, requireProjection = true) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_500) });
      if (!response.ok) return false;
      if (backend) {
        const body = await response.json();
        return body.service === 'site-health-backend' && body.ownerRuntime === 'app-health-fleet-owner'
          && (!requireProjection || body.projection === 'available');
      }
      const body = (await response.text()).slice(0, 1_000_000);
      return body.includes('data-brand-evidence-collect') && body.includes('App Health · Fleet');
    } catch { return false; }
  }

  const services = [
    { name: 'backend', url: `${backendUrl}/health`, command: process.execPath, args: ['apps/backend/scripts/server.mjs', 'serve', new URL(backendUrl).port] },
    { name: 'dashboard', url: `${webUrl}/ai-awareness`, command: process.execPath, args: ['apps/web/scripts/owner-server.mjs', new URL(webUrl).port || '4321'] },
  ];
  const children = [];
  let closing = false;
  let finish;
  const finished = new Promise((resolve) => { finish = resolve; });
  let stopTimer;
  let monitor;
  function signalChild(child, signal) {
    if (!child.pid) return;
    try { child.kill(signal); } catch (error) {
      if (error.code !== 'ESRCH') console.error(error.message);
    }
  }
  function close(code = 0) {
    if (closing) return;
    closing = true;
    clearInterval(monitor);
    for (const child of children) signalChild(child, 'SIGTERM');
    stopTimer = setTimeout(() => {
      for (const child of children) signalChild(child, 'SIGKILL');
      finish(code);
    }, 3_000);
    if (children.every((child) => child.exitCode !== null || child.signalCode !== null)) {
      clearTimeout(stopTimer);
      finish(code);
    }
  }
  const onSignal = () => close(0);
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const availability = await Promise.all([portAvailable(backendUrl), portAvailable(webUrl)]);
    if (closing) return await finished;
    if (availability.some((available) => !available)) {
      if (preview) throw new Error('The Fleet workspace preview ports are busy. Stop the existing preview first.');
      const existing = await healthy(services[0].url, true, false) && await healthy(services[1].url, false)
        && await readinessAvailable(backendUrl);
      if (closing) return await finished;
      if (!existing) {
        throw new Error('The Fleet workspace ports are busy. Keep the existing service running until cutover.');
      }
      if (env.SITE_HEALTH_OWNER_HOST !== '1') {
        console.log(`App Health Fleet workspace ready at ${webUrl}/readiness`);
        return 0;
      }
    }
    const servicesToStart = availability.every(Boolean) ? services : [];
    for (const service of servicesToStart) {
      if (closing) break;
      const child = spawn(service.command, service.args, {
        cwd: repositoryRoot,
        env: {
          ...env,
          ...databasePaths,
          APP_HEALTH_FLEET_ROOT: workspaceRoot,
          DASHBOARD_BACKEND_DEV_URL: backendUrl,
          SITE_HEALTH_CATALOG_PATH: env.SITE_HEALTH_CATALOG_PATH ??
            resolve(env.SITE_HEALTH_OWNER_REPOSITORY ?? repositoryRoot, 'apps/backend/config/projects.json'),
        },
        stdio: 'inherit',
      });
      children.push(child);
      child.once('error', (error) => { console.error(error.message); close(1); });
      child.once('exit', (code, signal) => {
        if (!closing) {
          console.error(`App Health Fleet ${service.name} exited (${signal ?? code}).`);
          close(1);
        }
      });
      if (closing) break;
    }
    if (closing) return await finished;
    const deadline = Date.now() + startupTimeout;
    while (!closing) {
      const ready = await Promise.all(services.map((service) => healthy(service.url, service.name === 'backend', false)));
      if (ready.every(Boolean) && await readinessAvailable(backendUrl)) break;
      if (Date.now() >= deadline) { console.error('Site Health backend and dashboard did not become ready.'); close(1); break; }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (!closing) {
      console.log(`App Health Fleet workspace ready at ${webUrl}/readiness`);
      let checking = false;
      let misses = 0;
      monitor = setInterval(async () => {
        if (checking || closing) return;
        checking = true;
        const ready = await Promise.all(services.map((service) => healthy(service.url, service.name === 'backend')));
        checking = false;
        misses = ready.every(Boolean) ? 0 : misses + 1;
        if (!closing && misses >= 3) { console.error('Site Health service became unavailable after three consecutive probes.'); close(1); }
      }, healthInterval);
    }
    return await finished;
  } catch (error) {
    console.error(error.message);
    close(1);
    return await finished;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    clearInterval(monitor);
    clearTimeout(stopTimer);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const preview = process.argv[2] === '--preview';
  if (process.argv.length > 3 || (process.argv[2] && !preview)) {
    throw new Error('Usage: node scripts/start-owner.mjs [--preview]');
  }
  process.exitCode = await startOwner(preview ? {
    backendUrl: 'http://127.0.0.1:14287',
    webUrl: 'http://127.0.0.1:14321',
    env: { ...process.env, SITE_HEALTH_OWNER_HOST: '1', APP_HEALTH_OWNER_PREVIEW: '1' },
  } : {});
}
